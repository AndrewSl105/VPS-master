import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Server, utils, type Connection } from "ssh2";
import { generateDeployKey } from "../../src/modules/git/git";

export interface TestSshServer {
  port: number;
  home: string;
  /** Host key fingerprint the server presents. */
  fingerprint: string;
  /** Every command string the server was asked to exec. */
  commands: string[];
  /** Open client connections right now. */
  connections(): number;
  close(): Promise<void>;
}

const fp = (pub: string) => {
  const blob = Buffer.from(pub.trim().split(/\s+/)[1]!, "base64");
  return `SHA256:${crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
};

/**
 * In-process SSH server for tests: password auth (one password), public-key auth against
 * <home>/.ssh/authorized_keys, exec runs the command with the local `sh` (HOME = a temp dir, plus a
 * variable that must never reach the command), and direct-streamlocal forwarding to local sockets.
 */
export async function startTestSshServer(opts: {
  password: string;
  hostKey?: { privateKey: string; publicKey: string };
  /**
   * 'signal': every command ends with exit-signal KILL; 'silent': the channel closes without an exit
   * status; 'instant': exit status 0 and close are sent with the exec reply, in one write.
   */
  exec?: "run" | "signal" | "silent" | "instant";
}): Promise<TestSshServer> {
  const hostKey = opts.hostKey ?? (await generateDeployKey("test-host"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "panel-ssh-home-"));
  const commands: string[] = [];
  const conns = new Set<Connection>();

  const authorized = () => {
    try {
      return fs
        .readFileSync(path.join(home, ".ssh/authorized_keys"), "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => utils.parseKey(l))
        .filter((k): k is Exclude<ReturnType<typeof utils.parseKey>, Error | Error[]> & { getPublicSSH(): Buffer } => !(k instanceof Error) && !Array.isArray(k));
    } catch {
      return [];
    }
  };

  const server = new Server({ hostKeys: [hostKey.privateKey] }, (client) => {
    conns.add(client);
    client.on("close", () => conns.delete(client));
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      if (ctx.method === "password") return ctx.password === opts.password ? ctx.accept() : ctx.reject();
      if (ctx.method === "publickey") {
        const key = authorized().find((k) => k.getPublicSSH().equals(ctx.key.data));
        if (!key) return ctx.reject();
        if (!ctx.signature) return ctx.accept(); // key check before signing
        return key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true ? ctx.accept() : ctx.reject();
      }
      return ctx.reject(["password", "publickey"]);
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          commands.push(info.command);
          const ch = acceptExec();
          if (opts.exec === "instant") {
            ch.exit(0);
            ch.end();
            return;
          }
          if (opts.exec === "signal" || opts.exec === "silent") {
            ch.stderr.write("killed by policy\n");
            if (opts.exec === "signal") ch.exit("KILL", false, "");
            ch.end();
            return;
          }
          const child = spawn("/bin/sh", ["-c", info.command], {
            env: { HOME: home, PATH: process.env.PATH, PANEL_SECRET_LEAK: "must-not-be-seen" },
            stdio: ["pipe", "pipe", "pipe"],
          });
          ch.pipe(child.stdin);
          child.stdin.on("error", () => {});
          child.stdout.pipe(ch, { end: false });
          child.stderr.pipe(ch.stderr, { end: false });
          child.on("close", (code) => {
            ch.exit(code ?? 1);
            ch.end();
          });
          ch.on("close", () => child.kill("SIGHUP"));
        });
      });
      client.on("openssh.streamlocal", (accept, reject, info) => {
        const sock = net.connect(info.socketPath);
        sock.once("connect", () => {
          const ch = accept();
          ch.pipe(sock).pipe(ch);
        });
        sock.once("error", () => reject());
      });
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    home,
    fingerprint: fp(hostKey.publicKey),
    commands,
    connections: () => conns.size,
    close: () =>
      new Promise<void>((r) => {
        for (const c of conns) c.end();
        server.close(() => r());
      }),
  };
}

/** Is a local process still alive? */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
