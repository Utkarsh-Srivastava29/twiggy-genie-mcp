import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { z } from "zod";
import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { CITIES, normalizeCity } from "../domain/geo.js";
import { DIETS, normalizeAllergens, type Diet } from "../domain/guardrails.js";
import { AppError, newId, nowIso, parseJsonArray, sha256 } from "../lib/util.js";

export interface Profile {
  diet: Diet;
  allergens: string[];
  default_budget: number;
  city: string;
  address_line: string;
  lat: number;
  lng: number;
}

export interface User {
  id: string;
  email: string;
  name: string;
  is_eval: boolean;
  profile: Profile;
}

export const profileInputSchema = z.object({
  diet: z.enum(DIETS as [Diet, ...Diet[]]),
  allergens: z.array(z.string()).max(10).default([]),
  default_budget: z.number().int().min(50).max(100000).default(500),
  city: z.string(),
  locality: z.string().optional(),
  address_line: z.string().min(3).max(200).optional(),
});
export type ProfileInput = z.input<typeof profileInputSchema>;

function resolveProfile(input: ProfileInput): Profile {
  const p = profileInputSchema.parse(input);
  const city = normalizeCity(p.city);
  if (!city) throw new AppError("INVALID_CITY", `Twiggy delivers in ${Object.keys(CITIES).join(", ")}.`);
  const locs = CITIES[city].localities;
  const loc = locs.find((l) => l.name.toLowerCase() === (p.locality ?? "").toLowerCase()) ?? CITIES[city].center;
  return {
    diet: p.diet,
    allergens: normalizeAllergens(p.allergens),
    default_budget: p.default_budget,
    city,
    address_line: p.address_line?.trim() || loc.name,
    lat: loc.lat,
    lng: loc.lng,
  };
}

function rowToUser(row: any): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    is_eval: !!row.is_eval,
    profile: {
      diet: row.diet,
      allergens: parseJsonArray(row.allergens),
      default_budget: row.default_budget,
      city: row.city,
      address_line: row.address_line,
      lat: row.lat,
      lng: row.lng,
    },
  };
}

const USER_SELECT = `SELECT u.id, u.email, u.name, u.is_eval, p.* FROM users u JOIN profiles p ON p.user_id = u.id`;

export function getUser(userId: string): User {
  const row = getDb().prepare(`${USER_SELECT} WHERE u.id = ?`).get(userId);
  if (!row) throw new AppError("USER_NOT_FOUND", "User not found", 404);
  return rowToUser(row);
}

function insertUser(email: string, name: string, password: string, profile: Profile, isEval: boolean): User {
  const db = getDb();
  const id = newId("usr");
  const ts = nowIso();
  const hash = bcrypt.hashSync(password, isEval ? 4 : 10);
  db.transaction(() => {
    db.prepare("INSERT INTO users (id, email, name, password_hash, is_eval, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      id, email, name, hash, isEval ? 1 : 0, ts,
    );
    db.prepare(`INSERT INTO profiles (user_id, diet, allergens, default_budget, city, address_line, lat, lng, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, profile.diet, JSON.stringify(profile.allergens), profile.default_budget, profile.city, profile.address_line,
      profile.lat, profile.lng, ts,
    );
  })();
  return getUser(id);
}

export const signupSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(8).max(200),
  name: z.string().min(1).max(100),
  profile: profileInputSchema,
});

export function signup(input: z.input<typeof signupSchema>): { user: User; token: string } {
  const data = signupSchema.parse(input);
  const email = data.email.toLowerCase();
  if (getDb().prepare("SELECT 1 FROM users WHERE email = ?").get(email)) {
    throw new AppError("EMAIL_TAKEN", "An account with this email already exists", 409);
  }
  const user = insertUser(email, data.name, data.password, resolveProfile(data.profile), false);
  return { user, token: issueToken(user.id, "web") };
}

let dummyHash: string | null = null;

export function login(emailRaw: string, password: string): { user: User; token: string } {
  const email = String(emailRaw ?? "").toLowerCase();
  const row = getDb().prepare("SELECT id, password_hash FROM users WHERE email = ? AND is_eval = 0").get(email) as
    | { id: string; password_hash: string }
    | undefined;
  // Compare against a dummy hash when the user does not exist so timing does not leak which emails exist.
  dummyHash ??= bcrypt.hashSync("timing-equaliser", 10);
  const ok = bcrypt.compareSync(String(password ?? ""), row?.password_hash ?? dummyHash);
  if (!row || !ok) throw new AppError("INVALID_CREDENTIALS", "Wrong email or password", 401);
  return { user: getUser(row.id), token: issueToken(row.id, "web") };
}

export function updateProfile(userId: string, input: ProfileInput): User {
  const p = resolveProfile(input);
  getDb()
    .prepare(`UPDATE profiles SET diet=?, allergens=?, default_budget=?, city=?, address_line=?, lat=?, lng=?, updated_at=? WHERE user_id=?`)
    .run(p.diet, JSON.stringify(p.allergens), p.default_budget, p.city, p.address_line, p.lat, p.lng, nowIso(), userId);
  return getUser(userId);
}

/** Creates a throwaway user for the automated graders (POST /api/eval/token). */
export const evalProfileSchema = z.object({
  diet: z.enum(DIETS as [Diet, ...Diet[]]),
  allergens: z.array(z.string()).max(10).default([]),
  city: z.string(),
  budget: z.number().int().positive().max(100000).default(500),
});

export function createEvalUser(input: unknown): { user: User; token: string } {
  const p = evalProfileSchema.parse(input);
  const tag = crypto.randomBytes(6).toString("hex");
  const profile = resolveProfile({ diet: p.diet, allergens: p.allergens, city: p.city, default_budget: p.budget });
  const user = insertUser(`eval-${tag}@eval.twiggy.local`, `Eval user ${tag}`, crypto.randomBytes(24).toString("hex"), profile, true);
  return { user, token: issueToken(user.id, "eval") };
}

/* ---------------------------- tokens ---------------------------- */

export function issueToken(userId: string, kind: "web" | "eval"): string {
  const token = `twg_${crypto.randomBytes(32).toString("base64url")}`;
  const now = new Date();
  const expires = new Date(now.getTime() + config.sessionTtlDays * 86400_000);
  getDb()
    .prepare("INSERT INTO sessions (token_hash, user_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .run(sha256(token), userId, kind, now.toISOString(), expires.toISOString());
  return token;
}

export function userIdForToken(token: string | undefined | null): string | null {
  if (!token || !token.startsWith("twg_")) return null;
  const row = getDb().prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?").get(sha256(token)) as
    | { user_id: string; expires_at: string }
    | undefined;
  if (!row || row.expires_at < nowIso()) return null;
  return row.user_id;
}

export function revokeToken(token: string): void {
  getDb().prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
}

export function publicUser(u: User) {
  return { id: u.id, email: u.email, name: u.name, profile: u.profile };
}
