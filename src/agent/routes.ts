import express from "express";
import { z } from "zod";
import { requireAuth } from "../api/auth.js";
import { describeLlm } from "./llm.js";
import { loadConversation, runGenieTurn } from "./genie.js";

export function genieRouter() {
  const r = express.Router();

  r.get("/info", (_req, res) => res.json({ brain: describeLlm() }));

  /** One chat turn, streamed back as server-sent events (text deltas, tool calls, cart, preview, order). */
  r.post("/chat", requireAuth, async (req, res) => {
    const parsed = z.object({ message: z.string().min(1).max(2000), conversation_id: z.string().max(64).nullish() }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "INVALID_INPUT", message: "message is required" } });
      return;
    }
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    const send = (e: { type: string }) => {
      if (!res.writableEnded) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    try {
      await runGenieTurn(req.userId!, parsed.data.conversation_id, parsed.data.message, send, { signal: controller.signal });
    } catch (err) {
      console.error("[genie]", err);
      send({ type: "error", message: "Genie failed to answer." } as any);
    }
    res.end();
  });

  r.get("/conversations/:id", requireAuth, (req, res) => {
    const c = loadConversation(req.userId!, String(req.params.id));
    const messages = c.messages
      .filter((m) => (m.role === "user" || m.role === "assistant") && m.content && !m.tool_calls)
      .map((m) => ({ role: m.role, content: m.content }));
    res.json({ id: c.id, messages, awaiting: c.state.pending?.kind ?? null });
  });

  return r;
}
