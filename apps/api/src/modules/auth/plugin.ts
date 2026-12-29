import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "../../config";
import { safeEqual } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { findSession, type NewSession } from "./service";

export const SESSION_COOKIE = "panel_session";

export interface AuthContext {
  user: { id: string; email: string };
  session: { id: string; csrfToken: string };
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

/** Routes reachable without a session. */
const PUBLIC_ROUTES = new Set([
  "/api/health",
  "/api/auth/me",
  "/api/auth/setup",
  "/api/auth/login",
  "/api/auth/passkey/login/options",
  "/api/auth/passkey/login",
]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function setSessionCookie(reply: FastifyReply, s: NewSession) {
  reply.setCookie(SESSION_COOKIE, s.token, {
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: "strict",
    path: "/",
    expires: s.expiresAt,
    signed: true,
  });
}

export function clearSessionCookie(reply: FastifyReply) {
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
}

function loadAuth(req: FastifyRequest): AuthContext | null {
  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) return null;
  const unsigned = req.unsignCookie(raw);
  if (!unsigned.valid || !unsigned.value) return null;
  return findSession(unsigned.value);
}

/** For unauthenticated mutating routes (setup/login): reject cross-origin form posts. */
function assertSameOrigin(req: FastifyRequest) {
  const origin = req.headers.origin;
  if (!origin) return; // non-browser clients
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    throw new HttpError(403, "bad_origin", "Cross-origin request rejected");
  }
  if (host !== req.headers.host) throw new HttpError(403, "bad_origin", "Cross-origin request rejected");
}

export function registerAuth(app: FastifyInstance) {
  app.decorateRequest("auth", null);

  app.addHook("onRequest", async (req) => {
    const path = req.url.split("?", 1)[0]!;
    const isWs = path.startsWith("/ws/");
    if (!path.startsWith("/api/") && !isWs) return;

    req.auth = loadAuth(req);
    const mutating = !SAFE_METHODS.has(req.method);

    if (PUBLIC_ROUTES.has(path) || path.startsWith("/api/webhooks/")) {
      if (mutating && path.startsWith("/api/auth/")) assertSameOrigin(req);
      return;
    }

    if (!req.auth) throw new HttpError(401, "unauthorized", "Sign in required");
    // WebSocket upgrades are GETs: block cross-site WebSocket hijacking explicitly.
    if (isWs) assertSameOrigin(req);

    if (mutating) {
      const header = req.headers["x-csrf-token"];
      if (typeof header !== "string" || !safeEqual(header, req.auth.session.csrfToken)) {
        throw new HttpError(403, "csrf", "Missing or invalid CSRF token");
      }
    }
  });
}
