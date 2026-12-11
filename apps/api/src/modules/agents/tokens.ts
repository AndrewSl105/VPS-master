import { and, eq, gt, isNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { db } from "../../db/client";
import { serverJoinTokens } from "../../db/schema";
import { randomToken, sha256 } from "../../lib/crypto";
import { auditSystem } from "../../lib/audit";
import { ulid } from "../../lib/ids";

export const JOIN_TOKEN_TTL_MS = 60 * 60_000;

/**
 * Public URL of the panel as agents reach it. PANEL_PUBLIC_URL wins (dev, unusual setups), then
 * https://PANEL_DOMAIN, then the request's own origin.
 */
export function panelPublicUrl(req?: Pick<FastifyRequest, "protocol" | "headers">): string {
  if (process.env.PANEL_PUBLIC_URL) return process.env.PANEL_PUBLIC_URL.replace(/\/$/, "");
  if (process.env.PANEL_DOMAIN) return `https://${process.env.PANEL_DOMAIN}`;
  const host = req?.headers.host ?? "localhost";
  return `${req?.protocol ?? "https"}://${host}`;
}

export const agentConnectUrl = (panelUrl: string) => `${panelUrl.replace(/^http/, "ws")}/agent/connect`;

/** One-line install command for a node (what the UI and MCP show). */
export const installCommand = (panelUrl: string, token: string) =>
  `curl -fsSL ${panelUrl}/node/install.sh | sudo bash -s -- --join ${token}`;

/**
 * New one-time join token (TTL 1 h). Only its sha256 is stored. `serverId` binds it to an existing
 * server (switching SSH → agent, "IP + password → agent").
 */
export function createJoinToken(serverId: string | null = null, why?: string) {
  const token = `pnj_${randomToken(24)}`;
  const id = ulid();
  const expiresAt = new Date(Date.now() + JOIN_TOKEN_TTL_MS);
  db.insert(serverJoinTokens).values({ id, tokenHash: sha256(token), serverId, expiresAt }).run();
  // Tokens made by the panel itself (switching to the agent, rebuilds) are audited here; the UI and MCP
  // paths audit with the user / token name.
  if (why) auditSystem({ action: "server.join_token.create", targetType: "join_token", targetId: id, meta: { serverId, why } });
  return { id, token, expiresAt };
}

/**
 * State of a rebuild requested with the agent command (servers.reprovision_at):
 * ready = a token bound to this server was used since; pending = one is still valid; stale = it expired unused.
 */
export function reprovisionTokenState(serverId: string, requestedAt: Date): "ready" | "pending" | "stale" {
  const rows = db.select().from(serverJoinTokens).where(eq(serverJoinTokens.serverId, serverId)).all();
  if (rows.some((t) => t.usedAt && t.usedAt.getTime() >= requestedAt.getTime())) return "ready";
  const issuedSince = (t: (typeof rows)[number]) => t.expiresAt.getTime() >= requestedAt.getTime() + JOIN_TOKEN_TTL_MS - 5000;
  if (rows.some((t) => !t.usedAt && issuedSince(t) && t.expiresAt.getTime() > Date.now())) return "pending";
  return "stale";
}

/** Use a token: valid, unused, not expired → marked used (atomically). Null otherwise. */
export function consumeJoinToken(token: string): typeof serverJoinTokens.$inferSelect | null {
  const now = new Date();
  const row = db
    .select()
    .from(serverJoinTokens)
    .where(and(eq(serverJoinTokens.tokenHash, sha256(token)), isNull(serverJoinTokens.usedAt), gt(serverJoinTokens.expiresAt, now)))
    .get();
  if (!row) return null;
  const res = db
    .update(serverJoinTokens)
    .set({ usedAt: now })
    .where(and(eq(serverJoinTokens.id, row.id), isNull(serverJoinTokens.usedAt)))
    .run();
  return res.changes === 1 ? row : null;
}

export function bindJoinToken(id: string, serverId: string) {
  db.update(serverJoinTokens).set({ serverId }).where(eq(serverJoinTokens.id, id)).run();
}

export function joinTokenState(id: string) {
  const row = db.select().from(serverJoinTokens).where(eq(serverJoinTokens.id, id)).get();
  if (!row) return null;
  return { id: row.id, usedAt: row.usedAt?.toISOString() ?? null, serverId: row.usedAt ? row.serverId : null, expiresAt: row.expiresAt.toISOString() };
}
