import type { Allergen } from "../domain/guardrails.js";
import type { User } from "../services/users.js";
import type { ParsedIntent } from "./intent.js";
import type { ChatMessage } from "./llm.js";
import type { ToolOutcome } from "./mcpClient.js";

export type GenieEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; ms: number; data?: unknown; error?: unknown }
  | { type: "cart"; cart: unknown }
  | { type: "preview"; preview: unknown }
  | { type: "order"; order: unknown }
  | { type: "guardrail"; rule: string; message: string }
  | { type: "done"; conversation_id: string; awaiting: string | null; metrics: TurnMetrics };

export interface TurnMetrics {
  tool_calls: number;
  llm_calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  latency_ms: number;
  brain: "llm" | "offline" | "policy";
  /** Why the LLM planner was skipped this turn, when it failed and the offline planner took over. */
  llm_error?: string;
}

export interface PendingConfirmation {
  kind: "order" | "high_value";
  confirmation_id: string;
  total: number;
  expires_at: string;
}

export interface Suggestion {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  price: number;
}

export interface GenieState {
  pending?: PendingConfirmation | null;
  clarifications_in_a_row?: number;
  avoid_allergens?: Allergen[];
  last_constraints?: Partial<Pick<ParsedIntent, "maxTotal" | "maxEta" | "minSpice" | "maxSpice" | "vegOnly" | "query" | "cuisine">>;
  last_added_dish_id?: string;
  suggestions?: Suggestion[];
}

export interface Conversation {
  id: string;
  user_id: string;
  messages: ChatMessage[];
  state: GenieState;
}

export interface Tools {
  call(name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
}

export interface TurnContext {
  user: User;
  conversation: Conversation;
  parsed: ParsedIntent;
  tools: Tools;
  emit: (e: GenieEvent) => void;
  say: (text: string) => void;
  /** Records text that was already streamed token by token (LLM output). */
  appendSilently: (text: string) => void;
  /** Set by the policy layer when the request is too vague to act on: ask exactly one question. */
  mustClarify: boolean;
  metrics: TurnMetrics;
  signal?: AbortSignal;
}
