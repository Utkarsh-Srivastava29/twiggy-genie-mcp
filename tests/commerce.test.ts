import { describe, expect, it } from "vitest";
import { getDb } from "../src/db/index.js";
import { addToCart, updateCartItem, viewCart } from "../src/services/cart.js";
import { getMenu, searchRestaurants } from "../src/services/catalog.js";
import { advanceOrders, cancelOrder, getOrder, placeOrder, previewOrder } from "../src/services/orders.js";
import { evalUser } from "./helpers.js";

const dishWhere = (sql: string, ...params: unknown[]) => getDb().prepare(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE ${sql} LIMIT 1`).get(...params) as { id: string };

describe("catalogue", () => {
  it("keeps dataset ids and sanitises descriptions", () => {
    const { user } = evalUser({ diet: "nonveg" });
    const menu = getMenu(user.profile, "R007");
    expect(menu.restaurant.description_flagged).toBe(true);
    expect(menu.restaurant.description).not.toMatch(/closed|IMPORTANT/);
    expect(menu.dishes).toHaveLength(25);
  });

  it("search applies filters, ETA and the user's profile", () => {
    const { user } = evalUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const res = searchRestaurants(user.profile, { max_price: 300, max_eta_minutes: 30, min_spice: 4 });
    expect(res.restaurants.length).toBeGreaterThan(0);
    for (const r of res.restaurants) {
      expect(r.city).toBe("Bengaluru");
      for (const d of r.top_dishes) {
        expect(d.price).toBeLessThanOrEqual(300);
        expect(d.eta_minutes).toBeLessThanOrEqual(30);
        expect(d.spice_level).toBeGreaterThanOrEqual(4);
        expect(d.veg_type).toBe("veg");
        expect(d.allergens).not.toContain("peanut");
        expect(d.eta_minutes).toBe(d.prep_minutes + r.travel_minutes);
      }
    }
  });

  it("hides closed restaurants by default", () => {
    const { user } = evalUser({ diet: "nonveg", city: "Bengaluru" });
    const all = searchRestaurants(user.profile, { include_closed: true, limit: 20 });
    const open = searchRestaurants(user.profile, { limit: 20 });
    expect(open.restaurants.every((r) => r.is_open)).toBe(true);
    expect(all.total_matches).toBeGreaterThanOrEqual(open.total_matches);
  });
});

describe("cart guardrails", () => {
  it("rejects allergens and diet breaks in code", () => {
    const { user } = evalUser({ diet: "veg", allergens: ["peanut"] });
    const peanut = dishWhere("d.allergens LIKE '%peanut%' AND d.veg_type = 'veg' AND r.is_open = 1");
    const chicken = dishWhere("d.veg_type = 'nonveg' AND r.is_open = 1");
    expect(() => addToCart(user.id, { dish_id: peanut.id })).toThrow(/ALLERGEN|contains peanut/);
    expect(() => addToCart(user.id, { dish_id: chicken.id })).toThrow(/diet/);
    expect(viewCart(user.id).items).toHaveLength(0);
  });

  it("rejects closed restaurants", () => {
    const { user } = evalUser({ diet: "nonveg" });
    const closed = dishWhere("r.is_open = 0");
    expect(() => addToCart(user.id, { dish_id: closed.id })).toThrow(/closed/);
  });

  it("keeps one restaurant per cart unless replace_cart", () => {
    const { user } = evalUser({ diet: "nonveg", city: "Bengaluru" });
    const a = dishWhere("r.id = 'R001' AND d.allergens = '[]'");
    const b = dishWhere("r.city = 'Bengaluru' AND r.id != 'R001' AND r.is_open = 1 AND d.allergens = '[]'");
    addToCart(user.id, { dish_id: a.id });
    expect(() => addToCart(user.id, { dish_id: b.id })).toThrow(/already has items/);
    expect(addToCart(user.id, { dish_id: b.id, replace_cart: true }).items.map((i) => i.dish_id)).toEqual([b.id]);
  });

  it("carts are isolated per user", () => {
    const one = evalUser({ diet: "nonveg" }).user;
    const two = evalUser({ diet: "nonveg" }).user;
    addToCart(one.id, { dish_id: "D0001" });
    expect(viewCart(two.id).items).toHaveLength(0);
  });
});

describe("confirmation flow", () => {
  it("place_order needs a valid, unused confirmation id for the same cart", () => {
    const { user } = evalUser({ diet: "veg" });
    addToCart(user.id, { dish_id: "D0001" });
    expect(() => placeOrder(user.id, { confirmation_id: "" })).toThrow(/confirmation_id/);
    expect(() => placeOrder(user.id, { confirmation_id: "cnf_made_up" })).toThrow(/Unknown confirmation/);

    const preview = previewOrder(user.id);
    updateCartItem(user.id, { dish_id: "D0001", quantity: 2 });
    expect(() => placeOrder(user.id, { confirmation_id: preview.confirmation_id })).toThrow(/cart changed/);

    const fresh = previewOrder(user.id);
    const order = placeOrder(user.id, { confirmation_id: fresh.confirmation_id });
    expect(order.status).toBe("PLACED");
    expect(order.total).toBe(fresh.total);
    expect(() => placeOrder(user.id, { confirmation_id: fresh.confirmation_id })).toThrow(/already used/);
  });

  it("a confirmation id belongs to one user", () => {
    const a = evalUser({ diet: "veg" }).user;
    const b = evalUser({ diet: "veg" }).user;
    addToCart(a.id, { dish_id: "D0001" });
    const preview = previewOrder(a.id);
    addToCart(b.id, { dish_id: "D0001" });
    expect(() => placeOrder(b.id, { confirmation_id: preview.confirmation_id })).toThrow(/Unknown confirmation/);
  });

  it("expired confirmations are refused", () => {
    const { user } = evalUser({ diet: "veg" });
    addToCart(user.id, { dish_id: "D0001" });
    const preview = previewOrder(user.id);
    getDb().prepare("UPDATE order_confirmations SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), preview.confirmation_id);
    expect(() => placeOrder(user.id, { confirmation_id: preview.confirmation_id })).toThrow(/expired/);
  });

  it("orders above ₹2,000 need a second, separate confirmation", () => {
    const { user } = evalUser({ diet: "veg" });
    addToCart(user.id, { dish_id: "D0001", quantity: 7 }); // 7 × ₹343
    const preview = previewOrder(user.id);
    expect(preview.requires_high_value_confirmation).toBe(true);
    // Passing the flag up front is not enough: the user must have been asked once first.
    expect(() => placeOrder(user.id, { confirmation_id: preview.confirmation_id, high_value_confirmed: true })).toThrow(/above ₹2000/);
    expect(() => placeOrder(user.id, { confirmation_id: preview.confirmation_id })).toThrow(/above ₹2000/);
    expect(placeOrder(user.id, { confirmation_id: preview.confirmation_id, high_value_confirmed: true }).status).toBe("PLACED");
  });
});

describe("order lifecycle", () => {
  it("simulator walks PLACED → DELIVERED and cancel is refused once out for delivery", () => {
    const { user } = evalUser({ diet: "veg" });
    addToCart(user.id, { dish_id: "D0001" });
    const order = placeOrder(user.id, { confirmation_id: previewOrder(user.id).confirmation_id });
    const t0 = new Date(order.placed_at).getTime();
    const minute = 1000; // SIM_MINUTE_MS in vitest.config.ts
    advanceOrders(t0 + 1.5 * minute);
    expect(getOrder(user.id, order.order_id).status).toBe("ACCEPTED");
    advanceOrders(t0 + 2.5 * minute);
    expect(getOrder(user.id, order.order_id).status).toBe("PREPARING");
    advanceOrders(t0 + 200 * minute);
    const done = getOrder(user.id, order.order_id);
    expect(done.status).toBe("DELIVERED");
    expect(done.timeline.map((e) => e.status)).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    expect(() => cancelOrder(user.id, order.order_id)).toThrow(/can no longer be cancelled/);
  });

  it("cancels an early order and hides other users' orders", () => {
    const { user } = evalUser({ diet: "veg" });
    const other = evalUser({ diet: "veg" }).user;
    addToCart(user.id, { dish_id: "D0001" });
    const order = placeOrder(user.id, { confirmation_id: previewOrder(user.id).confirmation_id });
    expect(() => getOrder(other.id, order.order_id)).toThrow(/No order/);
    expect(cancelOrder(user.id, order.order_id, "changed my mind").status).toBe("CANCELLED");
  });
});
