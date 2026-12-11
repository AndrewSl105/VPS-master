import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";
import {
  AUTH_TIMEOUT_MS,
  MISSED_PINGS_OFFLINE,
  PING_INTERVAL_MS,
  PROTOCOL_VERSION,
  type Auth,
  type DockerEvent,
  type DockerStatus,
  type RawHostStats,
  type RpcError,
} from "@panel/shared";
import { db } from "../../db/client";
import { servers } from "../../db/schema";
import { AgentMux, type AgentChannel } from "./mux";

/** ed25519 raw public key (32 bytes, base64) → KeyObject. */
export function agentPublicKey(b64: string): crypto.KeyObject {
  const raw = Buffer.from(b64, "base64");
  if (raw.length !== 32) throw new Error("Agent public key must be 32 bytes");
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  return crypto.createPublicKey({ key: Buffer.concat([spkiPrefix, raw]), format: "der", type: "spki" });
}

export function verifyAgentSignature(publicKeyB64: string, nonce: Buffer, signatureB64: string): boolean {
  try {
    return crypto.verify(null, nonce, agentPublicKey(publicKeyB64), Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

export class AgentRpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** One authenticated agent connection. */
export class AgentSession extends EventEmitter {
  readonly mux: AgentMux;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private nextRpc = 1;
  private pingTimer: NodeJS.Timeout;
  private missed = 0;
  closed = false;
  lastSample: RawHostStats | null = null;
  docker: DockerStatus | null = null;

  constructor(
    readonly serverId: string,
    private readonly ws: WebSocket,
    readonly facts: Auth,
  ) {
    super();
    this.mux = new AgentMux(
      (frame) =>
        new Promise<void>((resolve, reject) => {
          if (this.closed) return reject(new Error("Lost connection to the server"));
          this.ws.send(frame, { binary: true }, (err) => (err ? reject(err) : resolve()));
        }),
    );
    this.pingTimer = setInterval(() => {
      if (++this.missed > MISSED_PINGS_OFFLINE) {
        this.ws.terminate();
        return;
      }
      this.sendJson({ type: "ping", t: Date.now() });
    }, PING_INTERVAL_MS);
    this.pingTimer.unref();
  }

  private sendJson(v: unknown) {
    if (!this.closed) this.ws.send(JSON.stringify(v));
  }

  /** Incoming text message after authentication. */
  onText(msg: { type?: string; id?: number; result?: unknown; error?: RpcError; name?: string; data?: unknown; t?: number }) {
    this.missed = 0;
    if (msg.type === "pong") return;
    if (msg.type === "ping") return this.sendJson({ type: "pong", t: msg.t });
    if (msg.type === "rpc.res" && typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new AgentRpcError(msg.error.code, msg.error.message));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (msg.type === "event") {
      if (msg.name === "host.sample") this.lastSample = msg.data as RawHostStats;
      if (msg.name === "docker.status") this.docker = msg.data as DockerStatus;
      this.emit("event", msg.name, msg.data);
    }
  }

  onBinary(buf: Buffer) {
    this.missed = 0;
    try {
      this.mux.dispatch(buf);
    } catch {
      /* malformed frame: ignore */
    }
  }

  rpc<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Server offline: the agent is not connected"));
    const id = this.nextRpc++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The agent did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.sendJson({ type: "rpc.req", id, method, params });
    });
  }

  openChannel(): AgentChannel {
    return this.mux.open();
  }

  /** Connection gone: fail pending calls and channels. */
  dispose() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pingTimer);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Lost connection to the server"));
    }
    this.pending.clear();
    this.mux.closeAll();
    this.emit("close");
  }

  close(code = 1000, reason = "") {
    this.ws.close(code, reason);
    this.dispose();
  }
}

type HubEvents = {
  connected: [serverId: string, session: AgentSession];
  disconnected: [serverId: string];
  event: [serverId: string, name: string, data: unknown];
};

/** Unauthenticated sockets allowed at once, and new connections per IP per minute (/agent/connect is public). */
export const MAX_PENDING_AGENT_SOCKETS = 8;
export const MAX_AGENT_CONNECTS_PER_IP_PER_MIN = 20;

/** All connected agents, by server id. */
class AgentHub extends EventEmitter<HubEvents> {
  private sessions = new Map<string, AgentSession>();
  private pending = 0;
  private recent = new Map<string, number[]>();

  /** Per-IP connect rate (sliding minute). */
  private allowIp(ip: string): boolean {
    const now = Date.now();
    const list = (this.recent.get(ip) ?? []).filter((t) => now - t < 60_000);
    list.push(now);
    this.recent.set(ip, list);
    if (this.recent.size > 10_000) this.recent.clear(); // bounded memory
    return list.length <= MAX_AGENT_CONNECTS_PER_IP_PER_MIN;
  }

  session(serverId: string): AgentSession | null {
    const s = this.sessions.get(serverId);
    return s && !s.closed ? s : null;
  }

  /** Wait until an agent for serverId is connected (switching transports, enrollment from onboarding). */
  waitFor(serverId: string, timeoutMs: number): Promise<AgentSession> {
    const now = this.session(serverId);
    if (now) return Promise.resolve(now);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off("connected", on);
        reject(new Error(`The agent did not connect within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      const on = (id: string, s: AgentSession) => {
        if (id !== serverId) return;
        clearTimeout(timer);
        this.off("connected", on);
        resolve(s);
      };
      this.on("connected", on);
    });
  }

  /**
   * Handle a new WebSocket on /agent/connect: challenge, verify the signature against the server's
   * stored public key, then register the session (replacing an older one of the same server).
   */
  accept(ws: WebSocket, log?: FastifyBaseLogger, ip = "unknown") {
    if (!this.allowIp(ip)) return ws.close(4429, "too many connections");
    if (this.pending >= MAX_PENDING_AGENT_SOCKETS) return ws.close(1013, "busy, retry later");
    this.pending++;
    let counted = true;
    const settle = () => {
      if (counted) {
        counted = false;
        this.pending--;
      }
    };
    const nonce = crypto.randomBytes(32);
    let session: AgentSession | null = null;
    const authTimer = setTimeout(() => ws.close(4401, "authentication timeout"), AUTH_TIMEOUT_MS);
    ws.send(JSON.stringify({ type: "challenge", nonce: nonce.toString("base64") }));

    ws.on("message", (raw: Buffer, isBinary: boolean) => {
      if (session) {
        if (isBinary) session.onBinary(raw);
        else {
          try {
            session.onText(JSON.parse(raw.toString("utf8")));
          } catch {
            /* ignore malformed */
          }
        }
        return;
      }
      // Not authenticated yet: the only acceptable message is a small, valid `auth`.
      if (raw.length > 4096) return ws.close(4400, "auth message too large");
      let auth: Auth;
      try {
        auth = JSON.parse(raw.toString("utf8")) as Auth;
      } catch {
        return ws.close(4400, "bad message");
      }
      if (isBinary || auth.type !== "auth" || typeof auth.serverId !== "string") return ws.close(4400, "expected auth");
      const row = db.select().from(servers).where(eq(servers.id, auth.serverId)).get();
      if (!row?.agentPublicKey || !verifyAgentSignature(row.agentPublicKey, nonce, auth.signature)) {
        log?.warn({ serverId: auth.serverId }, "agent authentication failed");
        return ws.close(4401, "authentication failed");
      }
      if (auth.protocol !== PROTOCOL_VERSION) return ws.close(4426, `protocol ${PROTOCOL_VERSION} required`);
      clearTimeout(authTimer);
      settle();
      session = new AgentSession(row.id, ws, auth);
      this.sessions.get(row.id)?.close(4409, "replaced by a newer connection");
      this.sessions.set(row.id, session);
      const s = session;
      s.on("event", (name: string, data: unknown) => this.emit("event", row.id, name, data));
      s.on("close", () => {
        if (this.sessions.get(row.id) === s) {
          this.sessions.delete(row.id);
          this.emit("disconnected", row.id);
        }
      });
      db.update(servers)
        .set({ agentVersion: auth.agentVersion, arch: row.arch ?? auth.arch, lastSeenAt: new Date(), updatedAt: new Date() })
        .where(eq(servers.id, row.id))
        .run();
      ws.send(JSON.stringify({ type: "welcome", latestAgentVersion: latestAgentVersion() ?? undefined }));
      log?.info({ serverId: row.id, version: auth.agentVersion }, "agent connected");
      this.emit("connected", row.id, s);
    });
    ws.on("close", () => {
      clearTimeout(authTimer);
      settle();
      session?.dispose();
    });
    ws.on("error", () => session?.dispose());
  }

  /** Drop a server's session (removed, switched back to SSH). */
  disconnect(serverId: string) {
    this.sessions.get(serverId)?.close(4410, "server removed or switched");
  }
}

export const agentHub = new AgentHub();

let latest: string | null | undefined;
/** Agent version the panel distributes (= the panel's version when binaries are bundled). */
export function latestAgentVersion(): string | null {
  if (latest === undefined) latest = process.env.PANEL_VERSION ?? null;
  return latest;
}

export type { DockerEvent };
