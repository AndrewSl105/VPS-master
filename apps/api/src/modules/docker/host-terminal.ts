import type { FastifyInstance } from "fastify";
import { audit } from "../../lib/audit";
import { dockerOf } from "../../lib/docker";
import { LOCAL_SERVER_ID, nodes } from "../../nodes/registry";
import type { PtySession } from "../../nodes/types";
import { hasSudo } from "../auth/sudo";
import { getSetting } from "../settings/service";

const MAX_SESSIONS = 5;
const IDLE_MS = 60 * 60_000;
let active = 0;

type Msg = { type: string; data?: string; cols?: number; rows?: number };

/**
 * Remove host-shell helpers left by a previous panel process (a restart drops the WebSocket but not the
 * container, which would keep an unattached root shell running). Called at startup.
 */
export async function removeOrphanHostShells(log?: { info: (o: object, m: string) => void }, serverId = LOCAL_SERVER_ID) {
  const docker = dockerOf(serverId);
  const list = await docker.listContainers({ all: true, filters: { label: ["panel.role=host-shell"] } }).catch(() => []);
  for (const c of list) {
    await docker.getContainer(c.Id).remove({ force: true }).catch(() => undefined);
  }
  if (list.length) log?.info({ removed: list.length }, "removed orphaned server-shell containers");
  return list.length;
}

/**
 * Root shell on a server's host, opened by its transport (local: a short-lived privileged nsenter
 * helper container, removed when the session ends). `?server=` picks the server (default local).
 * Requires: Settings → Security → Server shell enabled, and sudo mode (fresh password + 2FA).
 */
export async function hostTerminalRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { server?: string; cols?: string; rows?: string } }>("/ws/host/terminal", { websocket: true }, async (socket, req) => {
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

    const serverId = req.query.server || LOCAL_SERVER_ID;
    active++;
    const started = Date.now();
    let pty: PtySession | null = null;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      active--;
      const p = pty;
      pty = null;
      if (p) {
        void p.close().catch(() => undefined);
        audit(req, { action: "host.terminal_closed", targetType: "server", targetId: serverId, meta: { seconds: Math.round((Date.now() - started) / 1000) } });
      }
    };

    try {
      const cols = Number(req.query.cols) || 120;
      const rows = Number(req.query.rows) || 32;
      pty = await nodes.get(serverId).openPty({ cols, rows });
      const { stream } = pty;
      audit(req, { action: "host.terminal_opened", targetType: "server", targetId: serverId });

      let idle = setTimeout(() => socket.close(1000, "idle timeout"), IDLE_MS);
      stream.on("data", (d: Buffer) => socket.readyState === socket.OPEN && socket.send(d));
      stream.on("end", () => socket.close(1000, "exited"));
      const session = pty;
      handle = (m) => {
        if (m.type === "input" && typeof m.data === "string") {
          stream.write(m.data);
          clearTimeout(idle);
          idle = setTimeout(() => socket.close(1000, "idle timeout"), IDLE_MS);
        } else if (m.type === "resize" && m.cols && m.rows) {
          void session.resize(m.cols, m.rows).catch(() => undefined);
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
