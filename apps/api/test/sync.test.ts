import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runOk } from "../src/lib/exec";
import { syncTree } from "../src/modules/deploy/sync";
import { SshTransport } from "../src/nodes/ssh";
import { startTestSshServer, type TestSshServer } from "./helpers/ssh-server";

const PASSWORD = "sync-test-password";
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

describe("syncTree: commit files to a node without touching untracked data", () => {
  let srv: TestSshServer;
  let t: SshTransport;
  let root: string;
  let src: string;
  let repoDir: string;
  const git = (...args: string[]) =>
    runOk("git", ["-C", src, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cleanEnv: true });
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), text);
  };
  const head = async () => (await git("rev-parse", "HEAD")).stdout.trim();
  const sync = async () => syncTree({ node: t, gitDir: src, sha: await head(), repoDir });
  const onNode = (rel: string) => path.join(repoDir, rel);

  beforeAll(async () => {
    srv = await startTestSshServer({ password: PASSWORD });
    root = tmp("panel-node-");
    repoDir = path.join(root, "projects/app/repo");
    t = new SshTransport({
      serverId: "sync",
      target: { host: "127.0.0.1", port: srv.port, username: "root", auth: { password: PASSWORD }, hostKeyFingerprint: srv.fingerprint },
      useSudo: false,
      dataDir: root,
    });
    src = tmp("panel-src-");
    await runOk("git", ["init", "-q", src]);
  });
  afterAll(async () => {
    await t.close();
    await srv.close();
  });

  it("extracts the first commit and writes a manifest", async () => {
    write("docker-compose.yml", "services: {}\n");
    write("lib/x.js", "x1");
    write("old.txt", "old");
    await git("add", "-A");
    await git("commit", "-qm", "one");
    const r = await sync();
    expect(r).toEqual({ files: 3, removed: 0 });
    expect(fs.readFileSync(onNode("lib/x.js"), "utf8")).toBe("x1");
    expect(JSON.parse(fs.readFileSync(onNode(".panel-manifest"), "utf8")).files).toEqual(["docker-compose.yml", "lib/x.js", "old.txt"]);
  });

  it("updates tracked files, removes dropped ones and keeps data the app wrote", async () => {
    fs.mkdirSync(onNode("data"), { recursive: true });
    fs.writeFileSync(onNode("data/db.sqlite"), "precious");
    fs.writeFileSync(onNode("uploads.txt"), "user upload");
    write("lib/x.js", "x2");
    write("new.txt", "new");
    fs.rmSync(path.join(src, "old.txt"));
    await git("add", "-A");
    await git("commit", "-qm", "two");
    const r = await sync();
    expect(r.removed).toBe(1);
    expect(fs.existsSync(onNode("old.txt"))).toBe(false);
    expect(fs.readFileSync(onNode("lib/x.js"), "utf8")).toBe("x2");
    expect(fs.readFileSync(onNode("new.txt"), "utf8")).toBe("new");
    expect(fs.readFileSync(onNode("data/db.sqlite"), "utf8")).toBe("precious");
    expect(fs.readFileSync(onNode("uploads.txt"), "utf8")).toBe("user upload");
  });

  it("survives three deploys in a row and a rollback to an older commit", async () => {
    const shas: string[] = [];
    for (const n of [3, 4, 5]) {
      write("version.txt", String(n));
      await git("add", "-A");
      await git("commit", "-qm", `v${n}`);
      shas.push(await head());
      await sync();
      expect(fs.readFileSync(onNode("data/db.sqlite"), "utf8")).toBe("precious");
    }
    await syncTree({ node: t, gitDir: src, sha: shas[0]!, repoDir });
    expect(fs.readFileSync(onNode("version.txt"), "utf8")).toBe("3");
    expect(fs.readFileSync(onNode("data/db.sqlite"), "utf8")).toBe("precious");
  });

  it("never deletes through a symlink that replaced a directory", async () => {
    const outside = tmp("panel-outside-");
    fs.writeFileSync(path.join(outside, "x.js"), "must survive");
    fs.rmSync(onNode("lib"), { recursive: true });
    fs.symlinkSync(outside, onNode("lib")); // e.g. created by a container
    fs.rmSync(path.join(src, "lib"), { recursive: true });
    await git("add", "-A");
    await git("commit", "-qm", "drop lib");
    await sync();
    expect(fs.readFileSync(path.join(outside, "x.js"), "utf8")).toBe("must survive");
  });

  it("refuses git submodules and LFS with an explanation", async () => {
    write(".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    await git("add", "-A");
    await git("commit", "-qm", "lfs");
    await expect(sync()).rejects.toThrow(/Git LFS/);
  });
});
