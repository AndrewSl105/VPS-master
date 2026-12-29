import { HttpError } from "../../lib/errors";

/**
 * "Sudo mode": a short window after re-entering the password (and 2FA code) in which the most
 * dangerous actions (host shell, enabling it) are allowed. Kept in memory: a panel restart ends it.
 */
const SUDO_MS = 15 * 60_000;
const until = new Map<string, number>();

export function grantSudo(sessionId: string): number {
  const t = Date.now() + SUDO_MS;
  until.set(sessionId, t);
  return t;
}

export function sudoUntil(sessionId: string): number | null {
  const t = until.get(sessionId);
  if (!t) return null;
  if (t < Date.now()) {
    until.delete(sessionId);
    return null;
  }
  return t;
}

export const hasSudo = (sessionId: string) => sudoUntil(sessionId) !== null;

/** Throws `sudo_required` (the web app then asks for the password or a passkey and retries). */
export function requireSudo(req: { auth: { session: { id: string } } | null }, why: string) {
  if (!req.auth || !hasSudo(req.auth.session.id)) throw new HttpError(403, "sudo_required", why);
}
