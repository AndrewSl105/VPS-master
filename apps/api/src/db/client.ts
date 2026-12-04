import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { config } from "../config";
import * as schema from "./schema";

fs.mkdirSync(config.DATA_DIR, { recursive: true, mode: 0o700 });

export const sqlite = new Database(path.join(config.DATA_DIR, "panel.db"));
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("foreign_keys = ON");
sqlite.pragma("busy_timeout = 5000");
sqlite.pragma("synchronous = NORMAL");

export const db = drizzle(sqlite, { schema });
export type Db = typeof db;

export function runMigrations() {
  const migrationsFolder = config.MIGRATIONS_DIR ?? path.resolve(process.cwd(), "drizzle");
  migrate(db, { migrationsFolder });
}
