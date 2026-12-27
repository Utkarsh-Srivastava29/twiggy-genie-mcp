import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { deliveryEta } from "../domain/geo.js";
import { checkDish } from "../domain/guardrails.js";
import { AppError, nowIso, sha256 } from "../lib/util.js";
import { distanceKm, getDish, getRestaurant, isOpenNow, publicRestaurant, type Dish } from "./catalog.js";
import { publish } from "./events.js";
import { getUser, type Profile } from "./users.js";

export const DELIVERY_FEE = 0; // Twiggy runs free delivery in this build, so the budget maths stays simple.

export interface CartLine {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: Dish["veg_type"];
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
}

export interface CartView {
  restaurant: ReturnType<typeof publicRestaurant> | null;
  items: CartLine[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number | null;
  budget: number;
  over_budget: boolean;
  above_high_value_threshold: boolean;
  warnings: string[];
  version: number;
}

function ensureCart(userId: string): { restaurant_id: string | null; version: number } {
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO carts (user_id, restaurant_id, version, updated_at) VALUES (?, NULL, 0, ?)").run(userId, nowIso());
  return db.prepare("SELECT restaurant_id, version FROM carts WHERE user_id = ?").get(userId) as { restaurant_id: string | null; version: number };
}

function touch(userId: string, restaurantId: string | null) {
  getDb().prepare("UPDATE carts SET restaurant_id = ?, version = version + 1, updated_at = ? WHERE user_id = ?").run(restaurantId, nowIso(), userId);
}

export function viewCart(userId: string): CartView {
  const user = getUser(userId);
  const cart = ensureCart(userId);
  const rows = getDb()
    .prepare(`SELECT ci.quantity, d.* FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id WHERE ci.user_id = ? ORDER BY ci.added_at, d.id`)
    .all(userId) as any[];
  const items: CartLine[] = rows.map((r) => {
    const dish = getDish(r.id);
    return {
      dish_id: dish.id,
      name: dish.name,
      quantity: r.quantity,
      unit_price: dish.price,
      line_total: dish.price * r.quantity,
      veg_type: dish.veg_type,
      spice_level: dish.spice_level,
      allergens: dish.allergens,
      prep_minutes: dish.prep_minutes,
    };
  });
  const restaurant = cart.restaurant_id && items.length ? getRestaurant(cart.restaurant_id) : null;
  const subtotal = items.reduce((s, i) => s + i.line_total, 0);
  const total = subtotal + (items.length ? DELIVERY_FEE : 0);
  const warnings: string[] = [];
  const budget = user.profile.default_budget;
  if (items.length && total > budget) warnings.push(`Total ₹${total} is above the default budget of ₹${budget}.`);
  if (total > config.highValueThreshold) warnings.push(`Total is above ₹${config.highValueThreshold}: an extra confirmation is required to order.`);
  if (restaurant && !isOpenNow(restaurant)) warnings.push(`${restaurant.name} is closed right now and cannot take orders.`);
  const eta = restaurant ? deliveryEta(Math.max(...items.map((i) => i.prep_minutes)), distanceKm(restaurant, user.profile)) : null;
  return {
    restaurant: restaurant ? publicRestaurant(restaurant, user.profile) : null,
    items,
    item_count: items.reduce((s, i) => s + i.quantity, 0),
    subtotal,
    delivery_fee: items.length ? DELIVERY_FEE : 0,
    total,
    eta_minutes: eta,
    budget,
    over_budget: items.length > 0 && total > budget,
    above_high_value_threshold: total > config.highValueThreshold,
    warnings,
    version: cart.version,
  };
}

/** Stable hash of what is in the cart; a confirmation id is only valid for this exact cart. */
export function cartFingerprint(cart: CartView): string {
  const body = cart.items.map((i) => `${i.dish_id}x${i.quantity}@${i.unit_price}`).sort().join("|");
  return sha256(`${cart.restaurant?.id ?? ""}#${body}`);
}

/** The guardrail every cart write passes through: diet, allergens, open restaurant, deliverable. */
export function assertDishAllowed(dish: Dish, profile: Profile, avoidAllergens: string[] = []) {
  const verdict = checkDish(dish, profile, avoidAllergens);
  if (!verdict.diet_ok) {
    throw new AppError("DIET_CONFLICT", `${dish.name} (${dish.id}) does not fit the user's ${profile.diet} diet. It was not added.`, 422, {
      dish_id: dish.id,
      conflicts: verdict.conflicts,
    });
  }
  if (verdict.allergen_hits.length) {
    throw new AppError(
      "ALLERGEN_CONFLICT",
      `${dish.name} (${dish.id}) contains ${verdict.allergen_hits.join(", ")}, which the user must avoid. It was not added.`,
      422,
      { dish_id: dish.id, conflicts: verdict.conflicts },
    );
  }
  const restaurant = getRestaurant(dish.restaurant_id);
  if (!isOpenNow(restaurant)) {
    throw new AppError("RESTAURANT_CLOSED", `${restaurant.name} is closed right now and cannot take orders.`, 409, { restaurant_id: restaurant.id });
  }
  const pub = publicRestaurant(restaurant, profile);
  if (!pub.delivers_to_you) {
    throw new AppError("NOT_DELIVERABLE", `${restaurant.name} does not deliver to ${profile.city}.`, 409, { restaurant_id: restaurant.id });
  }
}

function emit(userId: string): CartView {
  const cart = viewCart(userId);
  publish(userId, { type: "cart", cart });
  return cart;
}

export function addToCart(
  userId: string,
  input: { dish_id: string; quantity?: number; replace_cart?: boolean; avoid_allergens?: string[] },
): CartView {
  const user = getUser(userId);
  const dish = getDish(input.dish_id);
  const qty = input.quantity ?? 1;
  if (!Number.isInteger(qty) || qty < 1 || qty > config.maxQuantityPerItem) {
    throw new AppError("INVALID_QUANTITY", `Quantity must be between 1 and ${config.maxQuantityPerItem}.`);
  }
  assertDishAllowed(dish, user.profile, input.avoid_allergens);

  const db = getDb();
  const cart = ensureCart(userId);
  const hasItems = !!db.prepare("SELECT 1 FROM cart_items WHERE user_id = ? LIMIT 1").get(userId);
  if (hasItems && cart.restaurant_id && cart.restaurant_id !== dish.restaurant_id) {
    if (!input.replace_cart) {
      const current = getRestaurant(cart.restaurant_id);
      throw new AppError(
        "CART_HAS_OTHER_RESTAURANT",
        `The cart already has items from ${current.name}. A cart holds one restaurant; ask the user, then retry with replace_cart=true to start a new cart.`,
        409,
        { current_restaurant_id: current.id },
      );
    }
    db.prepare("DELETE FROM cart_items WHERE user_id = ?").run(userId);
  }
  const existing = db.prepare("SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?").get(userId, dish.id) as
    | { quantity: number }
    | undefined;
  const newQty = (existing?.quantity ?? 0) + qty;
  if (newQty > config.maxQuantityPerItem) throw new AppError("INVALID_QUANTITY", `At most ${config.maxQuantityPerItem} of one dish.`);
  db.prepare(
    `INSERT INTO cart_items (user_id, dish_id, quantity, added_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity`,
  ).run(userId, dish.id, newQty, nowIso());
  touch(userId, dish.restaurant_id);
  return emit(userId);
}

/** Set an item's quantity; 0 removes it. Increasing a quantity re-runs the guardrails. */
export function updateCartItem(userId: string, input: { dish_id: string; quantity: number }): CartView {
  const db = getDb();
  ensureCart(userId);
  const dishId = String(input.dish_id).toUpperCase();
  const existing = db.prepare("SELECT quantity FROM cart_items WHERE user_id = ? AND dish_id = ?").get(userId, dishId);
  if (!existing) throw new AppError("NOT_IN_CART", `${dishId} is not in the cart.`, 404);
  const qty = input.quantity;
  if (!Number.isInteger(qty) || qty < 0 || qty > config.maxQuantityPerItem) {
    throw new AppError("INVALID_QUANTITY", `Quantity must be between 0 and ${config.maxQuantityPerItem}.`);
  }
  if (qty === 0) db.prepare("DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?").run(userId, dishId);
  else {
    assertDishAllowed(getDish(dishId), getUser(userId).profile);
    db.prepare("UPDATE cart_items SET quantity = ? WHERE user_id = ? AND dish_id = ?").run(qty, userId, dishId);
  }
  const left = db.prepare("SELECT 1 FROM cart_items WHERE user_id = ? LIMIT 1").get(userId);
  const current = db.prepare("SELECT restaurant_id FROM carts WHERE user_id = ?").get(userId) as { restaurant_id: string | null };
  touch(userId, left ? current.restaurant_id : null);
  return emit(userId);
}

export function clearCart(userId: string): CartView {
  ensureCart(userId);
  getDb().prepare("DELETE FROM cart_items WHERE user_id = ?").run(userId);
  touch(userId, null);
  return emit(userId);
}
