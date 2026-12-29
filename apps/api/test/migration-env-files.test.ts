import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { migrateDatabase } from "../src/db/client";

const MIGRATIONS = path.resolve(__dirname, "../drizzle");

it("migration 0009_env_files keeps variables, versions and the deployments that point to them", () => {
  const old = fs.mkdtempSync(path.join(os.tmpdir(), "panel-mig-"));
  fs.cpSync(MIGRATIONS, old, { recursive: true });
  const file = path.join(old, "meta/_journal.json");
  const journal = JSON.parse(fs.readFileSync(file, "utf8")) as { entries: unknown[] };
  fs.writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, 9) }));

  const conn = new Database(":memory:");
  conn.pragma("foreign_keys = ON");
  migrateDatabase(conn, old);
  conn.exec(`
    INSERT INTO projects (id, name, slug, repo_url, auth_type) VALUES ('p1', 'App', 'app', 'https://github.com/x/app.git', 'public');
    INSERT INTO env_groups (id, name) VALUES ('g1', 'smtp');
    INSERT INTO env_vars (id, project_id, key, value_enc) VALUES ('e1', 'p1', 'FOO', 'enc');
    INSERT INTO env_vars (id, env_group_id, key, value_enc) VALUES ('e2', 'g1', 'FOO', 'enc');
    INSERT INTO env_versions (id, project_id, version, snapshot_enc) VALUES ('v1', 'p1', 1, 'enc');
    INSERT INTO deployments (id, project_id, trigger, mode, status, env_version_id) VALUES ('d1', 'p1', 'manual', 'latest', 'live', 'v1');
  `);
  migrateDatabase(conn, MIGRATIONS);

  expect(conn.prepare("SELECT id, file FROM env_vars ORDER BY id").all()).toEqual([{ id: "e1", file: "" }, { id: "e2", file: "" }]);
  expect(conn.prepare("SELECT env_version_id v FROM deployments").get()).toEqual({ v: "v1" });
  const add = (id: string, f: string) => conn.prepare("INSERT INTO env_vars (id, project_id, file, key, value_enc) VALUES (?, 'p1', ?, 'FOO', 'enc')").run(id, f);
  expect(() => add("e3", "")).toThrow(/UNIQUE/);
  add("e4", "app/.env");
  expect(() => add("e5", "app/.env")).toThrow(/UNIQUE/);
});
