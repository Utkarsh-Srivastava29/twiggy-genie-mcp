import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { seedCatalog, seedDemoUsers } from "./seed.js";

export type DB = Database.Database;

const schemaPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.sql");

let instance: DB | null = null;

export function openDatabase(file = config.databasePath): DB {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(readSchema());
  seedCatalog(db);
  seedDemoUsers(db);
  return db;
}

function readSchema(): string {
  if (fs.existsSync(schemaPath)) return fs.readFileSync(schemaPath, "utf8");
  // Compiled build: schema.sql lives next to the TypeScript source.
  const fallback = path.resolve(path.dirname(schemaPath), "../../src/db/schema.sql");
  return fs.readFileSync(fallback, "utf8");
}

export function getDb(): DB {
  if (!instance) instance = openDatabase();
  return instance;
}

/** Tests and evals use this to run against a private in-memory database. */
export function setDb(db: DB): void {
  instance = db;
}
