import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { and, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { PasskeyDto } from "@panel/shared";
import { db } from "../../db/client";
import { passkeys, users } from "../../db/schema";
import { HttpError } from "../../lib/errors";
import { ulid } from "../../lib/ids";

/**
 * Passkeys (WebAuthn): Touch ID / Face ID / Windows Hello / Android fingerprint / a security key.
 * userVerification is required everywhere, so the authenticator itself checks the fingerprint (or PIN):
 * a passkey is a full second factor on its own and stands in for password + 2FA code.
 */

const RP_NAME = "VPS master";
const CHALLENGE_TTL_MS = 5 * 60_000;

type Purpose = "register" | "login" | "sudo";
interface Pending {
  purpose: Purpose;
  /** Register/sudo: the signed-in user the ceremony is for. Login: null (any user's passkey). */
  userId: string | null;
  expires: number;
}
/** Outstanding challenges, single use. In memory: a restart only cancels ceremonies in progress. */
const pending = new Map<string, Pending>();

function remember(challenge: string, purpose: Purpose, userId: string | null) {
  const now = Date.now();
  for (const [c, p] of pending) if (p.expires < now) pending.delete(c);
  pending.set(challenge, { purpose, userId, expires: now + CHALLENGE_TTL_MS });
}

/** Single use: a challenge is checked (and consumed) once, whatever the outcome. */
function take(challenge: string, purpose: Purpose, userId: string | null): boolean {
  const p = pending.get(challenge);
  pending.delete(challenge);
  return (
    !!p && p.expires >= Date.now() && p.purpose === purpose && (purpose === "login" || p.userId === userId)
  );
}

/**
 * Relying party = the origin the browser is on. The auth hook already rejects cross-origin mutating
 * requests, so Origin's host equals Host. With PANEL_DOMAIN set, only that domain (or localhost for
 * development) may hold passkeys: a passkey is bound to its domain and would not work elsewhere.
 */
export function relyingParty(req: Pick<FastifyRequest, "headers">): { rpID: string; origin: string } {
  const origin = req.headers.origin;
  if (!origin) throw new HttpError(400, "origin_required", "Passkeys need a browser request (Origin header)");
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new HttpError(400, "bad_origin", "Invalid Origin");
  }
  if (url.host !== req.headers.host) throw new HttpError(403, "bad_origin", "Cross-origin request rejected");
  const rpID = url.hostname;
  const local = rpID === "localhost";
  if (url.protocol !== "https:" && !local) throw new HttpError(400, "https_required", "Passkeys need HTTPS");
  const panelDomain = process.env.PANEL_DOMAIN?.toLowerCase();
  if (panelDomain && rpID !== panelDomain && !local) {
    throw new HttpError(400, "wrong_domain", `Open the panel at https://${panelDomain} to use passkeys`);
  }
  return { rpID, origin: url.origin };
}

const toDto = (p: typeof passkeys.$inferSelect): PasskeyDto => ({
  id: p.id,
  name: p.name,
  createdAt: p.createdAt.toISOString(),
  lastUsedAt: p.lastUsedAt?.toISOString() ?? null,
});

export function listPasskeys(userId: string): PasskeyDto[] {
  return db.select().from(passkeys).where(eq(passkeys.userId, userId)).all().map(toDto);
}

export const userHasPasskeys = (userId: string) =>
  !!db.select({ id: passkeys.id }).from(passkeys).where(eq(passkeys.userId, userId)).get();

// ───────────── Registration ─────────────

export async function registrationOptions(req: FastifyRequest, user: { id: string; email: string }) {
  const { rpID } = relyingParty(req);
  const existing = db
    .select({ credentialId: passkeys.credentialId, transports: passkeys.transports })
    .from(passkeys)
    .where(eq(passkeys.userId, user.id))
    .all();
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID,
    userName: user.email,
    userID: new TextEncoder().encode(user.id),
    attestationType: "none",
    excludeCredentials: existing.map((c) => ({
      id: c.credentialId,
      transports: (c.transports ?? undefined) as AuthenticatorTransportFuture[] | undefined,
    })),
    // Discoverable, so "Sign in with a passkey" needs no email; the fingerprint is checked by the device.
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  remember(options.challenge, "register", user.id);
  return options;
}

export async function registerPasskey(
  req: FastifyRequest,
  userId: string,
  name: string,
  response: RegistrationResponseJSON,
): Promise<PasskeyDto> {
  const { rpID, origin } = relyingParty(req);
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: (c) => take(c, "register", userId),
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  }).catch((err: Error) => {
    throw new HttpError(400, "passkey_invalid", `The passkey could not be verified: ${err.message}`);
  });
  if (!result.verified || !result.registrationInfo)
    throw new HttpError(400, "passkey_invalid", "The passkey could not be verified");
  const { credential } = result.registrationInfo;
  if (db.select({ id: passkeys.id }).from(passkeys).where(eq(passkeys.credentialId, credential.id)).get()) {
    throw new HttpError(409, "exists", "This passkey is already added");
  }
  const row = {
    id: ulid(),
    userId,
    credentialId: credential.id,
    publicKey: isoBase64URL.fromBuffer(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports ?? null,
    name,
  };
  db.insert(passkeys).values(row).run();
  return toDto(db.select().from(passkeys).where(eq(passkeys.id, row.id)).get()!);
}

export function renamePasskey(userId: string, id: string, name: string): PasskeyDto {
  const r = db
    .update(passkeys)
    .set({ name })
    .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId)))
    .run();
  if (!r.changes) throw new HttpError(404, "not_found", "Passkey not found");
  return toDto(db.select().from(passkeys).where(eq(passkeys.id, id)).get()!);
}

export function deletePasskey(userId: string, id: string) {
  const r = db
    .delete(passkeys)
    .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId)))
    .run();
  if (!r.changes) throw new HttpError(404, "not_found", "Passkey not found");
}

// ───────────── Authentication (sign-in, sudo) ─────────────

/** Sign-in: any discoverable passkey of this panel. Sudo: only the signed-in user's passkeys. */
export async function authenticationOptions(
  req: FastifyRequest,
  purpose: "login" | "sudo",
  userId: string | null,
) {
  const { rpID } = relyingParty(req);
  const allow =
    purpose === "sudo" && userId
      ? db
          .select({ credentialId: passkeys.credentialId, transports: passkeys.transports })
          .from(passkeys)
          .where(eq(passkeys.userId, userId))
          .all()
      : [];
  if (purpose === "sudo" && !allow.length)
    throw new HttpError(400, "no_passkeys", "Add a passkey in Settings → Security first");
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: "required",
    allowCredentials: allow.map((c) => ({
      id: c.credentialId,
      transports: (c.transports ?? undefined) as AuthenticatorTransportFuture[] | undefined,
    })),
  });
  remember(options.challenge, purpose, userId);
  return options;
}

/** Verifies an assertion; returns the user it belongs to. For sudo, it must be `userId`'s passkey. */
export async function verifyPasskey(
  req: FastifyRequest,
  purpose: "login" | "sudo",
  userId: string | null,
  response: AuthenticationResponseJSON,
): Promise<{ id: string; email: string; passkeyName: string }> {
  const { rpID, origin } = relyingParty(req);
  const row = db.select().from(passkeys).where(eq(passkeys.credentialId, response.id)).get();
  const fail = () => new HttpError(401, "passkey_invalid", "This passkey is not registered in the panel");
  if (!row || (userId && row.userId !== userId)) {
    // Still consume the challenge so it can't be retried with another credential.
    pending.delete(clientChallenge(response));
    throw fail();
  }
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: (c) => take(c, purpose, userId),
    expectedOrigin: origin,
    expectedRPID: rpID,
    credential: {
      id: row.credentialId,
      publicKey: isoBase64URL.toBuffer(row.publicKey),
      counter: row.counter,
      transports: (row.transports ?? undefined) as AuthenticatorTransportFuture[] | undefined,
    },
    requireUserVerification: true,
  }).catch((err: Error) => {
    throw new HttpError(401, "passkey_invalid", `The passkey could not be verified: ${err.message}`);
  });
  if (!result.verified) throw fail();
  db.update(passkeys)
    .set({ counter: result.authenticationInfo.newCounter, lastUsedAt: new Date() })
    .where(eq(passkeys.id, row.id))
    .run();
  const user = db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, row.userId))
    .get();
  if (!user) throw fail();
  return { ...user, passkeyName: row.name };
}

function clientChallenge(response: AuthenticationResponseJSON): string {
  try {
    const data = JSON.parse(
      Buffer.from(isoBase64URL.toBuffer(response.response.clientDataJSON)).toString("utf8"),
    ) as { challenge?: string };
    return data.challenge ?? "";
  } catch {
    return "";
  }
}
