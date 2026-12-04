import { desc, eq } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { cleanupPolicySchema, cronMatches, parseCron, projectCleanupSchema } from "@panel/shared";
import { db } from "../../db/client";
import { deployments } from "../../db/schema";
import { audit } from "../../lib/audit";
import { deployQueue } from "../deploy/queue";
import { getProject } from "../projects/service";
import { generalSettings } from "../settings/routes";
import {
  cleanupHistory,
  globalPolicy,
  isCleanupRunning,
  planCleanup,
  policyDto,
  projectOverride,
  runCleanup,
  saveGlobalPolicy,
  saveProjectKeep,
} from "./service";

export async function cleanupRoutes(app: FastifyInstance) {
  app.get("/cleanup/policy", async () => policyDto());

  app.put("/cleanup/policy", async (req) => {
    const body = cleanupPolicySchema.parse(req.body);
    saveGlobalPolicy(body);
    audit(req, { action: "cleanup.policy_update", meta: body });
    return policyDto();
  });

  app.get<{ Params: { id: string } }>("/projects/:id/cleanup-policy", async (req) => {
    const p = getProject(req.params.id);
    return { keepSnapshots: projectOverride(p.id)?.keepSnapshots ?? null, globalKeepSnapshots: globalPolicy().keepSnapshots };
  });

  app.put<{ Params: { id: string } }>("/projects/:id/cleanup-policy", async (req) => {
    const p = getProject(req.params.id);
    const { keepSnapshots } = projectCleanupSchema.parse(req.body);
    saveProjectKeep(p.id, keepSnapshots);
    audit(req, { action: "cleanup.project_policy_update", targetType: "project", targetId: p.id, meta: { keepSnapshots } });
    return { keepSnapshots, globalKeepSnapshots: globalPolicy().keepSnapshots };
  });

  /** Dry run: exactly what a run would remove now (optionally with an unsaved policy). */
  app.post("/cleanup/dry-run", async (req) => {
    const body = req.body && Object.keys(req.body as object).length ? cleanupPolicySchema.parse(req.body) : undefined;
    return planCleanup({ policy: body });
  });

  app.post("/cleanup/run", async (req) => {
    const run = await runCleanup("manual");
    audit(req, { action: "cleanup.run", meta: { removed: run?.removed.length ?? 0, bytes: run?.bytesReclaimed ?? 0, errors: run?.errors.length ?? 0 } });
    return run;
  });

  app.get("/cleanup/history", async () => cleanupHistory());
}

/** Minute ticker for the cron schedule + post-deploy snapshot pruning. */
export function startCleanupScheduler(log: FastifyBaseLogger) {
  let lastMinute = -1;
  let pending = false;

  const tick = async () => {
    const now = new Date();
    const minute = Math.floor(now.getTime() / 60_000);
    const policy = globalPolicy();
    if (minute !== lastMinute && policy.schedule) {
      lastMinute = minute;
      try {
        if (cronMatches(parseCron(policy.schedule), now, generalSettings().timezone)) pending = true;
      } catch {
        /* invalid cron: ignored */
      }
    }
    // Don't remove images while a build may be tagging them.
    const busy = db.select({ id: deployments.id }).from(deployments).where(eq(deployments.status, "building")).get();
    if (pending && !busy && !isCleanupRunning()) {
      pending = false;
      try {
        const run = await runCleanup("schedule");
        log.info({ removed: run?.removed.length, bytes: run?.bytesReclaimed }, "scheduled cleanup finished");
      } catch (err) {
        log.error({ err }, "scheduled cleanup failed");
      }
    }
  };
  setInterval(() => void tick(), 20_000).unref();

  deployQueue.onFinished((projectId) => {
    const latest = db.select().from(deployments).where(eq(deployments.projectId, projectId)).orderBy(desc(deployments.queuedAt)).get();
    if (latest?.status !== "live") return;
    setTimeout(() => {
      if (isCleanupRunning()) return;
      runCleanup("post_deploy", { onlyProjectId: projectId, snapshotsOnly: true }).catch((err) => log.warn({ err }, "post-deploy snapshot cleanup failed"));
    }, 2000);
  });
}
