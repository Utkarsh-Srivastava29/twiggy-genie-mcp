import express from "express";
import fs from "node:fs";
import path from "node:path";
import { ROOT_DIR } from "./config.js";
import { genieRouter } from "./agent/routes.js";
import { apiRouter, errorHandler } from "./api/routes.js";
import { mcpRouter } from "./mcp/http.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "100kb" }));
  app.use((_req, res, next) => {
    res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" });
    next();
  });
  // MCP clients (Inspector in a browser) call cross-origin with an Authorization header.
  app.use("/mcp", (req, res, next) => {
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
      "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
      "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
    });
    if (req.method === "OPTIONS") return void res.sendStatus(204);
    next();
  });
  app.use("/mcp", mcpRouter());
  app.use("/api/genie", genieRouter());
  app.use("/api", apiRouter());
  app.use("/api", (_req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "No such endpoint" } }));

  const webDist = path.join(ROOT_DIR, "dist", "web");
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist, { index: false, maxAge: "1h" }));
    app.get(/^\/(?!api|mcp).*/, (_req, res) => res.sendFile(path.join(webDist, "index.html")));
  }
  app.use(errorHandler);
  return app;
}
