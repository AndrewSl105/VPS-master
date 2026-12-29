import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import {
  changePasswordSchema,
  disable2faSchema,
  loginSchema,
  passkeyRegisterSchema,
  passkeyRenameSchema,
  setupSchema,
  sudoSchema,
  totpCodeSchema,
  webauthnResponseSchema,
  type MeResponse,
  type PasskeyDto,
  type SessionDto,
  type TwoFactorStatus,
} from "@panel/shared";
import { config } from "../../config";
import { audit } from "../../lib/audit";
import { HttpError } from "../../lib/errors";
import { clearSessionCookie, setSessionCookie } from "./plugin";
import {
  authenticationOptions,
  deletePasskey,
  listPasskeys,
  registerPasskey,
  registrationOptions,
  renamePasskey,
  userHasPasskeys,
  verifyPasskey,
} from "./passkeys";
import { grantSudo, requireSudo, sudoUntil } from "./sudo";
import {
  beginTotpSetup,
  checkPassword,
  checkSecondFactor,
  confirmTotpSetup,
  createInitialAdmin,
  createSession,
  deleteOtherSessions,
  deleteSession,
  disableTotp,
  getUser,
  listSessions,
  setPassword,
  userCount,
  verifyCredentials,
} from "./service";

const LOGIN_RATE_LIMIT = {
  max: 5,
  timeWindow: "15 minutes",
  errorResponseBuilder: (_req: FastifyRequest, ctx: { after: string }) =>
    new HttpError(429, "rate_limited", `Too many attempts. Try again in ${ctx.after}.`),
};

export async function authRoutes(app: FastifyInstance) {
  app.get("/me", async (req): Promise<MeResponse> => ({
    user: req.auth?.user ?? null,
    setupRequired: userCount() === 0,
    csrfToken: req.auth?.session.csrfToken ?? null,
    version: config.PANEL_VERSION,
  }));

  app.post("/setup", { config: { rateLimit: LOGIN_RATE_LIMIT } }, async (req, reply): Promise<MeResponse> => {
    const body = setupSchema.parse(req.body);
    const user = await createInitialAdmin(body.email, body.password);
    const session = createSession(user.id, req.ip, req.headers["user-agent"]);
    setSessionCookie(reply, session);
    audit(req, { action: "auth.setup", userId: user.id, targetType: "user", targetId: user.id });
    return { user, setupRequired: false, csrfToken: session.csrfToken, version: config.PANEL_VERSION };
  });

  app.post("/login", { config: { rateLimit: LOGIN_RATE_LIMIT } }, async (req, reply): Promise<MeResponse> => {
    const body = loginSchema.parse(req.body);
    const found = await verifyCredentials(body.email, body.password);
    if (!found) {
      audit(req, { action: "auth.login_failed", meta: { email: body.email } });
      throw new HttpError(401, "invalid_credentials", "Incorrect email or password");
    }
    if (found.row.totpSecretEnc) {
      if (!body.totp) throw new HttpError(401, "totp_required", "Enter the code from your authenticator app");
      if (!checkSecondFactor(found.row, body.totp)) {
        audit(req, { action: "auth.login_failed", userId: found.id, meta: { reason: "2fa" } });
        throw new HttpError(401, "totp_invalid", "That code is not valid");
      }
    }
    const user = { id: found.id, email: found.email };
    const session = createSession(user.id, req.ip, req.headers["user-agent"]);
    setSessionCookie(reply, session);
    audit(req, { action: "auth.login", userId: user.id });
    return { user, setupRequired: false, csrfToken: session.csrfToken, version: config.PANEL_VERSION };
  });

  app.post("/logout", async (req, reply) => {
    if (req.auth) {
      deleteSession(req.auth.session.id);
      audit(req, { action: "auth.logout" });
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  // ── Account security (session required; CSRF enforced by the auth hook) ──
  const me = (req: FastifyRequest) => getUser(req.auth!.user.id);

  app.get("/2fa", async (req): Promise<TwoFactorStatus> => {
    const u = me(req);
    return { enabled: !!u.totpSecretEnc, recoveryCodesLeft: u.recoveryCodes?.length ?? 0 };
  });

  app.post("/2fa/setup", async (req) => {
    const u = me(req);
    if (u.totpSecretEnc) throw new HttpError(409, "already_enabled", "Two-factor authentication is already on");
    return beginTotpSetup(u);
  });

  app.post("/2fa/enable", async (req) => {
    const { code } = totpCodeSchema.parse(req.body);
    const recoveryCodes = confirmTotpSetup(me(req), code);
    audit(req, { action: "auth.2fa_enabled" });
    return { recoveryCodes };
  });

  app.post("/2fa/disable", async (req) => {
    const body = disable2faSchema.parse(req.body);
    const u = me(req);
    if (!(await checkPassword(u, body.password)) || !checkSecondFactor(u, body.code)) {
      throw new HttpError(400, "bad_credentials", "Password or code is not valid");
    }
    disableTotp(u.id);
    audit(req, { action: "auth.2fa_disabled" });
    return { ok: true };
  });

  app.post("/password", async (req) => {
    const body = changePasswordSchema.parse(req.body);
    const u = me(req);
    if (!(await checkPassword(u, body.currentPassword))) throw new HttpError(400, "bad_password", "Current password is not correct");
    await setPassword(u.id, body.newPassword);
    const revoked = deleteOtherSessions(u.id, req.auth!.session.id);
    audit(req, { action: "auth.password_changed", meta: { revokedSessions: revoked } });
    return { ok: true, revokedSessions: revoked };
  });

  app.get("/sessions", async (req): Promise<SessionDto[]> =>
    listSessions(req.auth!.user.id)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((s) => ({
        id: s.id.slice(0, 8),
        current: s.id === req.auth!.session.id,
        ip: s.ip,
        userAgent: s.userAgent,
        createdAt: s.createdAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
      })),
  );

  app.post("/sessions/revoke-others", async (req) => {
    const revoked = deleteOtherSessions(req.auth!.user.id, req.auth!.session.id);
    audit(req, { action: "auth.sessions_revoked", meta: { revoked } });
    return { revoked };
  });

  // ── Sudo mode (step-up auth for the host shell) ──
  app.get("/sudo", async (req) => {
    const t = sudoUntil(req.auth!.session.id);
    return {
      active: t !== null,
      until: t ? new Date(t).toISOString() : null,
      requiresCode: !!me(req).totpSecretEnc,
      hasPasskeys: userHasPasskeys(req.auth!.user.id),
    };
  });

  app.post("/sudo", { config: { rateLimit: LOGIN_RATE_LIMIT } }, async (req) => {
    const body = sudoSchema.parse(req.body);
    const u = me(req);
    const passOk = await checkPassword(u, body.password);
    const codeOk = !u.totpSecretEnc || (!!body.code && checkSecondFactor(u, body.code));
    if (!passOk || !codeOk) {
      audit(req, { action: "auth.sudo_failed" });
      throw new HttpError(400, "bad_credentials", u.totpSecretEnc ? "Password or code is not valid" : "Password is not correct");
    }
    const t = grantSudo(req.auth!.session.id);
    audit(req, { action: "auth.sudo" });
    return { active: true, until: new Date(t).toISOString(), requiresCode: !!u.totpSecretEnc, hasPasskeys: userHasPasskeys(u.id) };
  });

  // ── Passkeys (fingerprint / Face ID / Windows Hello / security key) ──
  app.get("/passkeys", async (req): Promise<PasskeyDto[]> => listPasskeys(req.auth!.user.id));

  // Adding or removing a sign-in method is itself a privileged action.
  app.post("/passkeys/options", async (req) => {
    requireSudo(req, "Confirm it's you to add a passkey");
    return registrationOptions(req, req.auth!.user);
  });

  app.post("/passkeys", async (req): Promise<PasskeyDto> => {
    requireSudo(req, "Confirm it's you to add a passkey");
    const body = passkeyRegisterSchema.parse(req.body);
    const p = await registerPasskey(req, req.auth!.user.id, body.name, body.response as unknown as RegistrationResponseJSON);
    audit(req, { action: "auth.passkey_added", targetType: "passkey", targetId: p.id, meta: { name: p.name } });
    return p;
  });

  app.patch<{ Params: { id: string } }>("/passkeys/:id", async (req): Promise<PasskeyDto> => {
    const { name } = passkeyRenameSchema.parse(req.body);
    return renamePasskey(req.auth!.user.id, req.params.id, name);
  });

  app.delete<{ Params: { id: string } }>("/passkeys/:id", async (req) => {
    requireSudo(req, "Confirm it's you to remove a passkey");
    deletePasskey(req.auth!.user.id, req.params.id);
    audit(req, { action: "auth.passkey_removed", targetType: "passkey", targetId: req.params.id });
    return { ok: true };
  });

  // Sign-in without email or password: the device checks the fingerprint, the panel the signature.
  app.post("/passkey/login/options", { config: { rateLimit: LOGIN_RATE_LIMIT } }, async (req) => authenticationOptions(req, "login", null));

  app.post("/passkey/login", { config: { rateLimit: LOGIN_RATE_LIMIT } }, async (req, reply): Promise<MeResponse> => {
    const body = webauthnResponseSchema.parse(req.body);
    let user;
    try {
      user = await verifyPasskey(req, "login", null, body as unknown as AuthenticationResponseJSON);
    } catch (err) {
      audit(req, { action: "auth.login_failed", meta: { reason: "passkey" } });
      throw err;
    }
    const session = createSession(user.id, req.ip, req.headers["user-agent"]);
    setSessionCookie(reply, session);
    audit(req, { action: "auth.login", userId: user.id, meta: { method: "passkey", passkey: user.passkeyName } });
    return { user: { id: user.id, email: user.email }, setupRequired: false, csrfToken: session.csrfToken, version: config.PANEL_VERSION };
  });

  // Sudo mode with a passkey instead of password + code.
  app.post("/sudo/passkey/options", async (req) => authenticationOptions(req, "sudo", req.auth!.user.id));

  app.post("/sudo/passkey", { config: { rateLimit: LOGIN_RATE_LIMIT } }, async (req) => {
    const body = webauthnResponseSchema.parse(req.body);
    let pk;
    try {
      pk = await verifyPasskey(req, "sudo", req.auth!.user.id, body as unknown as AuthenticationResponseJSON);
    } catch (err) {
      audit(req, { action: "auth.sudo_failed", meta: { method: "passkey" } });
      throw err;
    }
    const t = grantSudo(req.auth!.session.id);
    audit(req, { action: "auth.sudo", meta: { method: "passkey", passkey: pk.passkeyName } });
    return { active: true, until: new Date(t).toISOString(), requiresCode: !!me(req).totpSecretEnc, hasPasskeys: true };
  });
}
