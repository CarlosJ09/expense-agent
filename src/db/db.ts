import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CATEGORIES } from "../domain.ts";

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

/**
 * Opens (creating if needed) the ledger database and makes sure the schema and
 * seed categories exist. Pass ":memory:" for a throwaway database in tests.
 *
 * We use Node's built-in SQLite instead of better-sqlite3: same synchronous API
 * style, but no native module to compile on install or deploy.
 */
export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // Foreign keys are off by default in SQLite, per connection.
  db.exec("PRAGMA foreign_keys = ON;");
  // WAL lets the Telegram bot read while a scheduled sync writes.
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
  // If the bot and a cron sync write at the same moment, wait instead of failing.
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);

  const seed = db.prepare("INSERT OR IGNORE INTO categories (name) VALUES (?)");
  for (const name of CATEGORIES) seed.run(name);
  return db;
}
