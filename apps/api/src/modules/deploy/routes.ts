import { desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { deployRequestSchema, type DeployLogEvent, type DeploymentDto } from "@panel/shared";
import { db } from "../../db/client";
import { deployments } from "../../db/schema";
import { audit } from "../../lib/audit";
import { HttpError } from "../../lib/errors";
import { currentLive, deploymentDto, getProject, latestDeployment, localImageRefs } from "../projects/service";
import { logBus, readLogEvents } from "./log";
import { nodes } from "../../nodes/registry";
import { deployQueue } from "./queue";

function getDeployment(id: string) {
  const d = db.select().from(deployments).where(eq(deployments.id, id)).get();
  if (!d) throw new HttpError(404, "not_found", "Deployment not found");
  return d;
}

async function dto(row: typeof deployments.$inferSelect): Promise<DeploymentDto> {
  const images = await Promise.resolve()
    .then(() => localImageRefs(nodes.serverIdOf(row.projectId)))
    .catch(() => null);
  return deploymentDto(row, currentLive(row.projectId)?.id ?? null, images);
}

export async function deployRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string } }>("/projects/:id/deploy", async (req) => {
    const p = getProject(req.params.id);
    const { mode } = deployRequestSchema.parse(req.body ?? {});
    let commitSha: string | null = null;
    if (mode === "redeploy") {
      commitSha = currentLive(p.id)?.commitSha ?? latestDeployment(p.id)?.commitSha ?? null;
      if (!commitSha) throw new HttpError(400, "nothing_deployed", "Nothing deployed yet. Use “Deploy latest commit”.");
    }
    const dep = deployQueue.enqueue({ projectId: p.id, trigger: "manual", mode, commitSha });
    audit(req, { action: "deploy", targetType: "project", targetId: p.id, meta: { mode, deploymentId: dep.id } });
    return dto(dep);
  });

  app.post<{ Params: { id: string; deploymentId: string } }>("/projects/:id/rollback/:deploymentId", async (req) => {
    const p = getProject(req.params.id);
    const target = getDeployment(req.params.deploymentId);
    if (target.projectId !== p.id) throw new HttpError(404, "not_found", "Deployment not found");
    if (target.status !== "live" || !target.envResolvedEnc || !target.commitSha) {
      throw new HttpError(400, "not_rollbackable", "Only successful deployments can be rolled back to");
    }
    const dep = deployQueue.enqueue({
      projectId: p.id,
      trigger: "rollback",
      mode: "rollback",
      commitSha: target.commitSha,
      commitMessage: target.commitMessage,
      commitAuthor: target.commitAuthor,
      rollbackOfId: target.id,
    });
    audit(req, { action: "rollback", targetType: "project", targetId: p.id, meta: { to: target.id, sha: target.commitSha } });
    return dto(dep);
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>("/projects/:id/deployments", async (req) => {
    const p = getProject(req.params.id);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const rows = db
      .select()
      .from(deployments)
      .where(eq(deployments.projectId, p.id))
      .orderBy(desc(deployments.queuedAt), desc(deployments.id))
      .limit(limit)
      .all();
    const currentId = currentLive(p.id)?.id ?? null;
    const images = await localImageRefs(p.serverId).catch(() => null);
    return rows.map((r) => deploymentDto(r, currentId, images));
  });

  app.get<{ Params: { id: string } }>("/deployments/:id", async (req) => dto(getDeployment(req.params.id)));

  app.get<{ Params: { id: string } }>("/deployments/:id/log", async (req) => readLogEvents(getDeployment(req.params.id).logPath));

  app.post<{ Params: { id: string } }>("/deployments/:id/cancel", async (req) => {
    const d = getDeployment(req.params.id);
    if (!deployQueue.cancel(d.id)) throw new HttpError(400, "not_cancellable", "This deployment is not running or queued");
    audit(req, { action: "deploy.cancel", targetType: "project", targetId: d.projectId, meta: { deploymentId: d.id } });
    return { ok: true };
  });
}

export async function deployWsRoutes(app: FastifyInstance) {
  /** Streams the log: backlog from file, then live events until the deployment reaches a final state. */
  app.get<{ Params: { id: string } }>("/ws/deployments/:id/logs", { websocket: true }, (socket, req) => {
    let dep: typeof deployments.$inferSelect;
    try {
      dep = getDeployment(req.params.id);
    } catch {
      socket.close(4404, "not found");
      return;
    }
    const send = (ev: DeployLogEvent) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(ev));
    const final = (ev: DeployLogEvent) => ev.type === "status" && ["live", "failed", "cancelled"].includes(ev.status);

    // Subscribe first, then replay the file, de-duplicating by line count.
    const buffered: DeployLogEvent[] = [];
    let replaying = true;
    const onEvent = (ev: DeployLogEvent) => {
      if (replaying) buffered.push(ev);
      else {
        send(ev);
        if (final(ev)) setTimeout(() => socket.close(1000, "done"), 200);
      }
    };
    logBus.on(dep.id, onEvent);
    socket.on("close", () => logBus.off(dep.id, onEvent));

    const backlog = readLogEvents(dep.logPath);
    backlog.forEach(send);
    replaying = false;
    // Events emitted between subscribe and replay are already in the file; skip those.
    const seen = new Set(backlog.map((b) => JSON.stringify(b)));
    for (const ev of buffered) if (!seen.has(JSON.stringify(ev))) send(ev);

    const fresh = db.select().from(deployments).where(eq(deployments.id, dep.id)).get();
    if (fresh && ["live", "failed", "cancelled"].includes(fresh.status)) {
      if (!backlog.some(final)) send({ t: Date.now(), type: "status", status: fresh.status });
      setTimeout(() => socket.close(1000, "done"), 200);
    }
  });
}
