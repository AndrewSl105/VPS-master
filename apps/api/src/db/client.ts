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
  migrateDatabase(sqlite, migrationsFolder);
}

/**
 * Apply pending migrations to a database.
 * Drizzle runs all pending migrations in one transaction, where `PRAGMA foreign_keys` is a no-op.
 * With enforcement on, a table rebuild (DROP + copy) would cascade-delete child rows, and
 * ADD COLUMN … REFERENCES with a non-NULL default is rejected. Turn it off around the run and
 * verify integrity afterwards instead.
 */
export function migrateDatabase(conn: Database.Database, migrationsFolder: string) {
  type Violation = { table: string; rowid: number | null; parent: string; fkid: number };
  const key = (v: Violation) => `${v.table}:${v.rowid}:${v.parent}:${v.fkid}`;
  // Orphans that predate this run are reported, not fatal: they must not stop an upgraded panel from starting.
  const before = new Set((conn.pragma("foreign_key_check") as Violation[]).map(key));
  if (before.size) console.warn(`Database has ${before.size} pre-existing foreign key violation(s); leaving them as they are.`);
  conn.pragma("foreign_keys = OFF");
  try {
    migrate(drizzle(conn, { schema }), { migrationsFolder });
    const added = (conn.pragma("foreign_key_check") as Violation[]).filter((v) => !before.has(key(v)));
    if (added.length) {
      throw new Error(`Migration left ${added.length} foreign key violation(s): ${JSON.stringify(added.slice(0, 5))}`);
    }
  } finally {
    conn.pragma("foreign_keys = ON");
  }
}
