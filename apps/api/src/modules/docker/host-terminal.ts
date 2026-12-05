import os from "node:os";
import type { FastifyInstance } from "fastify";
import { audit } from "../../lib/audit";
import { docker } from "../../lib/docker";
import { hasSudo } from "../auth/sudo";
import { getSetting } from "../settings/service";

const MAX_SESSIONS = 5;
const IDLE_MS = 60 * 60_000;
let active = 0;

/** The panel's own image (contains nsenter + bash); avoids pulling anything. */
let selfImage: string | null = null;
async function panelImage(): Promise<string> {
  if (selfImage) return selfImage;
  const info = await docker.getContainer(os.hostname()).inspect();
  selfImage = info.Config.Image;
  return selfImage;
}

type Msg = { type: string; data?: string; cols?: number; rows?: number };

/**
 * Remove host-shell helpers left by a previous panel process (a restart drops the WebSocket but not the
 * container, which would keep an unattached root shell running). Called at startup.
 */
export async function removeOrphanHostShells(log?: { info: (o: object, m: string) => void }) {
  const list = await docker.listContainers({ all: true, filters: { label: ["panel.role=host-shell"] } }).catch(() => []);
  for (const c of list) {
    await docker.getContainer(c.Id).remove({ force: true }).catch(() => undefined);
  }
  if (list.length) log?.info({ removed: list.length }, "removed orphaned server-shell containers");
  return list.length;
}

/**
 * Root shell on the host: a short-lived privileged helper container (host PID namespace) runs
 * `nsenter -t 1` into the host's mount/UTS/IPC/net/PID namespaces. Removed when the session ends.
 * Requires: Settings → Security → Server shell enabled, and sudo mode (fresh password + 2FA).
 */
export async function hostTerminalRoutes(app: FastifyInstance) {
  app.get("/ws/host/terminal", { websocket: true }, async (socket, req) => {
    const pending: Msg[] = [];
    let handle: ((m: Msg) => void) | null = null;
    let closed = false;
    socket.on("message", (raw: Buffer) => {
      try {
        const m = JSON.parse(raw.toString("utf8")) as Msg;
        if (handle) handle(m);
        else if (pending.length < 1000) pending.push(m);
      } catch {
        /* ignore */
      }
    });
    socket.on("close", () => (closed = true));

    if (!getSetting<boolean>("host_terminal_enabled", false)) return socket.close(4403, "server shell disabled");
    if (!req.auth || !hasSudo(req.auth.session.id)) return socket.close(4401, "confirm password");
    if (active >= MAX_SESSIONS) return socket.close(4429, "too many sessions");

    active++;
    const started = Date.now();
    let container: Awaited<ReturnType<typeof docker.createContainer>> | null = null;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      active--;
      const c = container;
      container = null;
      if (c) {
        void c.kill().catch(() => undefined);
        audit(req, { action: "host.terminal_closed", meta: { seconds: Math.round((Date.now() - started) / 1000) } });
      }
    };

    try {
      container = await docker.createContainer({
        Image: await panelImage(),
        Entrypoint: [],
        Cmd: [
          "nsenter", "-t", "1", "-m", "-u", "-i", "-n", "-p", "--",
          "/bin/sh", "-c", "cd /root 2>/dev/null || cd /; if [ -x /bin/bash ]; then exec /bin/bash -l; else exec /bin/sh -l; fi",
        ],
        Tty: true,
        OpenStdin: true,
        StdinOnce: false,
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Env: ["TERM=xterm-256color", "HOME=/root", "LANG=C.UTF-8"],
        Labels: { "panel.managed": "system", "panel.role": "host-shell" },
        Healthcheck: { Test: ["NONE"] }, // the panel image's health check doesn't apply to a shell
        HostConfig: { Privileged: true, PidMode: "host", NetworkMode: "none", AutoRemove: true },
      });
      const stream = await container.attach({ stream: true, stdin: true, stdout: true, stderr: true, hijack: true });
      await container.start();
      audit(req, { action: "host.terminal_opened" });

      let idle = setTimeout(() => socket.close(1000, "idle timeout"), IDLE_MS);
      stream.on("data", (d: Buffer) => socket.readyState === socket.OPEN && socket.send(d));
      stream.on("end", () => socket.close(1000, "exited"));
      const c = container;
      handle = (m) => {
        if (m.type === "input" && typeof m.data === "string") {
          stream.write(m.data);
          clearTimeout(idle);
          idle = setTimeout(() => socket.close(1000, "idle timeout"), IDLE_MS);
        } else if (m.type === "resize" && m.cols && m.rows) {
          void c.resize({ w: Math.min(500, m.cols), h: Math.min(200, m.rows) }).catch(() => undefined);
        }
      };
      for (const m of pending.splice(0)) handle(m);
      socket.on("close", () => {
        clearTimeout(idle);
        stream.end();
        finish();
      });
      if (closed) finish();
    } catch (err) {
      req.log.error({ err }, "host terminal failed");
      finish();
      socket.close(4500, "could not start shell");
    }
  });
}
