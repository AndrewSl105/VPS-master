import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Like setup.ts, but the real Docker daemon is used (no DOCKER_SOCKET override).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "panel-it-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "fatal",
  DATA_DIR: dir,
  MIGRATIONS_DIR: path.resolve(__dirname, "../drizzle"),
  PANEL_MASTER_KEY: crypto.randomBytes(32).toString("base64"),
  SESSION_SECRET: crypto.randomBytes(48).toString("base64"),
  PANEL_RUN_DIR: fs.mkdtempSync("/tmp/pnl-it-"),
});
