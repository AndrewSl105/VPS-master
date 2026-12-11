import { and, eq, inArray } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { reprovisionSchema } from "@panel/shared";
import { db } from "../../db/client";
import { domains, projects, servers } from "../../db/schema";
import { HttpError } from "../../lib/errors";
import { LOCAL_SERVER_ID, nodes } from "../../nodes/registry";
import { createJoinToken, installCommand, panelPublicUrl, reprovisionTokenState } from "../agents/tokens";
import { deployQueue } from "../deploy/queue";
import { currentLive } from "../projects/service";
import { startOnboarding } from "./onboarding";

export interface RestoreSummary {
  queued: { project: string; commit: string }[];
  skipped: { project: string; reason: string }[];
  domains: number;
}

/**
 * Bring every project of a rebuilt server back: each is redeployed at the commit of its last live
 * deployment with that deployment's exact env (mode "restore": built again, the old images are gone).
 * Its domains go back to pending_dns, so they are re-checked and get new certificates by themselves.
 */
export function restoreProjects(serverId: string, log?: (line: string) => void): RestoreSummary {
  const out: RestoreSummary = { queued: [], skipped: [], domains: 0 };
  const list = db.select().from(projects).where(eq(projects.serverId, serverId)).all();
  for (const p of list) {
    const live = currentLive(p.id);
    if (!live?.commitSha || !live.envResolvedEnc) {
      out.skipped.push({ project: p.name, reason: "never deployed successfully" });
      log?.(`${p.name}: skipped (never deployed successfully)`);
      continue;
    }
    const r = db
      .update(domains)
      .set({ status: "pending_dns", statusMessage: "Server rebuilt: waiting for the DNS check, then a new certificate", certStatus: "pending", certError: null, wwwDnsOk: false, updatedAt: new Date() })
      .where(and(eq(domains.projectId, p.id), inArray(domains.status, ["active", "error"])))
      .run();
    out.domains += r.changes;
    deployQueue.enqueue({
      projectId: p.id,
      trigger: "restore",
      mode: "restore",
      commitSha: live.commitSha,
      commitMessage: live.commitMessage,
      commitAuthor: live.commitAuthor,
      rollbackOfId: live.id,
    });
    out.queued.push({ project: p.name, commit: live.commitSha.slice(0, 7) });
    log?.(`${p.name}: redeploy of ${live.commitSha.slice(0, 7)} queued (same env as before)`);
  }
  if (out.domains) log?.(`${out.domains} domain(s) wait for their DNS check and new certificates`);
  if (!list.length) log?.("No projects on this server");
  return out;
}

/**
 * Rebuild a server that was reinstalled (or lost its disk). Over SSH: the setup runs again with the
 * credentials given (the panel's key was wiped with the system) and ends by restoring the projects.
 * Through the agent: a one-time install command; projects are restored when the agent connects.
 */
export function reprovisionServer(serverId: string, input: unknown, log?: FastifyBaseLogger) {
  const row = nodes.server(serverId);
  if (row.id === LOCAL_SERVER_ID) throw new HttpError(400, "local", "The panel's own server can't be rebuilt from the panel");
  if (row.status === "host_key_mismatch") {
    throw new HttpError(409, "host_key_mismatch", "Accept the server's new host key first (after a reinstall it changes)");
  }
  const body = reprovisionSchema.parse(input ?? {});
  if (body.via === "agent") {
    db.update(servers).set({ reprovisionAt: new Date(), updatedAt: new Date() }).where(eq(servers.id, row.id)).run();
    const t = createJoinToken(row.id, "rebuild with the agent");
    return { via: "agent" as const, command: installCommand(panelPublicUrl(), t.token), expiresAt: t.expiresAt.toISOString() };
  }
  if (!row.host || !row.username || !row.hostKeyFingerprint) {
    throw new HttpError(409, "no_ssh", "The panel never had SSH access to this server; rebuild it with the agent command");
  }
  startOnboarding(
    row.id,
    { password: body.password, privateKey: body.privateKey, passphrase: body.passphrase },
    {
      allowUnsupportedOs: false,
      allowBusyPorts: body.allowBusyPorts,
      autoName: false,
      transport: row.transport === "agent" ? "agent" : "ssh",
      restoreProjects: true,
    },
    "connect",
    log,
  );
  return { via: "ssh" as const };
}

/**
 * Whether a rebuild with the agent command should run now: only after this server's join token was
 * used (the agent was really reinstalled), never for an old agent that merely reconnects. A request
 * whose token expired unused is dropped.
 */
export function agentRebuildDue(serverId: string): boolean {
  const row = nodes.server(serverId);
  if (!row.reprovisionAt) return false;
  const state = reprovisionTokenState(serverId, row.reprovisionAt);
  if (state === "stale") db.update(servers).set({ reprovisionAt: null }).where(eq(servers.id, serverId)).run();
  return state === "ready";
}

/** reprovision_at that is still meaningful (clears it when its token expired unused). */
export function reprovisionPending(row: { id: string; reprovisionAt: Date | null }): boolean {
  if (!row.reprovisionAt) return false;
  const state = reprovisionTokenState(row.id, row.reprovisionAt);
  if (state === "stale") {
    db.update(servers).set({ reprovisionAt: null }).where(eq(servers.id, row.id)).run();
    return false;
  }
  return true;
}
