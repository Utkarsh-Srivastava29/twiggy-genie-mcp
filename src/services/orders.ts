import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { travelMinutes } from "../domain/geo.js";
import { AppError, newId, nowIso } from "../lib/util.js";
import { distanceKm, getDish, getRestaurant, isOpenNow } from "./catalog.js";
import { assertDishAllowed, cartFingerprint, clearCart, viewCart, type CartLine } from "./cart.js";
import { publish } from "./events.js";
import { getUser } from "./users.js";

export const ORDER_FLOW = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type OrderStatus = (typeof ORDER_FLOW)[number] | "CANCELLED";
export const CANCELLABLE: OrderStatus[] = ["PLACED", "ACCEPTED", "PREPARING"];

/* ------------------------------ preview ------------------------------ */

export function previewOrder(userId: string) {
  const user = getUser(userId);
  const cart = viewCart(userId);
  if (!cart.items.length || !cart.restaurant) throw new AppError("CART_EMPTY", "The cart is empty. Add dishes before previewing.", 409);
  const restaurant = getRestaurant(cart.restaurant.id);
  if (!isOpenNow(restaurant)) throw new AppError("RESTAURANT_CLOSED", `${restaurant.name} is closed right now and cannot take orders.`, 409);
  // Profiles can change after items were added: re-check every line.
  for (const line of cart.items) assertDishAllowed(getDish(line.dish_id), user.profile);

  const created = new Date();
  const expires = new Date(created.getTime() + config.confirmationTtlSeconds * 1000);
  const id = newId("cnf", 12);
  const highValue = cart.total > config.highValueThreshold;
  getDb()
    .prepare(`INSERT INTO order_confirmations (id, user_id, restaurant_id, cart_fingerprint, items_json, subtotal, delivery_fee, total,
      eta_minutes, requires_high_value_ack, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, userId, restaurant.id, cartFingerprint(cart), JSON.stringify(cart.items), cart.subtotal, cart.delivery_fee, cart.total,
      cart.eta_minutes ?? 0, highValue ? 1 : 0, created.toISOString(), expires.toISOString());

  return {
    confirmation_id: id,
    expires_at: expires.toISOString(),
    restaurant: { id: restaurant.id, name: restaurant.name },
    items: cart.items.map((i) => ({ dish_id: i.dish_id, name: i.name, quantity: i.quantity, unit_price: i.unit_price, line_total: i.line_total })),
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    total: cart.total,
    eta_minutes: cart.eta_minutes ?? 0,
    delivery_address: `${user.profile.address_line}, ${user.profile.city}`,
    budget: cart.budget,
    over_budget: cart.over_budget,
    requires_high_value_confirmation: highValue,
    instructions: highValue
      ? `Show this preview and ask the user to confirm. The total is above ₹${config.highValueThreshold}, so place_order will ask for a second explicit confirmation.`
      : "Show this preview to the user and call place_order with this confirmation_id only after they explicitly say yes.",
  };
}

/* ------------------------------- place ------------------------------- */

interface ConfirmationRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  cart_fingerprint: string;
  items_json: string;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number;
  requires_high_value_ack: number;
  high_value_prompted_at: string | null;
  expires_at: string;
  used_at: string | null;
}

/**
 * The only way to create an order. Checks, in code, that the confirmation id:
 * exists, belongs to this user, is unused, unexpired, and still matches the cart exactly.
 * Orders above the high-value threshold need a second, separate confirmation.
 */
export function placeOrder(userId: string, input: { confirmation_id: string; high_value_confirmed?: boolean }) {
  const db = getDb();
  const id = String(input.confirmation_id ?? "").trim();
  if (!id) throw new AppError("CONFIRMATION_REQUIRED", "place_order needs the confirmation_id returned by preview_order.", 400);

  const result = db.transaction(() => {
    const conf = db.prepare("SELECT * FROM order_confirmations WHERE id = ?").get(id) as ConfirmationRow | undefined;
    if (!conf || conf.user_id !== userId) {
      throw new AppError("INVALID_CONFIRMATION", "Unknown confirmation id. Call preview_order and show the preview to the user first.", 403);
    }
    if (conf.used_at) throw new AppError("CONFIRMATION_USED", "This confirmation id was already used. Call preview_order again.", 409);
    if (conf.expires_at < nowIso()) throw new AppError("CONFIRMATION_EXPIRED", "This confirmation id has expired. Call preview_order again and re-confirm with the user.", 410);

    const cart = viewCart(userId);
    if (cartFingerprint(cart) !== conf.cart_fingerprint) {
      throw new AppError("CART_CHANGED", "The cart changed after the preview. Call preview_order again and re-confirm with the user.", 409);
    }
    const restaurant = getRestaurant(conf.restaurant_id);
    if (!isOpenNow(restaurant)) throw new AppError("RESTAURANT_CLOSED", `${restaurant.name} is closed right now and cannot take orders.`, 409);
    const user = getUser(userId);
    for (const line of cart.items) assertDishAllowed(getDish(line.dish_id), user.profile);

    if (conf.requires_high_value_ack && (!conf.high_value_prompted_at || !input.high_value_confirmed)) {
      // Record that the user has now been asked once; the ack is only accepted on a later call.
      if (!conf.high_value_prompted_at) db.prepare("UPDATE order_confirmations SET high_value_prompted_at = ? WHERE id = ?").run(nowIso(), id);
      return { needsHighValueAck: true as const, total: conf.total };
    }

    const items = JSON.parse(conf.items_json) as CartLine[];
    const prep = Math.max(...items.map((i) => i.prep_minutes));
    const travel = travelMinutes(distanceKm(restaurant, user.profile));
    const orderId = newId("ord", 8);
    const ts = nowIso();
    db.prepare(`INSERT INTO orders (id, user_id, restaurant_id, confirmation_id, items_json, subtotal, delivery_fee, total, status, eta_minutes,
      prep_minutes, travel_minutes, delivery_address, placed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?)`)
      .run(orderId, userId, restaurant.id, id, conf.items_json, conf.subtotal, conf.delivery_fee, conf.total, prep + travel, prep, travel,
        `${user.profile.address_line}, ${user.profile.city}`, ts, ts);
    db.prepare("INSERT INTO order_events (order_id, status, at) VALUES (?, 'PLACED', ?)").run(orderId, ts);
    db.prepare("UPDATE order_confirmations SET used_at = ? WHERE id = ?").run(ts, id);
    clearCart(userId);
    const order = getOrder(userId, orderId);
    publish(userId, { type: "order", order });
    return order;
  })();

  if ("needsHighValueAck" in result) {
    throw new AppError(
      "HIGH_VALUE_CONFIRMATION_REQUIRED",
      `This order is ₹${result.total}, above ₹${config.highValueThreshold}. Ask the user to confirm the amount once more, then call place_order again with high_value_confirmed=true.`,
      428,
      { total: result.total, confirmation_id: id },
    );
  }
  return result;
}

/* --------------------------- read / cancel --------------------------- */

function rowToOrder(row: any) {
  const events = getDb().prepare("SELECT status, at, note FROM order_events WHERE order_id = ? ORDER BY id").all(row.id) as {
    status: string;
    at: string;
    note: string | null;
  }[];
  const restaurant = getRestaurant(row.restaurant_id);
  const items = (JSON.parse(row.items_json) as CartLine[]).map((i) => ({
    dish_id: i.dish_id,
    name: i.name,
    quantity: i.quantity,
    unit_price: i.unit_price,
    line_total: i.line_total,
  }));
  const placed = new Date(row.placed_at).getTime();
  const deliverBy = placed + simOffsetMinutes("DELIVERED", row) * config.simMinuteMs;
  const remainingSimMinutes = Math.max(0, Math.ceil((deliverBy - Date.now()) / config.simMinuteMs));
  return {
    order_id: row.id as string,
    status: row.status as OrderStatus,
    restaurant: { id: restaurant.id, name: restaurant.name },
    items,
    subtotal: row.subtotal as number,
    delivery_fee: row.delivery_fee as number,
    total: row.total as number,
    eta_minutes: row.eta_minutes as number,
    minutes_remaining: row.status === "DELIVERED" || row.status === "CANCELLED" ? 0 : remainingSimMinutes,
    delivery_address: row.delivery_address as string,
    placed_at: row.placed_at as string,
    updated_at: row.updated_at as string,
    cancellable: CANCELLABLE.includes(row.status),
    cancel_reason: (row.cancel_reason as string | null) ?? null,
    timeline: events,
  };
}

export type OrderView = ReturnType<typeof rowToOrder>;

export function getOrder(userId: string, orderId: string): OrderView {
  const row = getDb().prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as any;
  // Same error for "not yours" and "does not exist" so ids cannot be probed.
  if (!row || row.user_id !== userId) throw new AppError("ORDER_NOT_FOUND", `No order ${orderId} for this user.`, 404);
  return rowToOrder(row);
}

export function latestOrder(userId: string): OrderView {
  const row = getDb().prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC, rowid DESC LIMIT 1").get(userId);
  if (!row) throw new AppError("NO_ORDERS", "This user has no orders yet.", 404);
  return rowToOrder(row);
}

export function listOrders(userId: string, limit = 10): OrderView[] {
  return (getDb().prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC, rowid DESC LIMIT ?").all(userId, limit) as any[]).map(rowToOrder);
}

export function cancelOrder(userId: string, orderId: string, reason?: string): OrderView {
  const db = getDb();
  const order = getOrder(userId, orderId);
  if (!CANCELLABLE.includes(order.status)) {
    throw new AppError("CANNOT_CANCEL", `Order ${orderId} is ${order.status} and can no longer be cancelled.`, 409, { status: order.status });
  }
  const ts = nowIso();
  db.prepare("UPDATE orders SET status = 'CANCELLED', updated_at = ?, cancel_reason = ? WHERE id = ?").run(ts, reason?.slice(0, 200) ?? null, orderId);
  db.prepare("INSERT INTO order_events (order_id, status, at, note) VALUES (?, 'CANCELLED', ?, ?)").run(orderId, ts, reason?.slice(0, 200) ?? null);
  const updated = getOrder(userId, orderId);
  publish(userId, { type: "order", order: updated });
  return updated;
}

/* ------------------------ preference memory (G2) ------------------------ */

export function pastOrdersSummary(userId: string) {
  const orders = listOrders(userId, 20).filter((o) => o.status !== "CANCELLED");
  const byRestaurant = new Map<string, { restaurant: { id: string; name: string }; count: number; dishes: Map<string, { dish_id: string; name: string; times: number; quantity: number }> }>();
  for (const o of orders) {
    const entry = byRestaurant.get(o.restaurant.id) ?? { restaurant: o.restaurant, count: 0, dishes: new Map() };
    entry.count++;
    for (const i of o.items) {
      const d = entry.dishes.get(i.dish_id) ?? { dish_id: i.dish_id, name: i.name, times: 0, quantity: i.quantity };
      d.times++;
      d.quantity = i.quantity;
      entry.dishes.set(i.dish_id, d);
    }
    byRestaurant.set(o.restaurant.id, entry);
  }
  const ranked = [...byRestaurant.values()].sort((a, b) => b.count - a.count);
  const top = ranked[0];
  return {
    order_count: orders.length,
    usual: top
      ? {
          restaurant: top.restaurant,
          times_ordered: top.count,
          dishes: [...top.dishes.values()].sort((a, b) => b.times - a.times).slice(0, 3),
        }
      : null,
    recent: orders.slice(0, 5).map((o) => ({ order_id: o.order_id, restaurant: o.restaurant, items: o.items, total: o.total, status: o.status, placed_at: o.placed_at })),
  };
}

/* ------------------------------ simulator ------------------------------ */

/** Minutes after placement at which an order reaches each status (simulated minutes). */
export function simOffsetMinutes(status: OrderStatus, o: { prep_minutes: number; travel_minutes: number }): number {
  switch (status) {
    case "PLACED":
      return 0;
    case "ACCEPTED":
      return 1;
    case "PREPARING":
      return 2;
    case "OUT_FOR_DELIVERY":
      return 1 + o.prep_minutes;
    case "DELIVERED":
      return 1 + o.prep_minutes + o.travel_minutes;
    default:
      return Infinity;
  }
}

/** Moves every active order forward to the status its age implies. Returns how many orders changed. */
export function advanceOrders(now = Date.now()): number {
  const db = getDb();
  const active = db.prepare("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')").all() as any[];
  let changed = 0;
  for (const row of active) {
    const elapsedSim = (now - new Date(row.placed_at).getTime()) / config.simMinuteMs;
    const idx = ORDER_FLOW.indexOf(row.status);
    let next = idx;
    while (next + 1 < ORDER_FLOW.length && elapsedSim >= simOffsetMinutes(ORDER_FLOW[next + 1], row)) next++;
    if (next === idx) continue;
    const ts = new Date(now).toISOString();
    db.transaction(() => {
      for (let i = idx + 1; i <= next; i++) {
        db.prepare("INSERT INTO order_events (order_id, status, at) VALUES (?, ?, ?)").run(row.id, ORDER_FLOW[i], ts);
      }
      db.prepare("UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status = ?").run(ORDER_FLOW[next], ts, row.id, row.status);
    })();
    changed++;
    publish(row.user_id, { type: "order", order: rowToOrder({ ...row, status: ORDER_FLOW[next], updated_at: ts }) });
  }
  return changed;
}

export function startSimulator(intervalMs = Math.max(1000, Math.min(5000, config.simMinuteMs / 4))): () => void {
  const timer = setInterval(() => {
    try {
      advanceOrders();
    } catch (err) {
      console.error("[simulator]", err);
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
