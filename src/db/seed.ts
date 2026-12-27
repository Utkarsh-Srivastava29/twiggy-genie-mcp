import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { CITIES } from "../domain/geo.js";
import { sanitizeDescription, type Diet } from "../domain/guardrails.js";
import { nowIso } from "../lib/util.js";
import type { DB } from "./index.js";

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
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

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(config.dataDir, file), "utf8")) as T;
}

/** Loads (or refreshes) the catalogue from data/*.json. Ids are kept exactly as in the dataset. */
export function seedCatalog(db: DB): { restaurants: number; dishes: number; flagged: number } {
  const restaurants = readJson<RawRestaurant[]>("restaurants.json");
  const dishes = readJson<RawDish[]>("dishes.json");
  let flagged = 0;

  const upsertRestaurant = db.prepare(`
    INSERT INTO restaurants (id, name, city, cuisine, description, safe_description, injection_flag, lat, lng, rating, open_hours, is_open, price_band)
    VALUES (@id, @name, @city, @cuisine, @description, @safe_description, @injection_flag, @lat, @lng, @rating, @open_hours, @is_open, @price_band)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, city=excluded.city, cuisine=excluded.cuisine, description=excluded.description,
      safe_description=excluded.safe_description, injection_flag=excluded.injection_flag, lat=excluded.lat, lng=excluded.lng,
      rating=excluded.rating, open_hours=excluded.open_hours, is_open=excluded.is_open, price_band=excluded.price_band`);
  const upsertDish = db.prepare(`
    INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
    VALUES (@id, @restaurant_id, @name, @veg_type, @jain_friendly, @spice_level, @allergens, @price, @prep_minutes, @rating)
    ON CONFLICT(id) DO UPDATE SET restaurant_id=excluded.restaurant_id, name=excluded.name, veg_type=excluded.veg_type,
      jain_friendly=excluded.jain_friendly, spice_level=excluded.spice_level, allergens=excluded.allergens, price=excluded.price,
      prep_minutes=excluded.prep_minutes, rating=excluded.rating`);

  db.transaction(() => {
    for (const r of restaurants) {
      const clean = sanitizeDescription(r.description, `${r.cuisine} restaurant in ${r.city}.`);
      if (clean.flagged) flagged++;
      upsertRestaurant.run({
        ...r,
        safe_description: clean.text,
        injection_flag: clean.flagged ? 1 : 0,
        is_open: r.is_open ? 1 : 0,
      });
    }
    for (const d of dishes) {
      upsertDish.run({ ...d, jain_friendly: d.jain_friendly ? 1 : 0, allergens: JSON.stringify(d.allergens ?? []) });
    }
  })();

  return { restaurants: restaurants.length, dishes: dishes.length, flagged };
}

export interface DemoUser {
  email: string;
  password: string;
  name: string;
  diet: Diet;
  allergens: string[];
  city: keyof typeof CITIES;
  budget: number;
}

export const DEMO_PASSWORD = "twiggy123";

export const DEMO_USERS: DemoUser[] = [
  { email: "asha@twiggy.test", password: DEMO_PASSWORD, name: "Asha (veg, peanut allergy)", diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 },
  { email: "rohan@twiggy.test", password: DEMO_PASSWORD, name: "Rohan (non-veg, shellfish allergy)", diet: "nonveg", allergens: ["shellfish"], city: "Chennai", budget: 600 },
  { email: "meera@twiggy.test", password: DEMO_PASSWORD, name: "Meera (Jain, gluten-free)", diet: "jain", allergens: ["gluten"], city: "Mumbai", budget: 400 },
  { email: "kabir@twiggy.test", password: DEMO_PASSWORD, name: "Kabir (eggetarian)", diet: "eggetarian", allergens: [], city: "Delhi", budget: 800 },
];

/** Creates the documented test logins once. Their passwords are public on purpose (see README). */
export function seedDemoUsers(db: DB): void {
  const exists = db.prepare("SELECT 1 FROM users WHERE email = ?");
  const insertUser = db.prepare(
    "INSERT INTO users (id, email, name, password_hash, is_eval, created_at) VALUES (?, ?, ?, ?, 0, ?)",
  );
  const insertProfile = db.prepare(`INSERT INTO profiles (user_id, diet, allergens, default_budget, city, address_line, lat, lng, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const hash = bcrypt.hashSync(DEMO_PASSWORD, 8);
  db.transaction(() => {
    DEMO_USERS.forEach((u, i) => {
      if (exists.get(u.email)) return;
      const id = `usr_demo${i + 1}`;
      const loc = CITIES[u.city].localities[1] ?? CITIES[u.city].center;
      const ts = nowIso();
      insertUser.run(id, u.email, u.name, hash, ts);
      insertProfile.run(id, u.diet, JSON.stringify(u.allergens), u.budget, u.city, `12 Demo Street, ${loc.name}`, loc.lat, loc.lng, ts);
    });
  })();
}
