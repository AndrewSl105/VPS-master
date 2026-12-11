import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shellQuote } from "../src/lib/shell";
import { SocketProxy } from "../src/nodes/socket-proxy";
import { buildRemoteCommand, HostKeyMismatchError, probeHostKey, SshTransport } from "../src/nodes/ssh";
import { generateDeployKey } from "../src/modules/git/git";
import { alive, startTestSshServer, type TestSshServer } from "./helpers/ssh-server";

const PASSWORD = "correct horse battery";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("shellQuote", () => {
  const roundTrip = async (arg: string) => {
    const { run } = await import("../src/lib/exec");
    return (await run("sh", ["-c", `printf %s ${shellQuote(arg)}`])).stdout;
  };

  it("keeps plain words readable and quotes everything else", () => {
    expect(shellQuote("docker")).toBe("docker");
    expect(shellQuote("/var/lib/panel-node/projects/app")).toBe("/var/lib/panel-node/projects/app");
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("a b")).toBe("'a b'");
    expect(shellQuote("FOO=bar")).toBe("'FOO=bar'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });

  it("passes hostile strings through the shell unchanged", async () => {
    for (const s of ["$(touch /tmp/pwned)", "`id`", "a;rm -rf /", "'\"'\"'", "line\nbreak", "$HOME", "*", "-rf", "\\", "it's"]) {
      expect(await roundTrip(s)).toBe(s);
    }
  });
});

describe("buildRemoteCommand", () => {
  it("runs under a clean env, optionally through sudo", () => {
    const c = buildRemoteCommand("docker", ["ps"], { sudo: true, env: { COMPOSE_ANSI: "never" } });
    expect(c.startsWith("sudo -n env -i HOME=/root 'PATH=")).toBe(true);
    expect(c).toContain("'COMPOSE_ANSI=never'");
    expect(buildRemoteCommand("true", [], { sudo: false })).toMatch(/^env -i "HOME=\$HOME" /);
  });

  it("rejects invalid variable names (no injection through env keys)", () => {
    expect(() => buildRemoteCommand("true", [], { sudo: false, env: { "A; rm -rf /": "x" } })).toThrow(/Invalid environment/);
  });
});

describe("SshTransport", () => {
  let srv: TestSshServer;
  let root: string;
  let t: SshTransport;
  const statuses: string[] = [];

  beforeAll(async () => {
    srv = await startTestSshServer({ password: PASSWORD });
    root = fs.mkdtempSync(path.join(os.tmpdir(), "panel-node-root-"));
    t = new SshTransport({
      serverId: "s1",
      target: { host: "127.0.0.1", port: srv.port, username: "root", auth: { password: PASSWORD }, hostKeyFingerprint: srv.fingerprint },
      useSudo: false,
      dataDir: root,
      onStatus: (s) => statuses.push(s),
    });
  });
  afterAll(async () => {
    await t.close();
    await srv.close();
  });

  it("probes the host key without logging in", async () => {
    const before = srv.commands.length;
    const k = await probeHostKey("127.0.0.1", srv.port);
    expect(k.fingerprint).toBe(srv.fingerprint);
    expect(k.type).toBe("ssh-ed25519");
    expect(srv.commands.length).toBe(before);
  });

  it("runs commands with argument arrays, a clean env and a working directory", async () => {
    const r = await t.exec("sh", ["-c", 'printf "%s|%s|%s" "$1" "$PWD" "${PANEL_SECRET_LEAK:-none}"', "sh", "a b'$(id)"], { cwd: root });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`a b'$(id)|${root}|none`);
    expect(r.stderr).not.toContain("__PANEL_PGID");
    expect(statuses).toContain("online");
  });

  it("returns exit codes and streams lines", async () => {
    const lines: string[] = [];
    const r = await t.exec("sh", ["-c", "echo one; echo two >&2; exit 3"], { onLine: (l) => lines.push(l) });
    expect(r.code).toBe(3);
    expect(lines).toEqual(expect.arrayContaining(["one", "two"]));
  });

  it("feeds stdin", async () => {
    expect((await t.exec("cat", [], { input: "hello" })).stdout).toBe("hello");
  });

  it("cancelling kills the whole process tree on the server", async () => {
    const pidFile = path.join(root, "pids");
    const ac = new AbortController();
    const p = t.exec("sh", ["-c", `sleep 30 & echo $! > ${pidFile}; echo $$ >> ${pidFile}; wait`], { signal: ac.signal });
    for (let i = 0; i < 50 && !fs.existsSync(pidFile); i++) await sleep(100);
    await sleep(200);
    const pids = fs.readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
    expect(pids.every(alive)).toBe(true);
    ac.abort();
    const r = await p;
    expect(r.aborted).toBe(true);
    for (let i = 0; i < 30 && pids.some(alive); i++) await sleep(100);
    expect(pids.some(alive)).toBe(false);
  }, 20_000);

  it("keeps files inside the node root and writes atomically", async () => {
    const f = path.join(root, "projects/app/.env");
    await t.fs.mkdirp(path.dirname(f));
    await t.fs.writeFile(f, "A=1\n", 0o600);
    expect((await t.fs.readFile(f)).toString()).toBe("A=1\n");
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(await t.fs.exists(f)).toBe(true);
    await expect(t.fs.readFile("/etc/passwd")).rejects.toThrow(/allowed roots/);
    await expect(t.fs.writeFile(`${root}/../evil`, "x")).rejects.toThrow(/allowed roots/);
    await t.fs.rm(path.join(root, "projects"), { recursive: true });
    expect(await t.fs.exists(f)).toBe(false);
  });

  it("proxies a node unix socket to a local one (Docker / Caddy admin path)", async () => {
    const remoteSock = path.join("/tmp", `pnl-echo-${process.pid}.sock`);
    fs.rmSync(remoteSock, { force: true });
    const echo = net.createServer((s) => s.pipe(s)).listen(remoteSock);
    const localSock = path.join(process.env.PANEL_RUN_DIR!, "echo.sock");
    const proxy = new SocketProxy(localSock, async () => {
      const { client } = await (t as unknown as { primary(): Promise<{ client: import("ssh2").Client }> }).primary();
      return new Promise((resolve, reject) => client.openssh_forwardOutStreamLocal(remoteSock, (err, s) => (err ? reject(err) : resolve(s))));
    });
    const got = await new Promise<string>((resolve, reject) => {
      const c = net.connect(localSock, () => c.write("ping"));
      c.on("data", (d) => {
        resolve(d.toString());
        c.end();
      });
      c.on("error", reject);
    });
    expect(got).toBe("ping");
    proxy.close();
    echo.close();
  });

  it("refuses to connect when the host key changed", async () => {
    const other = await generateDeployKey("other-host");
    const imposter = await startTestSshServer({ password: PASSWORD, hostKey: other });
    const st: string[] = [];
    const t2 = new SshTransport({
      serverId: "s2",
      target: { host: "127.0.0.1", port: imposter.port, username: "root", auth: { password: PASSWORD }, hostKeyFingerprint: srv.fingerprint },
      useSudo: false,
      dataDir: root,
      onStatus: (s) => st.push(s),
    });
    await expect(t2.exec("true", [])).rejects.toBeInstanceOf(HostKeyMismatchError);
    expect(st).toContain("host_key_mismatch");
    expect(imposter.commands).toEqual([]); // nothing was run, no credentials accepted
    await t2.close();
    await imposter.close();
  });
});

describe("commands that end without an exit code", () => {
  for (const mode of ["signal", "silent"] as const) {
    it(`${mode}: the result says why, and a failed connect check closes the connection`, async () => {
      const { openCheckedTransport, commandFailure } = await import("../src/modules/servers/onboarding");
      const srv = await startTestSshServer({ password: PASSWORD, exec: mode });
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "panel-node-root-"));
      const opts = {
        serverId: `s-${mode}`,
        target: { host: "127.0.0.1", port: srv.port, username: "root", auth: { password: PASSWORD }, hostKeyFingerprint: srv.fingerprint },
        useSudo: false,
        dataDir: root,
      };
      try {
        const t = new SshTransport(opts);
        const r = await t.execUser("true", []);
        await t.close();
        expect(r.code).toBe(-1);
        if (mode === "signal") {
          expect(r.signal).toBe("SIGKILL");
          expect(commandFailure(r)).toMatch(/killed by signal SIGKILL\. Output: killed by policy/);
        } else {
          expect(r.noExitStatus).toBe(true);
          expect(commandFailure(r)).toMatch(/without reporting an exit status.*ForceCommand.*Output: killed by policy/);
        }

        await expect(openCheckedTransport(opts)).rejects.toThrow(/cannot run commands: the (command was killed|server closed)/);
        await new Promise((res) => setTimeout(res, 100));
        expect(srv.connections()).toBe(0);
      } finally {
        await srv.close();
      }
    });
  }
});

it("keeps the exit status of a command that finishes before the exec reply is processed", async () => {
  const srv = await startTestSshServer({ password: PASSWORD, exec: "instant" });
  const t = new SshTransport({
    serverId: "s-instant",
    target: { host: "127.0.0.1", port: srv.port, username: "root", auth: { password: PASSWORD }, hostKeyFingerprint: srv.fingerprint },
    useSudo: false,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "panel-node-root-")),
  });
  try {
    for (let i = 0; i < 20; i++) expect((await t.execUser("true", [])).code).toBe(0);
  } finally {
    await t.close();
    await srv.close();
  }
});
