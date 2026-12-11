import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { DockerStatus } from "@panel/shared";
import { db } from "../../db/client";
import { servers } from "../../db/schema";
import { invalidateContainerCache } from "../../lib/docker";
import { containerStats } from "../../modules/docker/stats";
import { hostSamplers } from "../../modules/host/sampler";
import { isProvisioned, nodes } from "../registry";
import { agentHub } from "./hub";

/**
 * Agent connections drive server status (no polling needed to notice them), record the Docker version
 * the agent reports, start metrics for newly enrolled servers, and refresh container lists on events.
 */
export function startAgentBridge(log?: FastifyBaseLogger) {
  agentHub.on("connected", (id, session) => {
    try {
      const row = nodes.server(id);
      if (row.transport !== "agent") return; // e.g. switching from SSH: the switch flow takes over
      nodes.setStatus(id, "online", session.docker && !session.docker.ok ? (session.docker.error ?? "Docker is not running") : null);
      if (isProvisioned(row)) {
        hostSamplers.start(id);
        containerStats.for(id).start();
      }
    } catch (err) {
      log?.warn({ err, serverId: id }, "agent connect bookkeeping failed");
    }
  });
  agentHub.on("disconnected", (id) => {
    try {
      if (nodes.server(id).transport === "agent") nodes.setStatus(id, "offline", "The agent disconnected");
    } catch {
      /* server removed */
    }
  });
  agentHub.on("event", (id, name, data) => {
    if (name === "docker.event") {
      invalidateContainerCache(id);
      return;
    }
    if (name !== "docker.status") return;
    const d = data as DockerStatus;
    try {
      const row = nodes.server(id);
      if (d.ok && d.version && row.dockerVersion !== d.version) {
        db.update(servers).set({ dockerVersion: d.version, updatedAt: new Date() }).where(eq(servers.id, id)).run();
        if (!row.dockerVersion && row.transport === "agent") {
          // First time Docker answers on a freshly enrolled server: it is ready now.
          hostSamplers.start(id);
          containerStats.for(id).start();
        }
      }
      if (row.transport === "agent") nodes.setStatus(id, "online", d.ok ? null : (d.error ?? "Docker is not running"));
    } catch {
      /* server removed */
    }
  });
}
