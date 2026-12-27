export interface Profile {
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens: string[];
  default_budget: number;
  city: string;
  address_line: string;
}
export interface User {
  id: string;
  email: string;
  name: string;
  profile: Profile;
}
export interface Meta {
  cities: Record<string, string[]>;
  diets: string[];
  allergens: string[];
}

const TOKEN_KEY = "twiggy_token";
export const tokenStore = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};

export class ApiError extends Error {
  constructor(public code: string, message: string, public status: number) {
    super(message);
  }
}

export async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const token = tokenStore.get();
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body?.error?.code ?? "ERROR", body?.error?.message ?? res.statusText, res.status);
  return body as T;
}

/** Reads a text/event-stream response from fetch (so we can send the Authorization header). */
export async function readSse(res: Response, onEvent: (type: string, data: any) => void, signal?: AbortSignal) {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (!signal?.aborted) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let type = "message";
      let data = "";
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) type = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (!data) continue;
      try {
        onEvent(type, JSON.parse(data));
      } catch {
        /* ignore malformed event */
      }
    }
  }
}

export async function streamPost(path: string, body: unknown, onEvent: (type: string, data: any) => void, signal?: AbortSignal) {
  const token = tokenStore.get();
  const res = await fetch(`/api${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new ApiError(err?.error?.code ?? "ERROR", err?.error?.message ?? res.statusText, res.status);
  }
  await readSse(res, onEvent, signal);
}

export async function listen(path: string, onEvent: (type: string, data: any) => void, signal: AbortSignal) {
  const token = tokenStore.get();
  const res = await fetch(`/api${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal });
  if (!res.ok) throw new ApiError("STREAM", "stream failed", res.status);
  await readSse(res, onEvent, signal);
}

export const rupees = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;
