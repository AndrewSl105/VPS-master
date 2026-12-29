import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/config";
import { db, runMigrations } from "../src/db/client";
import { users } from "../src/db/schema";
import { registerAuth, SESSION_COOKIE } from "../src/modules/auth/plugin";
import { authRoutes } from "../src/modules/auth/routes";
import { createSession, findSession } from "../src/modules/auth/service";
import { grantSudo } from "../src/modules/auth/sudo";
import { systemRoutes } from "../src/modules/system/routes";

let app: FastifyInstance;
let cookieHeader: string;
let csrf: string;
let sessionId: string;
const ORIGIN = "https://panel.example.com";

const call = (method: "GET" | "POST", url: string, signedIn = true) =>
  app.inject({
    method,
    url,
    headers: {
      host: "panel.example.com",
      origin: ORIGIN,
      ...(signedIn ? { cookie: cookieHeader, "x-csrf-token": csrf } : {}),
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    },
    payload: method === "POST" ? {} : undefined,
  });

beforeAll(async () => {
  runMigrations();
  db.insert(users).values({ id: "u-admin", email: "admin@example.com", passwordHash: "x" }).run();
  app = Fastify();
  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, _req, reply) =>
    reply.status(err.statusCode ?? 500).send({ error: { code: err.code ?? "error", message: err.message } }),
  );
  await app.register(cookie, { secret: config.SESSION_SECRET });
  await app.register(rateLimit, { global: false });
  registerAuth(app);
  await app.register(authRoutes, { prefix: "/api/auth" });
  await app.register(systemRoutes, { prefix: "/api" });
  const s = createSession("u-admin", "127.0.0.1", "vitest");
  cookieHeader = `${SESSION_COOKIE}=${app.signCookie(s.token)}`;
  csrf = s.csrfToken;
  sessionId = findSession(s.token)!.session.id;
});
afterAll(() => app.close());

describe("passkey and update routes", () => {
  it("passkey sign-in options are public (no session)", async () => {
    const r = await call("POST", "/api/auth/passkey/login/options", false);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ rpId: "panel.example.com", userVerification: "required" });
  });

  it("adding a passkey and updating the panel need sudo mode", async () => {
    expect((await call("POST", "/api/auth/passkeys/options")).json()).toMatchObject({
      error: { code: "sudo_required" },
    });
    expect((await call("POST", "/api/system/update")).json()).toMatchObject({
      error: { code: "sudo_required" },
    });
  });

  it("sudo state tells the dialog whether a passkey can be used", async () => {
    expect((await call("GET", "/api/auth/sudo")).json()).toMatchObject({ active: false, hasPasskeys: false });
  });

  it("other passkey routes need a session", async () => {
    expect((await call("GET", "/api/auth/passkeys", false)).statusCode).toBe(401);
    expect((await call("POST", "/api/auth/sudo/passkey/options", false)).statusCode).toBe(401);
  });

  it("the update status says why it can't run here (no Docker in tests)", async () => {
    const r = (await call("GET", "/api/system/update")).json();
    expect(r).toMatchObject({ running: false, available: false, version: config.PANEL_VERSION });
    expect(r.unavailableReason).toBeTruthy();
  });

  it("with sudo, registration options are issued for the panel's domain", async () => {
    grantSudo(sessionId);
    const r = await call("POST", "/api/auth/passkeys/options");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      rp: { id: "panel.example.com", name: "VPS master" },
      user: { name: "admin@example.com" },
    });
  });
});
