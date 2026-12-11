import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from "fastify";
import { cronMatches, parseCron } from "@panel/shared";
import { audit } from "../../lib/audit";
import { HttpError } from "../../lib/errors";
import { hasSudo } from "../auth/sudo";
import { getProject } from "../projects/service";
import { generalSettings } from "../settings/routes";
import { listPanelBackups } from "./panel";
import {
  listRuns,
  projectPolicy,
  projectsWithBackups,
  projectSnapshots,
  projectTargets,
  restoreProjectSnapshot,
  runPanelBackup,
  runProjectBackup,
  saveProjectPolicy,
} from "./service";
import { backupSettings, createBackupKey, s3Client, savePanelPolicy, saveStorage, testStorage } from "./settings";

function requireSudo(req: FastifyRequest, why: string) {
  if (!req.auth || !hasSudo(req.auth.session.id)) throw new HttpError(403, "sudo_required", why);
}

type P = { Params: { id: string } };

export async function backupRoutes(app: FastifyInstance) {
  app.get("/backups/settings", async () => backupSettings());

  app.put("/backups/storage", async (req) => {
    requireSudo(req, "Confirm your password to change where backups go");
    const r = saveStorage(req.body);
    audit(req, { action: "backup.storage_update", meta: { endpoint: r.storage?.endpoint, bucket: r.storage?.bucket, prefix: r.storage?.prefix } });
    return r;
  });

  app.post("/backups/storage/test", async (req) => {
    try {
      await testStorage(req.body && Object.keys(req.body as object).length ? req.body : undefined);
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  /** The secret is in this response only; the panel keeps just the public recipient. */
  app.post<{ Body: { replace?: boolean } }>("/backups/key", async (req) => {
    requireSudo(req, "Confirm your password to create the backup key");
    const r = await createBackupKey({ replace: !!req.body?.replace });
    audit(req, { action: "backup.key_create", meta: { recipient: r.recipient, replaced: !!req.body?.replace } });
    return r;
  });

  app.put("/backups/panel/policy", async (req) => {
    const r = savePanelPolicy(req.body);
    audit(req, { action: "backup.panel_policy_update", meta: r.panel });
    return r;
  });

  app.get("/backups/panel", async () => listPanelBackups());

  app.post("/backups/panel/run", async (req, reply) => {
    void runPanelBackup("manual");
    audit(req, { action: "backup.panel_run" });
    return reply.status(202).send({ started: true });
  });

  /** The encrypted archive as stored (useful to keep a copy outside the bucket). */
  app.get<{ Querystring: { key?: string } }>("/backups/panel/download", async (req, reply) => {
    const { client, prefix } = s3Client();
    const key = req.query.key ?? "";
    if (!key.startsWith(`${prefix ? `${prefix}/` : ""}panel/`) || !key.endsWith(".tar.gz.age") || key.includes("..")) {
      throw new HttpError(400, "bad_key", "Not a panel backup");
    }
    audit(req, { action: "backup.panel_download", meta: { key } });
    return reply
      .header("content-type", "application/octet-stream")
      .header("content-disposition", `attachment; filename="${key.split("/").pop()}"`)
      .send(await client.getObject(key));
  });

  app.get<{ Querystring: { projectId?: string; kind?: "panel" | "project" | "restore" } }>("/backups/runs", async (req) => listRuns({ projectId: req.query.projectId, kind: req.query.kind }));

  app.get("/backups/projects", async () => projectsWithBackups());

  app.get<P>("/projects/:id/backup", async (req) => {
    const p = getProject(req.params.id);
    const targets = await projectTargets(p.id).catch(() => null); // server offline: still show the policy
    return { policy: projectPolicy(p.id), targets, runs: listRuns({ projectId: p.id, limit: 20 }) };
  });

  app.put<P>("/projects/:id/backup", async (req) => {
    const p = getProject(req.params.id);
    const policy = await saveProjectPolicy(p.id, req.body);
    audit(req, { action: "backup.project_policy_update", targetType: "project", targetId: p.id, meta: policy });
    return policy;
  });

  app.post<P>("/projects/:id/backup/run", async (req, reply) => {
    const p = getProject(req.params.id);
    void runProjectBackup(p.id, "manual").catch((err) => req.log.warn({ err }, "backup failed to start"));
    audit(req, { action: "backup.project_run", targetType: "project", targetId: p.id });
    return reply.status(202).send({ started: true });
  });

  app.get<P>("/projects/:id/backup/snapshots", async (req) => projectSnapshots(getProject(req.params.id).id));

  app.post<P>("/projects/:id/backup/restore", async (req, reply) => {
    requireSudo(req, "Confirm your password to restore a backup");
    const p = getProject(req.params.id);
    const body = req.body as { target?: string; snapshotId?: string };
    void restoreProjectSnapshot(p.id, req.body, req.log);
    audit(req, { action: "backup.restore", targetType: "project", targetId: p.id, meta: { target: body?.target, snapshot: body?.snapshotId } });
    return reply.status(202).send({ started: true });
  });
}

/** Minute ticker: panel backup and project backups on their cron schedules (in the panel's time zone). */
export function startBackupScheduler(log: FastifyBaseLogger) {
  let lastMinute = -1;
  const due = (expr: string | null, now: Date) => {
    if (!expr) return false;
    try {
      return cronMatches(parseCron(expr), now, generalSettings().timezone);
    } catch {
      return false;
    }
  };
  const tick = () => {
    const now = new Date();
    const minute = Math.floor(now.getTime() / 60_000);
    if (minute === lastMinute) return;
    lastMinute = minute;
    const s = backupSettings();
    if (!s.storage) return;
    if (s.recipient && due(s.panel.schedule, now)) {
      void runPanelBackup("schedule").then((r) => r.status === "failed" && log.warn({ error: r.error }, "panel backup failed"));
    }
    if (!s.recipient) return; // project backups need the backup key (it protects the restic password)
    for (const p of projectsWithBackups()) {
      if (!p.policy.enabled || !p.policy.targets.length || !due(p.policy.schedule, now)) continue;
      runProjectBackup(p.id, "schedule")
        .then((r) => r.status === "failed" && log.warn({ projectId: p.id, error: r.error }, "project backup failed"))
        .catch((err) => log.warn({ err, projectId: p.id }, "project backup failed"));
    }
  };
  setInterval(() => {
    try {
      tick();
    } catch (err) {
      log.error({ err }, "backup scheduler tick failed");
    }
  }, 20_000).unref();
}
