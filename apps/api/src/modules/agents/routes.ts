import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../../db/client";
import { servers } from "../../db/schema";
import { audit } from "../../lib/audit";
import { HttpError } from "../../lib/errors";
import { ulid } from "../../lib/ids";
import { agentHub, agentPublicKey } from "../../nodes/agent/hub";
import { sameMachineAs, sameMachineMessage } from "../servers/same-machine";
import { NODE_DATA_DIR } from "../servers/stack";
import { nodeInstallScript } from "./install-script";
import { agentConnectUrl, bindJoinToken, consumeJoinToken, createJoinToken, installCommand, joinTokenState, panelPublicUrl } from "./tokens";

const enrollSchema = z.object({
  joinToken: z.string().min(10).max(200),
  publicKey: z.string().min(40).max(60),
  hostname: z.string().max(253).default("server"),
  os: z.string().max(40).default("linux"),
  arch: z.string().max(40).default(""),
  agentVersion: z.string().max(40).default(""),
});

const PRIVATE_V4 = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
const SAFE_URL = /^https?:\/\/[A-Za-z0-9.\-:[\]]+$/;

/** Where the bundled agent binaries are (built by the Dockerfile's Go stage). */
export function agentDistDir(): string | null {
  for (const d of [process.env.AGENT_DIST_DIR, "/app/agent-dist", path.resolve(process.cwd(), "../../agent/dist")]) {
    if (d && fs.existsSync(d)) return d;
  }
  return null;
}

/** Version of the bundled agent binaries (the newest directory in the dist dir). */
export function bundledAgentVersion(): string | null {
  const dir = agentDistDir();
  if (!dir) return null;
  const prefer = process.env.PANEL_VERSION;
  if (prefer && fs.existsSync(path.join(dir, prefer, "SHA256SUMS"))) return prefer;
  const versions = fs.readdirSync(dir).filter((v) => fs.existsSync(path.join(dir, v, "SHA256SUMS")));
  return versions.sort().at(-1) ?? null;
}

function uniqueName(base: string): string {
  const clean = base.replace(/[^A-Za-z0-9 ._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 50) || "server";
  const taken = new Set(db.select({ name: servers.name }).from(servers).all().map((s) => s.name));
  if (!taken.has(clean)) return clean;
  for (let i = 2; ; i++) if (!taken.has(`${clean}-${i}`)) return `${clean}-${i}`;
}

function publicUrlFor(req: FastifyRequest) {
  const url = panelPublicUrl(req);
  if (!SAFE_URL.test(url)) throw new HttpError(500, "bad_panel_url", "Set PANEL_DOMAIN (or PANEL_PUBLIC_URL) so agents know how to reach the panel");
  return url;
}

/** Unauthenticated endpoints agents and node installers use (outside /api: no session). */
export async function agentPublicRoutes(app: FastifyInstance) {
  /** One-time join token + the agent's public key → a server (new, or the one the token was made for). */
  app.post("/agent/enroll", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const body = enrollSchema.parse(req.body);
    try {
      agentPublicKey(body.publicKey);
    } catch {
      throw new HttpError(400, "bad_key", "publicKey must be a base64 ed25519 public key");
    }
    const token = consumeJoinToken(body.joinToken);
    if (!token) throw new HttpError(401, "bad_token", "The join token is invalid, already used or expired (tokens are valid for 1 hour). Create a new one in the panel.");
    const ip = req.ip && /^\d+\.\d+\.\d+\.\d+$/.test(req.ip) && !PRIVATE_V4.test(req.ip) ? req.ip : null;
    const facts = { agentPublicKey: body.publicKey, agentVersion: body.agentVersion || null, os: body.os === "linux" ? null : body.os, arch: body.arch || null, updatedAt: new Date() };
    let serverId = token.serverId;
    if (serverId && db.select({ id: servers.id }).from(servers).where(eq(servers.id, serverId)).get()) {
      // Existing server (switching SSH → agent, or onboarding with the agent): only the key changes here.
      db.update(servers).set(facts).where(eq(servers.id, serverId)).run();
    } else {
      // A new record for a machine that is already in the panel would share its Caddy and node stack.
      const twin = ip ? sameMachineAs({ publicIpv4: ip }) : [];
      if (twin.length) throw new HttpError(409, "same_machine", sameMachineMessage(twin));
      serverId = ulid();
      db.insert(servers)
        .values({ id: serverId, name: uniqueName(body.hostname), transport: "agent", status: "online", dataDir: NODE_DATA_DIR, publicIpv4: ip, ...facts })
        .run();
      bindJoinToken(token.id, serverId);
    }
    audit(req, { action: "server.agent_enrolled", targetType: "server", targetId: serverId, userId: null, meta: { hostname: body.hostname, version: body.agentVersion, ip } });
    return { serverId, connectUrl: agentConnectUrl(publicUrlFor(req)) };
  });

  /** The agent's persistent connection (authenticated by challenge-response, see nodes/agent/hub.ts). */
  app.get("/agent/connect", { websocket: true }, (socket, req) => agentHub.accept(socket, req.log, req.ip));

  app.get("/node/install.sh", async (req, reply) => {
    const version = bundledAgentVersion();
    if (!version) throw new HttpError(503, "no_agent", "This panel build has no agent binaries (see agent/README.md)");
    return reply.header("content-type", "text/x-shellscript; charset=utf-8").header("cache-control", "no-store").send(nodeInstallScript(publicUrlFor(req), version));
  });

  app.get<{ Params: { version: string; file: string } }>("/node/agent/:version/:file", async (req, reply) => {
    const { version, file } = req.params;
    if (!/^[0-9A-Za-z.+-]{1,40}$/.test(version) || !["linux-amd64", "linux-arm64", "SHA256SUMS"].includes(file)) throw new HttpError(404, "not_found", "Not found");
    const dir = agentDistDir();
    const p = dir && path.join(dir, version, file);
    if (!p || !fs.existsSync(p)) throw new HttpError(404, "not_found", `No agent ${file} for version ${version}`);
    return reply
      .header("content-type", file === "SHA256SUMS" ? "text/plain; charset=utf-8" : "application/octet-stream")
      .header("cache-control", "public, max-age=3600")
      .send(fs.createReadStream(p));
  });
}

/** Session-authenticated: join tokens for the "Agent command" tab. */
export async function agentApiRoutes(app: FastifyInstance) {
  app.post("/servers/join-tokens", async (req) => {
    const t = createJoinToken();
    audit(req, { action: "server.join_token.create", targetType: "join_token", targetId: t.id });
    const url = publicUrlFor(req);
    return { id: t.id, expiresAt: t.expiresAt.toISOString(), command: installCommand(url, t.token) };
  });

  app.get<{ Params: { id: string } }>("/servers/join-tokens/:id", async (req) => {
    const s = joinTokenState(req.params.id);
    if (!s) throw new HttpError(404, "not_found", "Token not found");
    return s;
  });
}
