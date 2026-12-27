import { useState } from "react";
import { api, rupees } from "../api";

export interface Cart {
  restaurant: { id: string; name: string; is_open: boolean } | null;
  items: { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; spice_level: number; veg_type: string }[];
  item_count: number;
  total: number;
  eta_minutes: number | null;
  budget: number;
  over_budget: boolean;
  warnings: string[];
}

const VEG_DOT: Record<string, string> = { veg: "veg", egg: "egg", nonveg: "nonveg" };

export function CartPanel({ cart, onCart, onCheckout, busy }: { cart: Cart | null; onCart: (c: Cart) => void; onCheckout: () => void; busy: boolean }) {
  const [error, setError] = useState("");
  const setQty = async (dishId: string, quantity: number) => {
    setError("");
    try {
      onCart(await api<Cart>(`/cart/items/${dishId}`, { method: "PATCH", body: JSON.stringify({ quantity }) }));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="panel cart">
      <div className="panel-head">
        <h3>🛒 Cart</h3>
        {cart?.restaurant && <span className="muted small">{cart.restaurant.name}</span>}
      </div>
      {!cart?.items.length ? (
        <p className="muted small">Your cart is empty. Ask Genie for something tasty.</p>
      ) : (
        <>
          <ul className="cart-items">
            {cart.items.map((i) => (
              <li key={i.dish_id}>
                <span className={`dot ${VEG_DOT[i.veg_type]}`} aria-label={i.veg_type} />
                <div className="grow">
                  <div>{i.name}</div>
                  <div className="muted small">{rupees(i.unit_price)} · spice {i.spice_level}/5 · {i.dish_id}</div>
                </div>
                <div className="qty">
                  <button aria-label={`Fewer ${i.name}`} onClick={() => setQty(i.dish_id, i.quantity - 1)}>−</button>
                  <span>{i.quantity}</span>
                  <button aria-label={`More ${i.name}`} onClick={() => setQty(i.dish_id, i.quantity + 1)}>+</button>
                </div>
                <div className="line-total">{rupees(i.line_total)}</div>
              </li>
            ))}
          </ul>
          <div className="cart-total">
            <span>Total <span className="muted small">(free delivery)</span></span>
            <b>{rupees(cart.total)}</b>
          </div>
          {cart.eta_minutes != null && <div className="muted small">Arrives in about {cart.eta_minutes} min</div>}
          {cart.warnings.map((w) => <div key={w} className="warning small">{w}</div>)}
          {error && <div className="error small">{error}</div>}
          <button className="primary full" disabled={busy} onClick={onCheckout}>Review &amp; confirm with Genie</button>
        </>
      )}
    </div>
  );
}
