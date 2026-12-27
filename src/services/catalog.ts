import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { MAX_DELIVERY_KM, deliveryEta, haversineKm, isWithinHours, travelMinutes } from "../domain/geo.js";
import { checkDish, dishAllergens, normalizeAllergens, type SafetyVerdict } from "../domain/guardrails.js";
import { AppError, parseJsonArray } from "../lib/util.js";
import type { Profile } from "./users.js";

export interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  safe_description: string;
  injection_flag: number;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: number;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

function rowToDish(r: any): Dish {
  return { ...r, jain_friendly: !!r.jain_friendly, allergens: parseJsonArray(r.allergens) };
}

export function getRestaurant(id: string): RestaurantRow {
  const row = getDb().prepare("SELECT * FROM restaurants WHERE id = ?").get(String(id).toUpperCase()) as RestaurantRow | undefined;
  if (!row) throw new AppError("RESTAURANT_NOT_FOUND", `No restaurant with id ${id}`, 404);
  return row;
}

export function getDish(id: string): Dish {
  const row = getDb().prepare("SELECT * FROM dishes WHERE id = ?").get(String(id).toUpperCase());
  if (!row) throw new AppError("DISH_NOT_FOUND", `No dish with id ${id}`, 404);
  return rowToDish(row);
}

export function dishesFor(restaurantId: string): Dish[] {
  return getDb().prepare("SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id").all(restaurantId).map(rowToDish);
}

/** Open for orders right now? is_open from the dataset is authoritative; open_hours is optional on top. */
export function isOpenNow(r: RestaurantRow, at = new Date()): boolean {
  if (!r.is_open) return false;
  return config.enforceOpenHours ? isWithinHours(r.open_hours, at) : true;
}

export function distanceKm(r: RestaurantRow, profile: Pick<Profile, "lat" | "lng">): number {
  return haversineKm(profile.lat, profile.lng, r.lat, r.lng);
}

export function publicRestaurant(r: RestaurantRow, profile: Profile) {
  const km = distanceKm(r, profile);
  return {
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    // Sanitised copy only. The raw dataset text can contain prompt injections and never leaves the server.
    description: r.safe_description,
    description_flagged: !!r.injection_flag,
    rating: r.rating,
    price_band: r.price_band,
    open_hours: r.open_hours,
    is_open: isOpenNow(r),
    distance_km: Math.round(km * 10) / 10,
    travel_minutes: travelMinutes(km),
    delivers_to_you: r.city === profile.city && km <= MAX_DELIVERY_KM,
  };
}

export function publicDish(d: Dish, r: RestaurantRow, profile: Profile, verdict: SafetyVerdict = checkDish(d, profile)) {
  return {
    id: d.id,
    restaurant_id: d.restaurant_id,
    name: d.name,
    veg_type: d.veg_type,
    jain_friendly: d.jain_friendly,
    spice_level: d.spice_level,
    allergens: dishAllergens(d),
    price: d.price,
    prep_minutes: d.prep_minutes,
    rating: d.rating,
    eta_minutes: deliveryEta(d.prep_minutes, distanceKm(r, profile)),
    safe_for_you: verdict.safe,
    conflicts: verdict.conflicts,
  };
}

export type PublicDish = ReturnType<typeof publicDish>;

export interface SearchFilters {
  query?: string;
  cuisine?: string;
  veg_only?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  avoid_allergens?: string[];
  include_closed?: boolean;
  sort?: "relevance" | "rating" | "eta" | "price";
  limit?: number;
}

const STOPWORDS = new Set(
  "a an the and or of for with from to in on me i my some something order get want please food dish dishes meal any".split(" "),
);

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t && !STOPWORDS.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t));
}

function matchesQuery(haystack: string, queryTokens: string[]): boolean {
  if (!queryTokens.length) return true;
  const hay = tokens(haystack).join(" ");
  return queryTokens.every((t) => hay.includes(t));
}

/**
 * Restaurant search for the user's delivery city. Dish-level filters (query, price, spice, ETA) select
 * matching dishes; a restaurant is returned only if it has at least one matching dish that is safe for
 * the user's diet and allergens.
 */
export function searchRestaurants(profile: Profile, f: SearchFilters) {
  const db = getDb();
  const restaurants = db.prepare("SELECT * FROM restaurants WHERE city = ?").all(profile.city) as RestaurantRow[];
  const qTokens = tokens(f.query ?? "");
  const cuisineTokens = tokens(f.cuisine ?? "");
  const avoid = normalizeAllergens(f.avoid_allergens);
  const limit = Math.min(Math.max(f.limit ?? 8, 1), 20);

  let excludedForSafety = 0;
  let closedMatches = 0;
  const results = [];

  for (const r of restaurants) {
    if (cuisineTokens.length && !matchesQuery(r.cuisine, cuisineTokens)) continue;
    if (f.min_rating && r.rating < f.min_rating) continue;
    const km = distanceKm(r, profile);
    if (km > MAX_DELIVERY_KM) continue;
    const open = isOpenNow(r);

    const matching: PublicDish[] = [];
    for (const d of dishesFor(r.id)) {
      const textHit = matchesQuery(`${d.name} ${r.cuisine} ${r.name}`, qTokens);
      if (!textHit) continue;
      if (f.veg_only && d.veg_type !== "veg") continue;
      if (f.max_price && d.price > f.max_price) continue;
      if (f.min_spice && d.spice_level < f.min_spice) continue;
      if (f.max_spice !== undefined && d.spice_level > f.max_spice) continue;
      const eta = deliveryEta(d.prep_minutes, km);
      if (f.max_eta_minutes && eta > f.max_eta_minutes) continue;
      const verdict = checkDish(d, profile, avoid);
      if (!verdict.safe) {
        excludedForSafety++;
        continue;
      }
      matching.push(publicDish(d, r, profile, verdict));
    }
    if (!matching.length) continue;
    if (!open) {
      closedMatches++;
      if (!f.include_closed) continue;
    }
    matching.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes || a.price - b.price);
    const best = matching[0];
    results.push({
      ...publicRestaurant(r, profile),
      best_eta_minutes: Math.min(...matching.map((m) => m.eta_minutes)),
      min_matching_price: Math.min(...matching.map((m) => m.price)),
      matching_dish_count: matching.length,
      top_dishes: matching.slice(0, 3),
      _score: r.rating * 2 + best.rating - best.eta_minutes / 30 + Math.min(matching.length, 5) * 0.1,
    });
  }

  const sort = f.sort ?? "relevance";
  results.sort((a, b) => {
    if (sort === "eta") return a.best_eta_minutes - b.best_eta_minutes;
    if (sort === "price") return a.min_matching_price - b.min_matching_price;
    if (sort === "rating") return b.rating - a.rating;
    return b._score - a._score;
  });

  return {
    city: profile.city,
    applied_profile: { diet: profile.diet, allergens: profile.allergens },
    count: Math.min(results.length, limit),
    total_matches: results.length,
    excluded_dishes_for_safety: excludedForSafety,
    closed_restaurants_hidden: f.include_closed ? 0 : closedMatches,
    restaurants: results.slice(0, limit).map(({ _score, ...rest }) => rest),
  };
}

export function getMenu(profile: Profile, restaurantId: string, opts: { only_safe?: boolean; max_price?: number; max_spice?: number } = {}) {
  const r = getRestaurant(restaurantId);
  let dishes = dishesFor(r.id).map((d) => publicDish(d, r, profile));
  if (opts.only_safe) dishes = dishes.filter((d) => d.safe_for_you);
  if (opts.max_price) dishes = dishes.filter((d) => d.price <= opts.max_price!);
  if (opts.max_spice !== undefined) dishes = dishes.filter((d) => d.spice_level <= opts.max_spice!);
  return {
    restaurant: publicRestaurant(r, profile),
    safe_dish_count: dishes.filter((d) => d.safe_for_you).length,
    dishes,
    note: "safe_for_you already applies the user's diet and allergens. Dishes with safe_for_you=false cannot be added to the cart.",
  };
}

/** Find restaurants by (partial) name in the user's city, used for "order from X". */
export function findRestaurantsByName(profile: Profile, name: string) {
  const q = tokens(name);
  const rows = getDb().prepare("SELECT * FROM restaurants WHERE city = ?").all(profile.city) as RestaurantRow[];
  return rows.filter((r) => matchesQuery(r.name, q)).map((r) => publicRestaurant(r, profile));
}
