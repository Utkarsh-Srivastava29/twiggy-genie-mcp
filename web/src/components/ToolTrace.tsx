import { useState } from "react";

export interface ToolEvent {
  id: string;
  name: string;
  args: Record<string, unknown>;
  pending?: boolean;
  ok?: boolean;
  ms?: number;
  data?: any;
  error?: { code: string; message: string };
}

function summarize(t: ToolEvent): string {
  if (t.pending) return "running…";
  if (!t.ok) return `${t.error?.code ?? "error"}`;
  const d = t.data;
  switch (t.name) {
    case "search_restaurants":
      return `${d.total_matches} restaurants${d.excluded_dishes_for_safety ? `, ${d.excluded_dishes_for_safety} unsafe dishes hidden` : ""}`;
    case "get_menu":
      return `${d.dishes.length} dishes, ${d.safe_dish_count} safe`;
    case "add_to_cart":
    case "update_cart_item":
    case "view_cart":
    case "clear_cart":
      return `${d.item_count} items · ₹${d.total}`;
    case "preview_order":
      return `₹${d.total} · ${d.eta_minutes} min · confirmation issued`;
    case "place_order":
    case "track_order":
    case "cancel_order":
      return `${d.order_id} ${d.status}`;
    default:
      return "ok";
  }
}

function args(a: Record<string, unknown>) {
  const s = Object.entries(a)
    .filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join("|") : String(v)}`)
    .join(", ");
  return s.length > 90 ? `${s.slice(0, 90)}…` : s;
}

export function ToolTrace({ tools }: { tools: ToolEvent[] }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="trace" aria-label="Tool calls">
      {tools.map((t) => (
        <div key={t.id} className={`tool ${t.pending ? "pending" : t.ok ? "ok" : "fail"}`}>
          <button className="tool-head" onClick={() => setOpen(open === t.id ? null : t.id)} aria-expanded={open === t.id}>
            <span className="tool-name">⚙ {t.name}</span>
            <span className="tool-args">({args(t.args)})</span>
            <span className="tool-sum">→ {summarize(t)}</span>
            {t.ms != null && <span className="tool-ms">{t.ms}ms</span>}
          </button>
          {open === t.id && <pre className="tool-body">{JSON.stringify(t.ok ? t.data : t.error, null, 2)}</pre>}
        </div>
      ))}
    </div>
  );
}
