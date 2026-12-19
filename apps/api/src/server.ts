import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyError } from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { ZodError } from "zod";
import { config } from "./config";
import { runMigrations, sqlite } from "./db/client";
import { registerSecurityHeaders } from "./lib/security-headers";
import { registerAuth } from "./modules/auth/plugin";
import { authRoutes } from "./modules/auth/routes";
import { overviewRoutes } from "./modules/overview/routes";
import websocket from "@fastify/websocket";
import { deployRoutes, deployWsRoutes } from "./modules/deploy/routes";
import { deployQueue } from "./modules/deploy/queue";
import { envRoutes } from "./modules/env/routes";
import { githubRoutes } from "./modules/github/routes";
import { hostSamplers } from "./modules/host/sampler";
import { nodes } from "./nodes/registry";
import { serverRoutes, serverWsRoutes } from "./modules/servers/routes";
import { agentApiRoutes, agentPublicRoutes } from "./modules/agents/routes";
import { startAgentBridge } from "./nodes/agent/bridge";
import { backupRoutes, startBackupScheduler } from "./modules/backups/routes";
import { recoverBackupRuns } from "./modules/backups/service";
import { markInterruptedOnboardings } from "./modules/servers/onboarding";
import { projectRoutes } from "./modules/projects/routes";
import { webhookRoutes } from "./modules/webhooks/routes";
import { dockerRoutes } from "./modules/docker/routes";
import { containerStats } from "./modules/docker/stats";
import { dockerWsRoutes } from "./modules/docker/ws";
import { projectLogsWsRoutes } from "./modules/docker/project-logs";
import { settingsRoutes } from "./modules/settings/routes";
import { systemRoutes } from "./modules/system/routes";
import { metricsRoutes, metricsWsRoutes } from "./modules/metrics/routes";
import { startMetricsStore } from "./modules/metrics/store";
import { cleanupRoutes, startCleanupScheduler } from "./modules/cleanup/routes";
import { startCaddySync } from "./modules/domains/caddy";
import { startDomainMonitor } from "./modules/domains/monitor";
import { domainRoutes } from "./modules/domains/routes";
import { auditRoutes } from "./modules/audit/routes";
import { mcpRoutes } from "./modules/mcp/server";
import { tokenRoutes } from "./modules/tokens/routes";
import { hostTerminalRoutes, removeOrphanHostShells } from "./modules/docker/host-terminal";

async function main() {
  runMigrations();

  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      redact: ["req.headers.cookie", 'req.headers["x-csrf-token"]', "req.headers.authorization"],
    },
    // Only Caddy (on a private docker network) sits in front of us.
    trustProxy: ["127.0.0.1", "::1", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
    bodyLimit: 1024 * 1024,
  });

  app.setErrorHandler((err: FastifyError | Error, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: {
          code: "validation",
          message: err.issues[0]?.message ?? "Invalid input",
          issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
      });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) {
      req.log.error({ err }, "request failed");
      return reply.status(500).send({ error: { code: "internal", message: "Internal server error" } });
    }
    const code = (err as { code?: string }).code ?? "error";
    return reply.status(status).send({ error: { code, message: err.message } });
  });

  // Accept an empty body with Content-Type: application/json (common from scripts/curl) as {}.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = String(body);
    if (!text.trim()) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(Object.assign(new Error("Invalid JSON body"), { statusCode: 400, code: "bad_json" }), undefined);
    }
  });

  await app.register(cookie, { secret: config.SESSION_SECRET });
  await app.register(rateLimit, { global: false });
  // Agent RPC results (fs.read of a deploy manifest, base64; the agent caps reads at 4 MB) can exceed 1 MB.
  await app.register(websocket, { options: { maxPayload: 8 * 1024 * 1024 } });
  registerSecurityHeaders(app);
  registerAuth(app);

  app.get("/api/health", async () => ({ ok: true, version: config.PANEL_VERSION }));
  await app.register(authRoutes, { prefix: "/api/auth" });
  await app.register(overviewRoutes, { prefix: "/api" });
  await app.register(projectRoutes, { prefix: "/api" });
  await app.register(envRoutes, { prefix: "/api" });
  await app.register(githubRoutes, { prefix: "/api" });
  await app.register(webhookRoutes, { prefix: "/api" });
  await app.register(deployRoutes, { prefix: "/api" });
  await app.register(agentApiRoutes, { prefix: "/api" }); // before serverRoutes: /servers/join-tokens
  await app.register(serverRoutes, { prefix: "/api" });
  await app.register(backupRoutes, { prefix: "/api" });
  await app.register(agentPublicRoutes); // /agent/enroll, /agent/connect (WS), /node/install.sh, /node/agent/*
  await app.register(serverWsRoutes); // /ws/servers/:serverId/onboarding
  await app.register(dockerRoutes, { prefix: "/api/servers/:serverId" });
  await app.register(dockerRoutes, { prefix: "/api" }); // deprecated aliases for the local server
  await app.register(settingsRoutes, { prefix: "/api" });
  await app.register(systemRoutes, { prefix: "/api" });
  await app.register(metricsRoutes, { prefix: "/api" });
  await app.register(metricsWsRoutes);
  await app.register(cleanupRoutes, { prefix: "/api" });
  await app.register(domainRoutes, { prefix: "/api" });
  await app.register(auditRoutes, { prefix: "/api" });
  await app.register(tokenRoutes, { prefix: "/api" });
  await app.register(mcpRoutes); // /mcp (bearer-token auth, not session)
  await app.register(deployWsRoutes); // /ws/...
  await app.register(dockerWsRoutes); // /ws/...
  await app.register(projectLogsWsRoutes); // /ws/projects/:slug/logs
  await app.register(hostTerminalRoutes); // /ws/host/terminal

  deployQueue.setLogger(app.log);
  deployQueue.recover();
  markInterruptedOnboardings();
  startAgentBridge(app.log);
  recoverBackupRuns();
  startBackupScheduler(app.log);
  nodes.startHealthLoop(app.log);
  hostSamplers.startAll();
  containerStats.startAll();
  startMetricsStore();
  startCleanupScheduler(app.log);
  startCaddySync(app.log);
  startDomainMonitor(app.log);
  void removeOrphanHostShells(app.log);

  const webDist = config.WEB_DIST && fs.existsSync(path.join(config.WEB_DIST, "index.html")) ? config.WEB_DIST : null;
  if (webDist) {
    await app.register(fastifyStatic, {
      root: webDist,
      wildcard: false,
      cacheControl: false, // we set Cache-Control ourselves below
      setHeaders(res, filePath) {
        res.setHeader(
          "Cache-Control",
          filePath.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache",
        );
      },
    });
  }

  app.setNotFoundHandler((req, reply) => {
    // Missing hashed assets (old build) must 404, not get index.html — the client then reloads.
    if (req.url.startsWith("/api/") || req.url.startsWith("/assets/") || req.method !== "GET" || !webDist) {
      return reply.status(404).send({ error: { code: "not_found", message: "Not found" } });
    }
    // SPA fallback
    return reply.header("Cache-Control", "no-cache").sendFile("index.html");
  });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    await app.close();
    sqlite.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
