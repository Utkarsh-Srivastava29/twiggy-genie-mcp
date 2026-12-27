import express, { type NextFunction, type Request, type Response } from "express";
import { ZodError, z } from "zod";
import { CITIES } from "../domain/geo.js";
import { ALLERGENS, DIETS } from "../domain/guardrails.js";
import { AppError } from "../lib/util.js";
import { addToCart, clearCart, updateCartItem, viewCart } from "../services/cart.js";
import { getMenu, searchRestaurants } from "../services/catalog.js";
import { subscribe } from "../services/events.js";
import { cancelOrder, getOrder, listOrders, pastOrdersSummary, placeOrder, previewOrder } from "../services/orders.js";
import { createEvalUser, getUser, login, publicUser, revokeToken, signup, updateProfile } from "../services/users.js";
import { bearerToken, rateLimit, requireAuth } from "./auth.js";

type Handler = (req: Request, res: Response) => unknown;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  try {
    const out = fn(req, res);
    if (out instanceof Promise) out.catch(next);
  } catch (err) {
    next(err);
  }
};

const num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
const bool = (v: unknown) => (v === undefined ? undefined : v === "true" || v === "1");

export function apiRouter() {
  const r = express.Router();
  const authLimiter = rateLimit(30, 60_000);

  r.get("/health", (_req, res) => res.json({ ok: true, service: "twiggy", time: new Date().toISOString() }));

  r.get("/meta", (_req, res) =>
    res.json({
      cities: Object.fromEntries(Object.entries(CITIES).map(([c, v]) => [c, v.localities.map((l) => l.name)])),
      diets: DIETS,
      allergens: ALLERGENS,
    }),
  );

  /* ------------------------------ auth ------------------------------ */
  r.post("/auth/signup", authLimiter, h((req, res) => {
    const { user, token } = signup(req.body);
    res.status(201).json({ token, user: publicUser(user) });
  }));

  r.post("/auth/login", authLimiter, h((req, res) => {
    const { user, token } = login(req.body?.email, req.body?.password);
    res.json({ token, user: publicUser(user) });
  }));

  r.post("/auth/logout", requireAuth, h((req, res) => {
    revokeToken(bearerToken(req)!);
    res.json({ ok: true });
  }));

  /** Automated-test hook from the brief: fresh user with the given profile, token usable on /mcp. */
  r.post("/eval/token", rateLimit(120, 60_000), h((req, res) => {
    const { token, user } = createEvalUser(req.body ?? {});
    res.status(201).json({ token, user_id: user.id, profile: user.profile });
  }));

  r.get("/me", requireAuth, h((req, res) => res.json({ user: publicUser(getUser(req.userId!)) })));
  r.put("/me/profile", requireAuth, h((req, res) => res.json({ user: publicUser(updateProfile(req.userId!, req.body)) })));

  /* ---------------------------- catalogue ---------------------------- */
  r.get("/restaurants", requireAuth, h((req, res) => {
    const q = req.query;
    const avoid = typeof q.avoid_allergens === "string" ? q.avoid_allergens.split(",").filter(Boolean) : undefined;
    res.json(
      searchRestaurants(getUser(req.userId!).profile, {
        query: q.query as string | undefined,
        cuisine: q.cuisine as string | undefined,
        veg_only: bool(q.veg_only),
        max_price: num(q.max_price),
        min_rating: num(q.min_rating),
        max_eta_minutes: num(q.max_eta_minutes),
        min_spice: num(q.min_spice),
        max_spice: num(q.max_spice),
        avoid_allergens: avoid,
        include_closed: bool(q.include_closed),
        sort: q.sort as any,
        limit: num(q.limit),
      }),
    );
  }));

  r.get("/restaurants/:id/menu", requireAuth, h((req, res) => {
    res.json(getMenu(getUser(req.userId!).profile, String(req.params.id), { only_safe: bool(req.query.only_safe) }));
  }));

  /* ------------------------------- cart ------------------------------- */
  r.get("/cart", requireAuth, h((req, res) => res.json(viewCart(req.userId!))));
  r.post("/cart/items", requireAuth, h((req, res) => {
    const body = z
      .object({ dish_id: z.string(), quantity: z.number().int().optional(), replace_cart: z.boolean().optional() })
      .parse(req.body);
    res.json(addToCart(req.userId!, body));
  }));
  r.patch("/cart/items/:dishId", requireAuth, h((req, res) => {
    const { quantity } = z.object({ quantity: z.number().int() }).parse(req.body);
    res.json(updateCartItem(req.userId!, { dish_id: String(req.params.dishId), quantity }));
  }));
  r.delete("/cart", requireAuth, h((req, res) => res.json(clearCart(req.userId!))));

  /* ------------------------------ orders ------------------------------ */
  r.post("/orders/preview", requireAuth, h((req, res) => res.json(previewOrder(req.userId!))));
  r.post("/orders", requireAuth, h((req, res) => {
    const body = z.object({ confirmation_id: z.string(), high_value_confirmed: z.boolean().optional() }).parse(req.body ?? {});
    res.status(201).json(placeOrder(req.userId!, body));
  }));
  r.get("/orders", requireAuth, h((req, res) => res.json({ orders: listOrders(req.userId!, 20) })));
  r.get("/orders/history", requireAuth, h((req, res) => res.json(pastOrdersSummary(req.userId!))));
  r.get("/orders/:id", requireAuth, h((req, res) => res.json(getOrder(req.userId!, String(req.params.id)))));
  r.post("/orders/:id/cancel", requireAuth, h((req, res) => {
    res.json(cancelOrder(req.userId!, String(req.params.id), typeof req.body?.reason === "string" ? req.body.reason : undefined));
  }));

  /** Server-sent events for this user: live cart and order-status updates (G3). */
  r.get("/events", requireAuth, (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    res.write(`event: ready\ndata: {}\n\n`);
    const unsubscribe = subscribe(req.userId!, (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
    const ping = setInterval(() => res.write(`: ping\n\n`), 20_000);
    req.on("close", () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  return r;
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: { code: "INVALID_INPUT", message: err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") } });
    return;
  }
  if (err && typeof err === "object" && "type" in err && (err as any).type === "entity.parse.failed") {
    res.status(400).json({ error: { code: "INVALID_JSON", message: "Request body is not valid JSON." } });
    return;
  }
  console.error("[api]", err);
  res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Something went wrong." } });
}
