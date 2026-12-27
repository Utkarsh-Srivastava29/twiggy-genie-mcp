import type { NextFunction, Request, Response } from "express";
import { userIdForToken } from "../services/users.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}

export function bearerToken(req: Request): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const userId = userIdForToken(bearerToken(req));
  if (!userId) {
    res.status(401).set("WWW-Authenticate", 'Bearer realm="twiggy"').json({ error: { code: "UNAUTHORIZED", message: "Log in first." } });
    return;
  }
  req.userId = userId;
  next();
}

/** Tiny fixed-window rate limiter for auth endpoints (per IP, in memory). */
export function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { count: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? "unknown";
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.reset < now) {
      hits.set(key, { count: 1, reset: now + windowMs });
      return next();
    }
    if (++entry.count > max) {
      res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests, slow down." } });
      return;
    }
    next();
  };
}
