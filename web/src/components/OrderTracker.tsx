import { rupees } from "../api";

export interface Order {
  order_id: string;
  status: "PLACED" | "ACCEPTED" | "PREPARING" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED";
  restaurant: { id: string; name: string };
  items: { name: string; quantity: number }[];
  total: number;
  eta_minutes: number;
  minutes_remaining: number;
  cancellable: boolean;
  delivery_address: string;
}

export const STATUS_LABEL: Record<string, string> = {
  PLACED: "placed",
  ACCEPTED: "accepted by the restaurant",
  PREPARING: "being prepared",
  OUT_FOR_DELIVERY: "out for delivery",
  DELIVERED: "delivered 🎉",
  CANCELLED: "cancelled",
};

const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;

export function OrderTracker({ order, onCancel }: { order: Order | null; onCancel: () => void }) {
  if (!order) {
    return (
      <div className="panel">
        <h3>🛵 Live order</h3>
        <p className="muted small">No orders yet. Status updates appear here and in the chat as they happen.</p>
      </div>
    );
  }
  const current = STEPS.indexOf(order.status as (typeof STEPS)[number]);
  return (
    <div className="panel">
      <div className="panel-head">
        <h3>🛵 Live order</h3>
        <span className="muted small">{order.order_id}</span>
      </div>
      <div className="small">
        {order.restaurant.name} · {rupees(order.total)}
        <div className="muted">{order.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")}</div>
      </div>
      {order.status === "CANCELLED" ? (
        <div className="warning">This order was cancelled.</div>
      ) : (
        <ol className="steps">
          {STEPS.map((s, i) => (
            <li key={s} className={i < current ? "done" : i === current ? "current" : ""}>
              {s.replace(/_/g, " ").toLowerCase()}
            </li>
          ))}
        </ol>
      )}
      {!["DELIVERED", "CANCELLED"].includes(order.status) && <div className="muted small">About {order.minutes_remaining} min to go (simulated clock)</div>}
      {order.cancellable && <button className="ghost full" onClick={onCancel}>Cancel order</button>}
    </div>
  );
}
