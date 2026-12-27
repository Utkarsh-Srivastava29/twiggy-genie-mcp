import { useCallback, useEffect, useRef, useState } from "react";
import { api, listen, rupees, streamPost, type Meta, type User } from "../api";
import { Markdown } from "../markdown";
import { CartPanel, type Cart } from "./CartPanel";
import { OrderTracker, STATUS_LABEL, type Order } from "./OrderTracker";
import { ProfileModal } from "./ProfileModal";
import { ToolTrace, type ToolEvent } from "./ToolTrace";
import { useVoice } from "./useVoice";

interface ChatItem {
  id: string;
  role: "user" | "assistant" | "status";
  text: string;
  tools?: ToolEvent[];
  guardrails?: string[];
  preview?: any;
  awaiting?: string | null;
  metrics?: any;
  streaming?: boolean;
}

const SUGGESTIONS = [
  "Order something spicy under ₹300 that arrives in 30 minutes",
  "Chicken biryani for two",
  "Something light for lunch",
  "My usual",
  "Where is my order?",
];

function PreviewCard({ preview }: { preview: any }) {
  return (
    <div className="preview-card">
      <div className="small muted">Order preview · {preview.restaurant.name}</div>
      <ul>
        {preview.items.map((i: any) => <li key={i.dish_id}>{i.quantity} × {i.name} — {rupees(i.line_total)}</li>)}
      </ul>
      <div><b>Total {rupees(preview.total)}</b> · about {preview.eta_minutes} min · {preview.delivery_address}</div>
    </div>
  );
}

let seq = 0;
const uid = () => `m${Date.now()}${seq++}`;

export function GenieScreen({ user, meta, onUser, onLogout }: { user: User; meta: Meta; onUser: (u: User) => void; onLogout: () => void }) {
  const [items, setItems] = useState<ChatItem[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [cart, setCart] = useState<Cart | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [brain, setBrain] = useState("");
  const [showProfile, setShowProfile] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(() => localStorage.getItem("twiggy_conversation"));
  const scroller = useRef<HTMLDivElement>(null);
  const lastStatus = useRef<Record<string, string>>({});
  const voice = useVoice((text) => send(text));

  const patchLast = (fn: (m: ChatItem) => ChatItem) =>
    setItems((list) => {
      const idx = list.map((m) => m.role).lastIndexOf("assistant");
      if (idx < 0) return list;
      const copy = list.slice();
      copy[idx] = fn(copy[idx]);
      return copy;
    });

  /* initial state + restore the previous conversation */
  useEffect(() => {
    api<Cart>("/cart").then(setCart).catch(() => undefined);
    api<{ brain: string }>("/genie/info").then((r) => setBrain(r.brain)).catch(() => undefined);
    api<{ orders: Order[] }>("/orders").then((r) => {
      const active = r.orders.find((o) => !["DELIVERED", "CANCELLED"].includes(o.status)) ?? r.orders[0];
      if (active) {
        setOrder(active);
        lastStatus.current[active.order_id] = active.status;
      }
    }).catch(() => undefined);
    if (conversationId) {
      api<{ messages: { role: "user" | "assistant"; content: string }[]; awaiting: string | null }>(`/genie/conversations/${conversationId}`)
        .then((c) => setItems(c.messages.map((m) => ({ id: uid(), role: m.role, text: m.content }))))
        .catch(() => setConversationId(null));
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /* live cart + order status pushed from the server (SSE) */
  useEffect(() => {
    const ctrl = new AbortController();
    const connect = () =>
      listen("/events", (type, data) => {
        if (type === "cart") setCart(data.cart);
        if (type === "order") {
          const o: Order = data.order;
          setOrder(o);
          const prev = lastStatus.current[o.order_id];
          if (prev && prev !== o.status) {
            setItems((list) => [...list, { id: uid(), role: "status", text: `Order ${o.order_id}: ${STATUS_LABEL[o.status] ?? o.status}` }]);
            if (voice.speakOn) voice.speak(`Your order is ${STATUS_LABEL[o.status] ?? o.status}`);
          }
          lastStatus.current[o.order_id] = o.status;
        }
      }, ctrl.signal).catch(() => {
        if (!ctrl.signal.aborted) setTimeout(connect, 3000);
      });
    connect();
    return () => ctrl.abort();
  }, [voice.speakOn]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [items]);

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || busy) return;
      setInput("");
      setBusy(true);
      setItems((list) => [...list, { id: uid(), role: "user", text }, { id: uid(), role: "assistant", text: "", tools: [], guardrails: [], streaming: true }]);
      let finalText = "";
      try {
        await streamPost("/genie/chat", { message: text, conversation_id: conversationId }, (type, e) => {
          switch (type) {
            case "text":
              finalText += e.delta;
              patchLast((m) => ({ ...m, text: m.text + e.delta }));
              break;
            case "tool_call":
              patchLast((m) => ({ ...m, tools: [...(m.tools ?? []), { id: e.id, name: e.name, args: e.args, pending: true }] }));
              break;
            case "tool_result":
              patchLast((m) => ({ ...m, tools: (m.tools ?? []).map((t) => (t.id === e.id ? { ...t, pending: false, ok: e.ok, ms: e.ms, data: e.data, error: e.error } : t)) }));
              break;
            case "guardrail":
              patchLast((m) => ({ ...m, guardrails: [...(m.guardrails ?? []), e.message] }));
              break;
            case "cart":
              setCart(e.cart);
              break;
            case "preview":
              patchLast((m) => ({ ...m, preview: e.preview }));
              break;
            case "order":
              setOrder(e.order);
              lastStatus.current[e.order.order_id] = e.order.status;
              break;
            case "done":
              setConversationId(e.conversation_id);
              localStorage.setItem("twiggy_conversation", e.conversation_id);
              patchLast((m) => ({ ...m, streaming: false, awaiting: e.awaiting, metrics: e.metrics }));
              break;
            case "error":
              patchLast((m) => ({ ...m, text: m.text || e.message, streaming: false }));
          }
        });
        if (voice.speakOn && finalText) voice.speak(finalText);
      } catch (err) {
        patchLast((m) => ({ ...m, text: `⚠️ ${(err as Error).message}`, streaming: false }));
      } finally {
        patchLast((m) => ({ ...m, streaming: false }));
        setBusy(false);
      }
    },
    [busy, conversationId, voice],
  );

  const newChat = () => {
    setItems([]);
    setConversationId(null);
    localStorage.removeItem("twiggy_conversation");
  };

  const p = user.profile;
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><span aria-hidden>🧞</span> Twiggy <b>Genie</b></div>
        <div className="profile-pill" title="Your profile drives every guardrail">
          {p.diet} · {p.allergens.length ? `no ${p.allergens.map((a) => a.replace("_", " ")).join(", ")}` : "no allergies"} · {rupees(p.default_budget)} · {p.address_line}, {p.city}
        </div>
        <div className="top-actions">
          <button className="ghost" onClick={newChat}>New chat</button>
          <button className="ghost" onClick={() => setShowProfile(true)}>Profile</button>
          <button className="ghost" onClick={onLogout}>Log out</button>
        </div>
      </header>

      <main className="layout">
        <section className="chat" aria-label="Chat with Genie">
          <div className="messages" ref={scroller} aria-live="polite">
            {!items.length && (
              <div className="welcome">
                <h2>Hi {user.name.split(" ")[0]}, what are you craving?</h2>
                <p className="muted">I'll stick to your profile, show you a preview, and only order when you say yes.</p>
                <div className="suggestions">
                  {SUGGESTIONS.map((s) => <button key={s} className="chip" onClick={() => send(s)}>{s}</button>)}
                </div>
              </div>
            )}
            {items.map((m) =>
              m.role === "status" ? (
                <div key={m.id} className="status-line">🛵 {m.text}</div>
              ) : (
                <div key={m.id} className={`bubble ${m.role}`}>
                  {m.role === "assistant" && !!m.tools?.length && <ToolTrace tools={m.tools} />}
                  {m.role === "assistant" && m.guardrails?.map((g, i) => <div key={i} className="guardrail">🛡️ {g}</div>)}
                  {m.text ? <Markdown text={m.text} /> : m.streaming ? <span className="typing">Genie is thinking…</span> : null}
                  {m.preview && !m.text.includes("Order preview from") && <PreviewCard preview={m.preview} />}
                  {m.role === "assistant" && m.awaiting && !m.streaming && m === items[items.length - 1] && (
                    <div className="confirm-row">
                      <button className="primary" disabled={busy} onClick={() => send("yes")}>{m.awaiting === "high_value" ? "Yes, I confirm again" : "Yes, place order"}</button>
                      <button className="ghost" disabled={busy} onClick={() => send("no")}>Not now</button>
                    </div>
                  )}
                  {m.metrics && <div className="meta-line">{m.metrics.tool_calls} tool calls · {(m.metrics.latency_ms / 1000).toFixed(1)}s · {m.metrics.brain}{m.metrics.llm_error ? " (AI model unavailable, used offline planner)" : ""}</div>}
                </div>
              ),
            )}
          </div>
          <form className="composer" onSubmit={(e) => { e.preventDefault(); void send(input); }}>
            {voice.supported && (
              <button type="button" className={`icon ${voice.listening ? "rec" : ""}`} title="Speak" aria-label="Speak your order" onClick={voice.toggleListen}>🎙️</button>
            )}
            <input value={input} onChange={(e) => setInput(e.target.value)} placeholder='Try "something spicy under ₹300 in 30 minutes"' aria-label="Message" disabled={busy} />
            <button type="button" className={`icon ${voice.speakOn ? "on" : ""}`} title="Read replies aloud" aria-label="Read replies aloud" onClick={voice.toggleSpeak}>🔊</button>
            <button className="primary" disabled={busy || !input.trim()}>Send</button>
          </form>
          {brain && <div className="brain muted small">Genie brain: {brain}</div>}
        </section>

        <aside className="side">
          <CartPanel cart={cart} onCart={setCart} onCheckout={() => send("Show my cart and preview the order")} busy={busy} />
          <OrderTracker order={order} onCancel={() => send("cancel my order")} />
        </aside>
      </main>
      {showProfile && <ProfileModal meta={meta} user={user} onClose={() => setShowProfile(false)} onSaved={(u) => { onUser(u); setShowProfile(false); }} />}
    </div>
  );
}
