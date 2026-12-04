import { and, count, eq, gt, lt } from "drizzle-orm";
import { hash, verify } from "@node-rs/argon2";
import type { SessionUser } from "@panel/shared";
import { config } from "../../config";
import { db } from "../../db/client";
import { sessions, users } from "../../db/schema";
import { decrypt, encrypt, randomToken, sha256 } from "../../lib/crypto";
import { newRecoveryCodes, newTotpSecret, otpauthUrl, verifyTotp } from "./totp";
import { HttpError } from "../../lib/errors";
import { ulid } from "../../lib/ids";

// OWASP-recommended argon2id baseline (19 MiB, t=2, p=1). @node-rs/argon2 defaults to argon2id.
const ARGON_OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

export const hashPassword = (password: string) => hash(password, ARGON_OPTS);

let dummyHash: Promise<string> | null = null;
const getDummyHash = () => (dummyHash ??= hash(randomToken(), ARGON_OPTS));

export function userCount(): number {
  return db.select({ n: count() }).from(users).get()?.n ?? 0;
}

/** Creates the one and only admin. Fails once any user exists (registration closed). */
export async function createInitialAdmin(email: string, password: string): Promise<SessionUser> {
  const passwordHash = await hashPassword(password);
  return db.transaction((tx) => {
    const existing = tx.select({ n: count() }).from(users).get()?.n ?? 0;
    if (existing > 0) throw new HttpError(403, "setup_closed", "Setup has already been completed");
    const id = ulid();
    tx.insert(users).values({ id, email, passwordHash }).run();
    return { id, email };
  });
}

export async function verifyCredentials(email: string, password: string): Promise<(SessionUser & { row: typeof users.$inferSelect }) | null> {
  const user = db.select().from(users).where(eq(users.email, email)).get();
  if (!user) {
    // Equalize timing so response time doesn't reveal whether the email exists.
    await verify(await getDummyHash(), password).catch(() => false);
    return null;
  }
  const ok = await verify(user.passwordHash, password).catch(() => false);
  return ok ? { id: user.id, email: user.email, row: user } : null;
}

export interface NewSession {
  token: string;
  csrfToken: string;
  expiresAt: Date;
}

export function createSession(userId: string, ip: string, userAgent: string | undefined): NewSession {
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  const expiresAt = new Date(Date.now() + config.SESSION_TTL_HOURS * 3600_000);
  db.insert(sessions)
    .values({ id: sha256(token), userId, csrfToken, ip, userAgent: userAgent?.slice(0, 300), expiresAt })
    .run();
  // Opportunistic cleanup of expired sessions.
  db.delete(sessions).where(lt(sessions.expiresAt, new Date())).run();
  return { token, csrfToken, expiresAt };
}

export function findSession(token: string) {
  const row = db
    .select({
      sessionId: sessions.id,
      csrfToken: sessions.csrfToken,
      userId: users.id,
      email: users.email,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(and(eq(sessions.id, sha256(token)), gt(sessions.expiresAt, new Date())))
    .get();
  if (!row) return null;
  return {
    session: { id: row.sessionId, csrfToken: row.csrfToken },
    user: { id: row.userId, email: row.email },
  };
}

export function deleteSession(sessionId: string) {
  db.delete(sessions).where(eq(sessions.id, sessionId)).run();
}

// ───────────── Second factor ─────────────

export type UserRow = typeof users.$inferSelect;

export function getUser(id: string): UserRow {
  const u = db.select().from(users).where(eq(users.id, id)).get();
  if (!u) throw new HttpError(401, "unauthorized", "Sign in required");
  return u;
}

export async function checkPassword(user: UserRow, password: string) {
  return verify(user.passwordHash, password).catch(() => false);
}

/**
 * Accepts a current TOTP code (each time step once) or an unused recovery code (consumed).
 * Returns false for anything else.
 */
export function checkSecondFactor(user: UserRow, input: string): boolean {
  if (!user.totpSecretEnc) return true;
  const code = input.replace(/\s/g, "");
  if (/^\d{6}$/.test(code)) {
    const step = verifyTotp(decrypt(user.totpSecretEnc), code);
    if (step === null || (user.totpLastStep !== null && step <= user.totpLastStep)) return false;
    db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id)).run();
    return true;
  }
  const h = sha256(code.toLowerCase());
  const codes = user.recoveryCodes ?? [];
  if (!codes.includes(h)) return false;
  db.update(users).set({ recoveryCodes: codes.filter((c) => c !== h) }).where(eq(users.id, user.id)).run();
  return true;
}

export function beginTotpSetup(user: UserRow) {
  const secret = newTotpSecret();
  db.update(users).set({ totpPendingEnc: encrypt(secret) }).where(eq(users.id, user.id)).run();
  return { secret, otpauthUrl: otpauthUrl(secret, user.email) };
}

export function confirmTotpSetup(user: UserRow, code: string): string[] {
  if (!user.totpPendingEnc) throw new HttpError(400, "no_setup", "Start the setup again");
  const secret = decrypt(user.totpPendingEnc);
  const step = verifyTotp(secret, code);
  if (step === null) throw new HttpError(400, "bad_code", "That code didn’t match. Check the time on your phone and try again.");
  const recovery = newRecoveryCodes();
  db.update(users)
    .set({
      totpSecretEnc: encrypt(secret),
      totpPendingEnc: null,
      totpEnabledAt: new Date(),
      totpLastStep: step,
      recoveryCodes: recovery.map((c) => sha256(c)),
    })
    .where(eq(users.id, user.id))
    .run();
  return recovery;
}

export function disableTotp(userId: string) {
  db.update(users)
    .set({ totpSecretEnc: null, totpPendingEnc: null, totpEnabledAt: null, totpLastStep: null, recoveryCodes: null })
    .where(eq(users.id, userId))
    .run();
}

export async function setPassword(userId: string, password: string) {
  db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, userId)).run();
}

export function listSessions(userId: string) {
  return db.select().from(sessions).where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date()))).all();
}

export function deleteOtherSessions(userId: string, keepSessionId: string | null) {
  const all = db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId)).all();
  for (const s of all) if (s.id !== keepSessionId) deleteSession(s.id);
  return all.length - (keepSessionId ? 1 : 0);
}
