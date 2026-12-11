import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/db/client";

const MIGRATIONS = path.resolve(__dirname, "../drizzle");

/** A migrations folder holding only the first `count` migrations (a DB "as of" that version). */
function migrationsUpTo(count: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "panel-mig-"));
  fs.mkdirSync(path.join(dir, "meta"));
  const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.slice(0, count);
  fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify(journal));
  for (const e of journal.entries) fs.copyFileSync(path.join(MIGRATIONS, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
  return dir;
}

describe("migration 0005_servers on an existing 0.10 database", () => {
  const conn = new Database(":memory:");
  conn.pragma("foreign_keys = ON");
  migrateDatabase(conn, migrationsUpTo(5)); // 0000…0004

  // Data a running 0.10 panel has.
  conn.exec(`
    INSERT INTO projects (id, name, slug, repo_url, auth_type) VALUES ('p1', 'App', 'app', 'https://github.com/x/app.git', 'public');
    INSERT INTO deployments (id, project_id, trigger, mode, status) VALUES ('d1', 'p1', 'manual', 'latest', 'live');
    INSERT INTO domains (id, project_id, service_name, container_port, hostname) VALUES ('dm1', 'p1', 'web', 80, 'app.example.com');
    INSERT INTO env_vars (id, project_id, key, value_enc) VALUES ('e1', 'p1', 'FOO', 'v1:x:y:z');
    INSERT INTO cleanup_policies (id, project_id, keep_snapshots) VALUES ('cp1', 'p1', 3);
    INSERT INTO cleanup_runs (id, trigger, dry_run) VALUES ('cr1', 'manual', 0);
    INSERT INTO host_metrics (ts, resolution, cpu_pct, mem_used, mem_total) VALUES (1000, 'raw', 12.5, 1, 2), (60000, '1m', 10, 1, 2);
    INSERT INTO container_metrics (ts, resolution, container_id, compose_project, cpu_pct, mem_usage) VALUES (1000, 'raw', 'c1', 'app', 1, 2);
    INSERT INTO alerts (id, kind, value) VALUES ('a1', 'disk', 90);
    INSERT INTO alerts (id, kind, subject, value) VALUES ('a2', 'domain_down', 'app.example.com', 3);
  `);

  migrateDatabase(conn, MIGRATIONS); // → 0005
  const one = (sql: string) => conn.prepare(sql).get() as Record<string, unknown>;
  const count = (sql: string) => (conn.prepare(sql).get() as { n: number }).n;

  it("creates the local server", () => {
    expect(one("SELECT id, name, transport, status FROM servers")).toEqual({ id: "local", name: "local", transport: "local", status: "online" });
  });

  it("keeps every project with its children and puts it on local", () => {
    expect(one("SELECT server_id FROM projects WHERE id = 'p1'")).toEqual({ server_id: "local" });
    expect(count("SELECT count(*) n FROM deployments")).toBe(1);
    expect(count("SELECT count(*) n FROM domains")).toBe(1);
    expect(count("SELECT count(*) n FROM env_vars")).toBe(1);
    expect(count("SELECT count(*) n FROM cleanup_policies")).toBe(1);
    expect(one("SELECT server_id FROM cleanup_runs")).toEqual({ server_id: "local" });
  });

  it("copies metrics history to the local server", () => {
    expect(count("SELECT count(*) n FROM host_metrics WHERE server_id = 'local'")).toBe(2);
    expect(count("SELECT count(*) n FROM container_metrics WHERE server_id = 'local'")).toBe(1);
  });

  it("assigns host alerts to local and leaves domain alerts unbound", () => {
    expect(one("SELECT server_id FROM alerts WHERE id = 'a1'")).toEqual({ server_id: "local" });
    expect(one("SELECT server_id FROM alerts WHERE id = 'a2'")).toEqual({ server_id: null });
  });

  it("leaves foreign keys enforced and a server with projects undeletable", () => {
    expect(conn.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(() => conn.exec("DELETE FROM servers WHERE id = 'local'")).toThrow(/FOREIGN KEY/);
    // New projects land on local by default.
    conn.exec("INSERT INTO projects (id, name, slug, repo_url, auth_type) VALUES ('p2', 'B', 'b', 'u', 'public')");
    expect(one("SELECT server_id FROM projects WHERE id = 'p2'")).toEqual({ server_id: "local" });
  });
});

describe("migrations with pre-existing orphan rows", () => {
  it("warn about old foreign key violations instead of refusing to start", () => {
    const conn = new Database(":memory:");
    migrateDatabase(conn, migrationsUpTo(5));
    conn.pragma("foreign_keys = OFF");
    conn.exec("INSERT INTO deployments (id, project_id, trigger, mode) VALUES ('orphan', 'gone', 'manual', 'latest')");
    conn.pragma("foreign_keys = ON");
    expect(() => migrateDatabase(conn, MIGRATIONS)).not.toThrow();
    expect(conn.prepare("SELECT count(*) n FROM servers").get()).toEqual({ n: 1 });
  });
});
