import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(here, "..");

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  port: int("PORT", 3000),
  databasePath: process.env.DATABASE_PATH || path.join(ROOT_DIR, "twiggy.db"),
  dataDir: path.join(ROOT_DIR, "data"),
  publicUrl: process.env.PUBLIC_URL || "",
  simMinuteMs: int("SIM_MINUTE_MS", 10_000),
  confirmationTtlSeconds: int("CONFIRMATION_TTL_SECONDS", 600),
  enforceOpenHours: process.env.ENFORCE_OPEN_HOURS === "true",
  sessionTtlDays: int("SESSION_TTL_DAYS", 30),
  highValueThreshold: 2000,
  maxQuantityPerItem: 20,
};
