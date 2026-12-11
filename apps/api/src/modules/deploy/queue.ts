import fs from "node:fs";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { DeploymentTrigger } from "@panel/shared";
import { db } from "../../db/client";
import { deployments, projects } from "../../db/schema";
import { ulid } from "../../lib/ids";
import { runDeployment } from "./pipeline";
import { logBus } from "./log";

export interface EnqueueInput {
  projectId: string;
  trigger: DeploymentTrigger;
  mode: "latest" | "redeploy" | "rollback" | "restore";
  commitSha?: string | null;
  commitMessage?: string | null;
  commitAuthor?: string | null;
  rollbackOfId?: string | null;
}

type Listener = (projectId: string) => void;

/** At most one deployment per project at a time; queued ones run in order. */
class DeployQueue {
  private running = new Map<string, { deploymentId: string; ctrl: AbortController }>();
  private listeners = new Set<Listener>();
  private log: FastifyBaseLogger | null = null;

  setLogger(log: FastifyBaseLogger) {
    this.log = log;
  }

  /** Called after any deployment finishes (cleanup hooks etc.). */
  onFinished(fn: Listener) {
    this.listeners.add(fn);
  }

  isRunning(projectId: string) {
    return this.running.has(projectId);
  }

  enqueue(input: EnqueueInput) {
    const project = db.select().from(projects).where(eq(projects.id, input.projectId)).get();
    if (!project) throw new Error("Project not found");

    if (project.cancelQueuedOnNewTrigger) {
      const stale = db
        .select({ id: deployments.id })
        .from(deployments)
        .where(and(eq(deployments.projectId, project.id), eq(deployments.status, "queued")))
        .all();
      for (const s of stale) this.markCancelled(s.id, "Superseded by a newer deploy");
    }

    const id = ulid();
    db.insert(deployments)
      .values({
        id,
        projectId: project.id,
        trigger: input.trigger,
        mode: input.mode,
        commitSha: input.commitSha ?? null,
        commitMessage: input.commitMessage ?? null,
        commitAuthor: input.commitAuthor ?? null,
        rollbackOfId: input.rollbackOfId ?? null,
        status: "queued",
      })
      .run();
    queueMicrotask(() => this.kick(project.id));
    return db.select().from(deployments).where(eq(deployments.id, id)).get()!;
  }

  private markCancelled(id: string, reason: string) {
    db.update(deployments).set({ status: "cancelled", finishedAt: new Date() }).where(eq(deployments.id, id)).run();
    logBus.emit(id, { t: Date.now(), type: "line", stream: "info", text: reason });
    logBus.emit(id, { t: Date.now(), type: "status", status: "cancelled" });
  }

  cancel(deploymentId: string): boolean {
    const dep = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    if (!dep) return false;
    if (dep.status === "queued") {
      this.markCancelled(dep.id, "Cancelled before start");
      return true;
    }
    const r = this.running.get(dep.projectId);
    if (r?.deploymentId === dep.id) {
      r.ctrl.abort();
      return true;
    }
    return false;
  }

  private kick(projectId: string) {
    if (this.running.has(projectId)) return;
    const next = db
      .select()
      .from(deployments)
      .where(and(eq(deployments.projectId, projectId), eq(deployments.status, "queued")))
      .orderBy(asc(deployments.queuedAt), asc(deployments.id))
      .get();
    if (!next) return;

    const ctrl = new AbortController();
    this.running.set(projectId, { deploymentId: next.id, ctrl });
    runDeployment(next.id, ctrl.signal)
      .catch((err) => this.log?.error({ err, deploymentId: next.id }, "deployment crashed"))
      .finally(() => {
        this.running.delete(projectId);
        for (const fn of this.listeners) {
          try {
            fn(projectId);
          } catch (err) {
            this.log?.error({ err }, "deploy finished hook failed");
          }
        }
        this.kick(projectId);
      });
  }

  /** On startup: deployments interrupted by a restart are failed; queued ones resume. */
  recover() {
    const interrupted = db
      .select()
      .from(deployments)
      .where(inArray(deployments.status, ["building", "deploying"]))
      .all();
    for (const d of interrupted) {
      db.update(deployments).set({ status: "failed", finishedAt: new Date() }).where(eq(deployments.id, d.id)).run();
      if (d.logPath && fs.existsSync(d.logPath)) {
        const t = Date.now();
        fs.appendFileSync(
          d.logPath,
          JSON.stringify({ t, type: "line", stream: "err", text: "Interrupted: the panel restarted during this deploy." }) +
            "\n" +
            JSON.stringify({ t, type: "status", status: "failed" }) +
            "\n",
        );
      }
    }
    const queuedProjects = db
      .selectDistinct({ projectId: deployments.projectId })
      .from(deployments)
      .where(eq(deployments.status, "queued"))
      .all();
    for (const q of queuedProjects) this.kick(q.projectId);
  }
}

export const deployQueue = new DeployQueue();
