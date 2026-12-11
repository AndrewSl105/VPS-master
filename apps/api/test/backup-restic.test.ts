import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import type { RunResult } from "../src/lib/exec";
import {
  discoverTargets,
  listSnapshots,
  parseBackupSummary,
  repositoryUrl,
  RESTIC_IMAGE,
  restoreSnapshot,
  runBackup,
  type ResticContext,
} from "../src/modules/backups/restic";
import type { NodeTransport } from "../src/nodes/types";

const SECRET = "s3-secret-key-123456";
const PASSWORD = "restic-repo-password-xyz";
const PG_PASSWORD = "postgres-password-777";

/** A node that records commands and file writes, with scripted restic answers. */
function fakeNode(opts: { repoExists?: boolean; failTarget?: string } = {}) {
  const calls: { cmd: string; args: string[] }[] = [];
  const files = new Map<string, { data: string; mode?: number }>();
  const removed: string[] = [];
  const reads: string[] = [];
  let repo = opts.repoExists ?? false;
  const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", aborted: false, timedOut: false });
  const node = {
    serverId: "s1",
    kind: "ssh",
    dataDir: "/var/lib/panel-node",
    exec: async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      const a = args.join(" ");
      if (a.startsWith("volume ls")) return ok("panel-backup-oldrun-postgres-db\nsome_app_volume\n");
      if (a.includes(" cat config")) return repo ? ok() : { code: 1, stdout: "", stderr: "Fatal: unable to open config file: Stat: The specified key does not exist.\nIs there a repository at the following location?", aborted: false, timedOut: false };
      if (a.endsWith(" init")) {
        repo = true;
        return ok();
      }
      if (a.includes(" backup /backup/")) {
        if (opts.failTarget && a.includes(`target=${opts.failTarget}`)) return { code: 1, stdout: "", stderr: "Fatal: unable to read", aborted: false, timedOut: false };
        return ok(`{"message_type":"status"}\n{"message_type":"summary","snapshot_id":"abcdef0123456789","data_added":4096}\n`);
      }
      if (a.includes(" snapshots --json")) {
        return ok(JSON.stringify([{ id: "a1", short_id: "a1", time: "2026-12-01T02:00:00Z", hostname: "s1", tags: ["project=shop", "target=files"] }]));
      }
      return ok();
    },
    fs: {
      readFile: async (p: string) => {
        reads.push(p);
        throw new Error("the panel must not read project data");
      },
      writeFile: async (p: string, data: string | Buffer, mode?: number) => void files.set(p, { data: String(data), mode }),
      exists: async () => true,
      mkdirp: async () => {},
      rm: async (p: string) => void removed.push(p),
      extractTar: async () => {},
      removeFiles: async () => ({ removed: 0, skipped: [] }),
    },
  } as unknown as NodeTransport;
  return { node, calls, files, removed, reads };
}

const ctxOf = (node: NodeTransport, lines: string[] = []): ResticContext => ({
  node,
  serverId: "s1",
  slug: "shop",
  repo: { endpoint: "https://s3.eu-central-1.amazonaws.com/", region: "eu-central-1", bucket: "bk", prefix: "panel", pathStyle: false, accessKeyId: "AKIAEXAMPLE", secretAccessKey: SECRET, password: PASSWORD },
  scratchDir: "/var/lib/panel-node/projects/.panel-backup",
  runId: "run1",
  onLine: (l) => lines.push(l),
});

const pg = { db: { containerId: "c0ffee", image: "postgres:16", user: "app", password: PG_PASSWORD } };
const keep = { daily: 7, weekly: 4, monthly: 0 };

describe("restic orchestration (runs on the node)", () => {
  it("repository per server on S3", () => {
    expect(repositoryUrl({ endpoint: "https://s3.eu-central-1.amazonaws.com/", bucket: "bk", prefix: "panel" }, "s1")).toBe("s3:https://s3.eu-central-1.amazonaws.com/bk/panel/restic/s1");
    expect(repositoryUrl({ endpoint: "http://minio:9000", bucket: "bk", prefix: "" }, "local")).toBe("s3:http://minio:9000/bk/restic/local");
  });

  it("initialises the repository once, backs up every target, forgets with the policy and checks", async () => {
    const f = fakeNode();
    const results = await runBackup(ctxOf(f.node), { targets: ["files", "volume:shop_uploads", "postgres:db"], filesDir: "/var/lib/panel-node/projects/shop/repo", postgres: pg, keep });
    expect(results.map((r) => [r.target, r.snapshotId, r.error])).toEqual([
      ["files", "abcdef0123456789", undefined],
      ["volume:shop_uploads", "abcdef0123456789", undefined],
      ["postgres:db", "abcdef0123456789", undefined],
    ]);
    const restic = f.calls.filter((c) => c.args.includes(RESTIC_IMAGE)).map((c) => c.args.slice(c.args.indexOf(RESTIC_IMAGE) + 5).join(" "));
    expect(restic[0]).toBe("cat config");
    expect(restic[1]).toBe("init");
    expect(restic.filter((a) => a.startsWith("backup "))).toEqual([
      "backup /backup/files --json --quiet --host s1 --tag project=shop --tag target=files",
      "backup /backup/volume-shop_uploads --json --quiet --host s1 --tag project=shop --tag target=volume:shop_uploads",
      "backup /backup/postgres-db --json --quiet --host s1 --tag project=shop --tag target=postgres:db",
    ]);
    expect(restic.find((a) => a.startsWith("forget"))).toBe("forget --quiet --host s1 --tag project=shop --group-by tags --keep-daily 7 --keep-weekly 4 --prune");
    expect(restic.at(-1)).toBe("check");
    // Sources are mounted read-only on the node.
    const mounts = f.calls.flatMap((c) => c.args.filter((_, i) => c.args[i - 1] === "-v"));
    expect(mounts).toEqual(expect.arrayContaining(["/var/lib/panel-node/projects/shop/repo:/backup/files:ro", "shop_uploads:/backup/volume-shop_uploads:ro"]));
    // S3 addressing options follow the storage settings.
    expect(f.calls.find((c) => c.args.includes(RESTIC_IMAGE))!.args).toEqual(expect.arrayContaining(["s3.bucket-lookup=dns", "s3.region=eu-central-1"]));
  });

  it("Postgres is dumped with pg_dumpall next to the database, never copied as live files", async () => {
    const f = fakeNode({ repoExists: true });
    await runBackup(ctxOf(f.node), { targets: ["postgres:db"], filesDir: "/x", postgres: pg, keep });
    const dump = f.calls.find((c) => c.args.includes("--entrypoint"))!;
    expect(dump.args).toEqual(expect.arrayContaining(["--network", "container:c0ffee", "postgres:16", "sh", "-c"]));
    expect(dump.args.at(-1)).toBe('pg_dumpall -h 127.0.0.1 -U "$PGUSER" -f /dump/dumpall.sql');
    const vol = f.calls.find((c) => c.args[0] === "volume" && c.args[1] === "create")!.args.at(-1)!;
    expect(f.calls.some((c) => c.args.includes(`${vol}:/backup/postgres-db:ro`))).toBe(true);
    expect(f.calls.at(-1)!.args).not.toContain(`${vol}`); // the temp volume is removed before…
    expect(f.calls.some((c) => c.args.join(" ") === `volume rm -f ${vol}`)).toBe(true); // …here
  });

  it("keeps secrets out of command lines (env files, 0600, deleted) and never reads project data on the panel", async () => {
    const f = fakeNode();
    await runBackup(ctxOf(f.node), { targets: ["files", "postgres:db"], filesDir: "/x", postgres: pg, keep });
    const everything = JSON.stringify(f.calls);
    for (const s of [SECRET, PASSWORD, PG_PASSWORD]) expect(everything).not.toContain(s);
    const envFiles = [...f.files.entries()];
    expect(envFiles.every(([p, v]) => p.startsWith("/var/lib/panel-node/projects/.panel-backup/") && v.mode === 0o600)).toBe(true);
    expect(envFiles.find(([p]) => p.endsWith("-restic.env"))![1].data).toContain(`AWS_SECRET_ACCESS_KEY=${SECRET}`);
    expect(envFiles.find(([p]) => p.endsWith("-pg.env"))![1].data).toContain(`PGPASSWORD=${PG_PASSWORD}`);
    expect(f.removed.sort()).toEqual(envFiles.map(([p]) => p).sort());
    expect(f.reads).toEqual([]);
    expect(f.calls.every((c) => c.cmd === "docker")).toBe(true);
  });

  it("removes dump volumes left by an interrupted run (and nothing else)", async () => {
    const f = fakeNode({ repoExists: true });
    await runBackup(ctxOf(f.node), { targets: [], filesDir: "/x", postgres: {}, keep: { daily: 0, weekly: 0, monthly: 0 } });
    const removed = f.calls.filter((c) => c.args[0] === "volume" && c.args[1] === "rm").map((c) => c.args.at(-1));
    expect(removed).toEqual(["panel-backup-oldrun-postgres-db"]);
  });

  it("a failing target doesn't stop the others; no retention flags = no forget", async () => {
    const f = fakeNode({ repoExists: true, failTarget: "files" });
    const lines: string[] = [];
    const r = await runBackup(ctxOf(f.node, lines), { targets: ["files", "volume:v"], filesDir: "/x", postgres: {}, keep: { daily: 0, weekly: 0, monthly: 0 } });
    expect(r[0]!.error).toMatch(/Backing up files failed/);
    expect(r[1]!.snapshotId).toBeTruthy();
    expect(f.calls.some((c) => c.args.includes("forget"))).toBe(false);
  });

  it("restores: volumes replaced (--delete), files written over, Postgres through psql", async () => {
    const f = fakeNode({ repoExists: true });
    const ctx = ctxOf(f.node);
    await restoreSnapshot(ctx, "abcdef01", "volume:shop_uploads", { filesDir: "/x" });
    await restoreSnapshot(ctx, "abcdef01", "files", { filesDir: "/var/lib/panel-node/projects/shop/repo" });
    await restoreSnapshot(ctx, "abcdef01", "postgres:db", { filesDir: "/x", postgres: pg.db });
    const restores = f.calls.filter((c) => c.args.includes("restore")).map((c) => c.args.slice(c.args.indexOf("restore")).join(" "));
    expect(restores).toEqual([
      "restore abcdef01 --target / --include /backup/volume-shop_uploads --delete",
      "restore abcdef01 --target / --include /backup/files",
      "restore abcdef01 --target / --include /backup/postgres-db",
    ]);
    expect(f.calls.some((c) => c.args.at(-1) === 'psql -h 127.0.0.1 -U "$PGUSER" -d postgres -q -f /dump/dumpall.sql')).toBe(true);
    await expect(restoreSnapshot(ctx, "abcdef01", "postgres:db", { filesDir: "/x" })).rejects.toThrow(/must be running/);
  });

  it("lists snapshots of the project only (metadata)", async () => {
    const f = fakeNode({ repoExists: true });
    expect(await listSnapshots(ctxOf(f.node))).toEqual([{ id: "a1", shortId: "a1", time: "2026-12-01T02:00:00Z", host: "s1", target: "files" }]);
  });

  it("parses the summary and finds targets (Postgres volumes flagged)", () => {
    expect(parseBackupSummary('{"message_type":"summary","snapshot_id":"x1","data_added":5}')).toEqual({ snapshotId: "x1", bytesAdded: 5 });
    expect(parseBackupSummary("nope")).toBeNull();
    const containers = [
      { Id: "1", Image: "postgres:16-alpine", Labels: { "com.docker.compose.service": "db" }, Mounts: [{ Type: "volume", Name: "shop_pgdata" }] },
      { Id: "2", Image: "ghcr.io/acme/web:1", Labels: { "com.docker.compose.service": "web" }, Mounts: [{ Type: "volume", Name: "shop_uploads" }, { Type: "bind", Source: "/x" }] },
    ] as unknown as Docker.ContainerInfo[];
    expect(discoverTargets(containers).map((t) => [t.target, !!t.note])).toEqual([
      ["files", false],
      ["postgres:db", true],
      ["volume:shop_pgdata", true],
      ["volume:shop_uploads", false],
    ]);
  });
});
