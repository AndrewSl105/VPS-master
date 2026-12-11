import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolated environment: a throwaway data dir, fixed (documentation-range) IPs, no Docker/Caddy.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "panel-test-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "fatal",
  DATA_DIR: dir,
  MIGRATIONS_DIR: path.resolve(__dirname, "../drizzle"),
  PANEL_MASTER_KEY: crypto.randomBytes(32).toString("base64"),
  SESSION_SECRET: crypto.randomBytes(48).toString("base64"),
  HOST_ROOT: path.join(dir, "no-host"),
  HOST_PROC: path.join(dir, "no-proc"),
  PANEL_DOMAIN: "panel.example.com",
  ACME_EMAIL: "ops@example.com",
  PUBLIC_IPV4: "203.0.113.10",
  PUBLIC_IPV6: "2001:db8::10",
  CADDY_ADMIN_SOCKET: path.join(dir, "no-caddy.sock"),
  DOCKER_SOCKET: path.join(dir, "no-docker.sock"),
  // Unix socket paths are limited to ~104 bytes: keep the proxy dir short.
  PANEL_RUN_DIR: fs.mkdtempSync("/tmp/pnl-"),
});
