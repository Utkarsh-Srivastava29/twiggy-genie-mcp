/**
 * Genie turn orchestration and the agent policy that lives in code:
 *  - place_order is never exposed to the model; only this file calls it, and only after the user's "yes"
 *  - orders above ₹2,000 need a second "yes"
 *  - vague requests get exactly one clarifying question
 *  - allergens mentioned in chat are injected into every search / add_to_cart call
 */
import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { normalizeAllergens } from "../domain/guardrails.js";
import { newId, nowIso } from "../lib/util.js";
import { getUser } from "../services/users.js";
import { isAffirmative, isAmbiguousOrder, isNegative, parseIntent } from "./intent.js";
import { llmConfig, llmPaused, type ChatMessage } from "./llm.js";
import { runLlmPlanner } from "./llmPlanner.js";
import { TwiggyToolClient, type ToolOutcome } from "./mcpClient.js";
import { formatOrderPlaced, formatPreview, runOfflinePlanner } from "./offlinePlanner.js";
import type { Conversation, GenieEvent, GenieState, TurnContext, TurnMetrics } from "./types.js";

const CART_TOOLS = new Set(["add_to_cart", "update_cart_item", "clear_cart"]);

/* ------------------------------ persistence ------------------------------ */

export function loadConversation(userId: string, id?: string | null): Conversation {
  const db = getDb();
  if (id) {
    const row = db.prepare("SELECT * FROM conversations WHERE id = ? AND user_id = ?").get(id, userId) as any;
    if (row) return { id: row.id, user_id: userId, messages: JSON.parse(row.messages), state: JSON.parse(row.state) };
  }
  const conv: Conversation = { id: newId("conv"), user_id: userId, messages: [], state: {} };
  db.prepare("INSERT INTO conversations (id, user_id, messages, state, created_at, updated_at) VALUES (?, ?, '[]', '{}', ?, ?)").run(
    conv.id, userId, nowIso(), nowIso(),
  );
  return conv;
}

function saveConversation(c: Conversation) {
  const messages = c.messages.slice(-80);
  getDb().prepare("UPDATE conversations SET messages = ?, state = ?, updated_at = ? WHERE id = ? AND user_id = ?").run(
    JSON.stringify(messages), JSON.stringify(c.state), nowIso(), c.id, c.user_id,
  );
}

/* ------------------------------ guarded tools ------------------------------ */

interface TurnRecord {
  preview: any | null;
  cartChangedAfterPreview: boolean;
  order: any | null;
}

function guardedTools(client: TwiggyToolClient, state: GenieState, emit: (e: GenieEvent) => void, metrics: TurnMetrics, record: TurnRecord) {
  let seq = 0;
  const call = async (name: string, args: Record<string, unknown> = {}, opts: { policy?: boolean } = {}): Promise<ToolOutcome> => {
    const id = `t${Date.now().toString(36)}${seq++}`;
    const finalArgs = { ...args };
    if (name === "place_order" && !opts.policy) {
      const error = { code: "POLICY_BLOCKED", message: "Genie places orders only after the user replies yes to a preview. Call preview_order instead." };
      emit({ type: "guardrail", rule: "confirmation", message: error.message });
      return { ok: false, data: null, error, ms: 0 };
    }
    // Allergens the user mentioned in this chat are enforced on every search and cart write.
    if ((name === "search_restaurants" || name === "add_to_cart") && state.avoid_allergens?.length) {
      const given = Array.isArray(finalArgs.avoid_allergens) ? (finalArgs.avoid_allergens as string[]) : [];
      finalArgs.avoid_allergens = [...new Set([...normalizeAllergens(given), ...state.avoid_allergens])];
    }
    emit({ type: "tool_call", id, name, args: finalArgs });
    const out = await client.call(name, finalArgs);
    metrics.tool_calls++;
    emit({ type: "tool_result", id, name, ok: out.ok, ms: out.ms, data: out.data ?? undefined, error: out.error });
    if (!out.ok && out.error && /CONFLICT|CLOSED/.test(out.error.code)) {
      emit({ type: "guardrail", rule: out.error.code, message: out.error.message });
    }
    if (out.ok && CART_TOOLS.has(name)) {
      emit({ type: "cart", cart: out.data });
      if (record.preview) record.cartChangedAfterPreview = true;
      if (name === "add_to_cart") state.last_added_dish_id = String(finalArgs.dish_id).toUpperCase();
    }
    if (out.ok && name === "preview_order") {
      record.preview = out.data;
      record.cartChangedAfterPreview = false;
      emit({ type: "preview", preview: out.data });
    }
    if (out.ok && name === "place_order") {
      record.order = out.data;
      emit({ type: "order", order: out.data });
    }
    return out;
  };
  return { call };
}

/* ------------------------------- the turn ------------------------------- */

export interface TurnResult {
  conversation_id: string;
  reply: string;
  awaiting: string | null;
  metrics: TurnMetrics;
  preview: any | null;
  order: any | null;
}

export async function runGenieTurn(
  userId: string,
  conversationId: string | null | undefined,
  message: string,
  emit: (e: GenieEvent) => void = () => undefined,
  opts: { signal?: AbortSignal; forceOffline?: boolean } = {},
): Promise<TurnResult> {
  const started = Date.now();
  const user = getUser(userId);
  const conversation = loadConversation(userId, conversationId);
  const state = conversation.state;
  const metrics: TurnMetrics = { tool_calls: 0, llm_calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, latency_ms: 0, brain: "policy" };
  const record: TurnRecord = { preview: null, cartChangedAfterPreview: false, order: null };
  const client = await new TwiggyToolClient(userId).init();
  const tools = guardedTools(client, state, emit, metrics, record);

  let reply = "";
  const say = (text: string) => {
    if (!text) return;
    const chunk = reply && !reply.endsWith("\n") ? `\n\n${text}` : text;
    reply += chunk;
    emit({ type: "text", delta: chunk });
  };

  const appendSilently = (text: string) => {
    if (text) reply += reply && !reply.endsWith("\n") ? `\n\n${text}` : text;
  };

  const text = message.trim().slice(0, 2000);
  const parsed = parseIntent(text);
  if (parsed.avoid.length) state.avoid_allergens = [...new Set([...(state.avoid_allergens ?? []), ...parsed.avoid])];
  conversation.messages.push({ role: "user", content: text });

  try {
    /* 1. A preview is waiting for the user's answer: the policy layer handles yes / no. */
    const pending = state.pending;
    let handled = false;
    if (pending) {
      if (new Date(pending.expires_at).getTime() < Date.now() && isAffirmative(text)) {
        state.pending = null;
        const again = await tools.call("preview_order");
        if (again.ok) {
          say(`That preview expired, so here it is again:\n\n${formatPreview(again.data)}`);
        } else say(`That preview expired and I couldn't refresh it: ${again.error?.message}`);
        handled = true;
      } else if (isAffirmative(text)) {
        handled = true;
        const placed = await tools.call(
          "place_order",
          { confirmation_id: pending.confirmation_id, ...(pending.kind === "high_value" ? { high_value_confirmed: true } : {}) },
          { policy: true },
        );
        if (placed.ok) {
          state.pending = null;
          say(formatOrderPlaced(placed.data));
        } else if (placed.error?.code === "HIGH_VALUE_CONFIRMATION_REQUIRED") {
          state.pending = { ...pending, kind: "high_value" };
          emit({ type: "guardrail", rule: "high_value", message: placed.error.message });
          say(
            `Just checking once more: this order comes to **₹${pending.total}**, which is above ₹${config.highValueThreshold.toLocaleString("en-IN")}. ` +
              `Reply **yes** again to place it, or tell me what to change.`,
          );
        } else if (placed.error && ["CART_CHANGED", "CONFIRMATION_EXPIRED", "CONFIRMATION_USED"].includes(placed.error.code)) {
          state.pending = null;
          const again = await tools.call("preview_order");
          if (again.ok) say(`Your cart changed since the last preview, so here's the updated one:\n\n${formatPreview(again.data)}`);
          else say(`I couldn't place it: ${placed.error.message}`);
        } else {
          state.pending = null;
          say(`I couldn't place the order: ${placed.error?.message ?? "unknown error"}`);
        }
      } else if (isNegative(text) && text.split(/\s+/).length <= 3) {
        handled = true;
        state.pending = null;
        say("Okay, I haven't placed anything. Your cart is still there. Want to change something?");
      } else {
        // Anything else is a change request: the old confirmation is dropped and the planner takes over.
        state.pending = null;
      }
    } else if (parsed.kind === "affirm") {
      handled = true;
      say("There's nothing waiting for your confirmation right now. What would you like to eat?");
    }

    /* 2. Otherwise: decide ask-vs-act in code, then hand over to the planner. */
    if (!handled) {
      const cart = await client.call("view_cart");
      const cartEmpty = !cart.ok || !cart.data?.items?.length;
      const editsNothing = ["quantity", "swap", "remove"].includes(parsed.kind) && cartEmpty;
      const vague = isAmbiguousOrder(parsed) || editsNothing;
      const asked = state.clarifications_in_a_row ?? 0;
      const mustClarify = vague && asked < 1;
      state.clarifications_in_a_row = mustClarify ? asked + 1 : 0;

      const ctx: TurnContext = { user, conversation, parsed, tools, emit, say, appendSilently, mustClarify, metrics, signal: opts.signal };
      const paused = llmConfig() ? llmPaused() : null;
      const useLlm = !opts.forceOffline && !!llmConfig() && !paused;
      if (paused) metrics.llm_error = paused;
      if (useLlm) {
        metrics.brain = "llm";
        try {
          await runLlmPlanner(ctx, client.tools);
        } catch (err) {
          const message = (err as Error).message;
          console.error("[genie] LLM planner failed, using offline planner:", message);
          metrics.brain = "offline";
          // Surface a short, key-free reason so a misconfigured provider is visible from the UI and evals.
          metrics.llm_error = message.replace(/AIza[0-9A-Za-z_-]+|sk-[0-9A-Za-z_-]+/g, "[redacted]").replace(/\s+/g, " ").slice(0, 400);
          if (!reply) await runOfflinePlanner(ctx);
        }
      } else {
        metrics.brain = "offline";
        await runOfflinePlanner(ctx);
      }
    }

    /* 3. A fresh preview this turn becomes the pending confirmation. */
    if (record.preview && !record.cartChangedAfterPreview) {
      const p = record.preview;
      state.pending = { kind: "order", confirmation_id: p.confirmation_id, total: p.total, expires_at: p.expires_at };
      const notes: string[] = [];
      const ask = state.last_constraints?.maxTotal;
      if (ask && p.total > ask) notes.push(`Heads-up: the total ₹${p.total} is above the ₹${ask} you asked for.`);
      else if (p.over_budget) notes.push(`Heads-up: the total ₹${p.total} is above your default budget of ₹${p.budget}.`);
      if (p.requires_high_value_confirmation) notes.push(`Since it's above ₹${config.highValueThreshold.toLocaleString("en-IN")}, I'll ask you to confirm twice.`);
      if (notes.length) say(notes.join(" "));
      if (!/\byes\b/i.test(reply)) say("Reply **yes** to place this order, or tell me what to change.");
    } else if (record.preview && record.cartChangedAfterPreview) {
      state.pending = null;
    }
  } catch (err) {
    console.error("[genie] turn failed", err);
    say("Sorry, something went wrong on my side. Please try again.");
  } finally {
    await client.close();
  }

  metrics.latency_ms = Date.now() - started;
  if (reply) conversation.messages.push({ role: "assistant", content: reply });
  saveConversation(conversation);
  const awaiting = state.pending ? state.pending.kind : null;
  emit({ type: "done", conversation_id: conversation.id, awaiting, metrics });
  return { conversation_id: conversation.id, reply, awaiting, metrics, preview: record.preview, order: record.order };
}

export function trimHistory(messages: ChatMessage[], max = 40): ChatMessage[] {
  if (messages.length <= max) return messages;
  let start = messages.length - max;
  while (start < messages.length && messages[start].role !== "user") start++;
  return messages.slice(start);
}
