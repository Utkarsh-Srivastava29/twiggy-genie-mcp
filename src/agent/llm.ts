/** Minimal streaming client for any OpenAI-compatible chat-completions API with tool calling. */

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string }; extra_content?: unknown }[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlmResult {
  content: string;
  /** extra_content carries provider data that must be sent back unchanged, e.g. Gemini's thought_signature. */
  toolCalls: { id: string; name: string; arguments: string; extra_content?: unknown }[];
  usage: { input: number; output: number };
}

interface ProviderConfig {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
}

const DEFAULTS: Record<string, { baseUrl: string; model: string }> = {
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-3.5-flash-lite" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-2.5-flash" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4.1-mini" },
};

export function llmConfig(): ProviderConfig | null {
  const provider = (process.env.LLM_PROVIDER || "gemini").toLowerCase();
  const apiKey = process.env.LLM_API_KEY || "";
  if (provider === "offline" || !apiKey) return null;
  const d = DEFAULTS[provider] ?? { baseUrl: process.env.LLM_BASE_URL || "", model: "" };
  const baseUrl = (provider === "custom" ? process.env.LLM_BASE_URL : d.baseUrl) || process.env.LLM_BASE_URL || "";
  const model = process.env.LLM_MODEL || d.model;
  if (!baseUrl || !model) return null;
  return { provider, baseUrl: baseUrl.replace(/\/$/, ""), model, apiKey };
}

export function describeLlm(): string {
  const c = llmConfig();
  return c ? `${c.provider} (${c.model})` : "offline planner (no LLM_API_KEY set)";
}

export function llmPricing() {
  return {
    inputPerM: Number(process.env.LLM_PRICE_INPUT_PER_M ?? 0.3),
    outputPerM: Number(process.env.LLM_PRICE_OUTPUT_PER_M ?? 2.5),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * After the provider reports an exhausted quota, skip it for a while so turns fall back to the offline
 * planner at once instead of waiting through retries.
 */
const QUOTA_COOLDOWN_MS = 10 * 60_000;
let pausedUntil = 0;
let pauseReason = "";

export function llmPaused(now = Date.now()): string | null {
  return now < pausedUntil ? pauseReason : null;
}

function isQuotaError(status: number, body: string): boolean {
  return status === 429 && /quota|exceeded|RESOURCE_EXHAUSTED|per day|perday/i.test(body);
}

export async function streamChat(
  messages: ChatMessage[],
  tools: ToolDef[],
  opts: { toolChoice?: "auto" | "none"; onText?: (delta: string) => void; signal?: AbortSignal } = {},
): Promise<LlmResult> {
  const cfg = llmConfig();
  if (!cfg) throw new Error("LLM is not configured");
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    temperature: 0.2,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (tools.length && opts.toolChoice !== "none") {
    body.tools = tools;
    body.tool_choice = opts.toolChoice ?? "auto";
  }

  let res: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (res.status === 400 && body.stream_options) {
      delete body.stream_options; // some compatible APIs reject it
      continue;
    }
    if (res.status === 429) {
      const body = await res.clone().text().catch(() => "");
      if (isQuotaError(429, body)) {
        pausedUntil = Date.now() + QUOTA_COOLDOWN_MS;
        pauseReason = "LLM quota exhausted; using the offline planner for 10 minutes";
        throw new Error(`LLM request failed (429): ${body.slice(0, 300)}`);
      }
    }
    if (res.status === 429 || res.status >= 500) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    break;
  }
  if (!res || !res.ok || !res.body) {
    const detail = res ? await res.text().catch(() => "") : "no response";
    throw new Error(`LLM request failed (${res?.status}): ${detail.slice(0, 300)}`);
  }

  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  let buffer = "";
  let content = "";
  const calls = new Map<number, { id: string; name: string; arguments: string; extra_content?: unknown }>();
  const usage = { input: 0, output: 0 };

  const handle = (line: string) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let chunk: any;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return;
    }
    if (chunk.usage) {
      usage.input = chunk.usage.prompt_tokens ?? usage.input;
      usage.output = chunk.usage.completion_tokens ?? usage.output;
    }
    const delta = chunk.choices?.[0]?.delta;
    if (!delta) return;
    if (typeof delta.content === "string" && delta.content) {
      content += delta.content;
      opts.onText?.(delta.content);
    }
    for (const tc of delta.tool_calls ?? []) {
      const idx = tc.index ?? calls.size;
      const cur: { id: string; name: string; arguments: string; extra_content?: unknown } =
        calls.get(idx) ?? { id: tc.id ?? `call_${idx}_${Date.now()}`, name: "", arguments: "" };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.arguments += tc.function.arguments;
      if (tc.extra_content) cur.extra_content = tc.extra_content;
      calls.set(idx, cur);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      handle(buffer.slice(0, nl).trim());
      buffer = buffer.slice(nl + 1);
    }
  }
  if (buffer.trim()) handle(buffer.trim());
  return { content, toolCalls: [...calls.values()].filter((c) => c.name), usage };
}
