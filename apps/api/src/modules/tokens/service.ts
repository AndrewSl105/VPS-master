import { desc, eq } from "drizzle-orm";
import type { ApiTokenDto, ApiTokenScope } from "@panel/shared";
import { db } from "../../db/client";
import { apiTokens } from "../../db/schema";
import { randomToken, sha256 } from "../../lib/crypto";
import { ulid } from "../../lib/ids";

export const TOKEN_PREFIX = "pnl_";

type Row = typeof apiTokens.$inferSelect;

export const tokenDto = (r: Row): ApiTokenDto => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  scope: r.scope,
  createdAt: r.createdAt.toISOString(),
  lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  expiresAt: r.expiresAt?.toISOString() ?? null,
});

export function listTokens(): ApiTokenDto[] {
  return db.select().from(apiTokens).orderBy(desc(apiTokens.createdAt)).all().map(tokenDto);
}

/** Returns the plaintext token exactly once. */
export function createToken(name: string, scope: ApiTokenScope, expiresInDays: number | null) {
  const token = `${TOKEN_PREFIX}${randomToken(32)}`;
  const id = ulid();
  db.insert(apiTokens)
    .values({
      id,
      name,
      scope,
      tokenHash: sha256(token),
      prefix: token.slice(0, TOKEN_PREFIX.length + 6),
      expiresAt: expiresInDays ? new Date(Date.now() + expiresInDays * 86_400_000) : null,
    })
    .run();
  return { token, dto: tokenDto(db.select().from(apiTokens).where(eq(apiTokens.id, id)).get()!) };
}

export function revokeToken(id: string): Row | undefined {
  const row = db.select().from(apiTokens).where(eq(apiTokens.id, id)).get();
  if (row) db.delete(apiTokens).where(eq(apiTokens.id, id)).run();
  return row;
}

/** Validate a bearer token; touches last_used_at (at most once a minute). */
export function authenticateToken(token: string): Row | null {
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
  const row = db.select().from(apiTokens).where(eq(apiTokens.tokenHash, sha256(token))).get();
  if (!row) return null;
  if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return null;
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
    db.update(apiTokens).set({ lastUsedAt: new Date() }).where(eq(apiTokens.id, row.id)).run();
  }
  return row;
}

const RANK: Record<ApiTokenScope, number> = { read: 0, deploy: 1, admin: 2 };
export const scopeAllows = (has: ApiTokenScope, needs: ApiTokenScope) => RANK[has] >= RANK[needs];
