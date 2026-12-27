import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Request, Response, Router } from "express";
import express from "express";
import { bearerToken } from "../api/auth.js";
import { userIdForToken } from "../services/users.js";
import { createTwiggyMcpServer } from "./server.js";

/**
 * Remote MCP endpoint (Streamable HTTP, stateless). Every request carries the user's bearer token;
 * a fresh server instance bound to that user handles it, so tools can never see another user's data.
 */
export function mcpRouter(): Router {
  const router = express.Router();

  router.post("/", async (req: Request, res: Response) => {
    const userId = userIdForToken(bearerToken(req));
    if (!userId) {
      res
        .status(401)
        .set("WWW-Authenticate", 'Bearer realm="twiggy", error="invalid_token"')
        .json({ jsonrpc: "2.0", error: { code: -32001, message: "Missing or invalid bearer token. See README: POST /api/eval/token or log in." }, id: null });
      return;
    }
    const server = createTwiggyMcpServer(userId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("[mcp]", err);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });

  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. This server is stateless: use POST." }, id: null });
  };
  router.get("/", notAllowed);
  router.delete("/", notAllowed);
  return router;
}
