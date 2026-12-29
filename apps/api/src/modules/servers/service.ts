import { count, eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import {
  addServerSchema,
  removeServerSchema,
  retryOnboardingSchema,
  updateServerSchema,
  type HostKeyProbe,
  type OnboardingStep,
  type ServerDto,
} from "@panel/shared";
import { db } from "../../db/client";
import { alerts, containerMetrics, hostMetrics, projects, servers } from "../../db/schema";
import { decrypt, encrypt } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { invalidateContainerCache } from "../../lib/docker";
import { ulid } from "../../lib/ids";
import { LOCAL_SERVER_ID, nodes, type ServerRow } from "../../nodes/registry";
import { humanizeSshError, probeHostKey, SshTransport } from "../../nodes/ssh";
import { containerStats } from "../docker/stats";
import { generateDeployKey } from "../git/git";
import { hostSamplers } from "../host/sampler";
import { agentHub } from "../../nodes/agent/hub";
import { bundledAgentVersion } from "../agents/routes";
import { reprovisionPending } from "./reprovision";
import { addAuthorizedKey, forgetOnboarding, onboardingJob, removeAuthorizedKey, startOnboarding } from "./onboarding";
import { sameMachineAs } from "./same-machine";
import { NODE_CADDY_ADMIN_DIR, NODE_DATA_DIR, NODE_STACK_PROJECT, nodeDirs } from "./stack";

/** Writes the audit entry (session user or API token). Never receives secrets. */
export type ServerActor = (action: string, serverId: string, meta?: Record<string, unknown>) => void;

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

export function serverDto(row: ServerRow): ServerDto {
  const projectCount = db.select({ n: count() }).from(projects).where(eq(projects.serverId, row.id)).get()?.n ?? 0;
  const job = onboardingJob(row.id);
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    status: row.status,
    statusMessage: row.statusMessage,
    host: row.host,
    port: row.port,
    username: row.username,
    useSudo: row.useSudo,
    hostKeyFingerprint: row.hostKeyFingerprint,
    publicIpv4: row.publicIpv4,
    publicIpv6: row.publicIpv6,
    os: row.os,
    arch: row.arch,
    dockerVersion: row.dockerVersion,
    cpuCount: row.cpuCount,
    memTotal: row.memTotal,
    lastSeenAt: iso(row.lastSeenAt),
    createdAt: row.createdAt.toISOString(),
    projectCount,
    kpi: hostSamplers.kpi(row.id),
    agentVersion: row.agentVersion,
    agentUpdate: (() => {
      const v = row.transport === "agent" ? bundledAgentVersion() : null;
      return v && row.agentVersion && v !== row.agentVersion ? v : null;
    })(),
    agentConnected: !!agentHub.session(row.id),
    hasSshAccess: !!(row.sshPrivateKeyEnc && row.hostKeyFingerprint),
    reprovisionPending: reprovisionPending(row),
    sameMachineAs: sameMachineAs(row).map((s) => s.name),
    onboarding: job && job.state.status !== "done" ? job.snapshot() : null,
  };
}

export function listServers(): ServerDto[] {
  return nodes.ids().map((id) => serverDto(nodes.server(id)));
}

function sshRow(serverId: string): ServerRow {
  const row = nodes.server(serverId);
  if (row.transport !== "ssh") throw new HttpError(400, "not_ssh", "This action is only for servers connected over SSH");
  return row;
}

function nameFree(name: string, exceptId?: string) {
  const other = db.select({ id: servers.id }).from(servers).where(eq(servers.name, name)).get();
  return !other || other.id === exceptId;
}

// ───────────── Add / onboarding ─────────────

export function addServer(input: unknown, actor: ServerActor, log?: FastifyBaseLogger): ServerDto {
  const body = addServerSchema.parse(input);
  const dup = db
    .select()
    .from(servers)
    .all()
    .find((s) => s.host?.toLowerCase() === body.host.toLowerCase() && (s.port ?? 22) === body.port);
  if (dup) throw new HttpError(409, "exists", `This server is already added as "${dup.name}"`);
  // The same address alone proves nothing (NAT, port forwards): onboarding compares the SSH host key.
  let name = body.name ?? body.host;
  if (!nameFree(name)) {
    if (body.name) throw new HttpError(409, "exists", `A server named "${name}" already exists`);
    name = `${body.host}-${ulid().slice(-4).toLowerCase()}`;
  }
  const id = ulid();
  db.insert(servers)
    .values({ id, name, transport: "ssh", status: "onboarding", host: body.host, port: body.port, username: body.username, dataDir: NODE_DATA_DIR })
    .run();
  actor("server.add", id, { name, host: body.host, port: body.port, username: body.username, auth: body.password ? "password" : "key", transport: body.transport });
  startOnboarding(
    id,
    { password: body.password, privateKey: body.privateKey, passphrase: body.passphrase },
    { allowUnsupportedOs: body.allowUnsupportedOs, allowBusyPorts: body.allowBusyPorts, autoName: !body.name, transport: body.transport },
    "connect",
    log,
  );
  return serverDto(nodes.server(id));
}

export function confirmHostKey(serverId: string, fingerprint: string, accept: boolean, actor: ServerActor) {
  const job = onboardingJob(serverId);
  if (!job || !job.confirm(fingerprint, accept)) throw new HttpError(409, "not_waiting", "This server is not waiting for a host key confirmation");
  actor(accept ? "server.confirm_host_key" : "server.reject_host_key", serverId, { fingerprint });
}

export function retryOnboarding(serverId: string, input: unknown, actor: ServerActor, log?: FastifyBaseLogger): ServerDto {
  const row = sshRow(serverId);
  const body = retryOnboardingSchema.parse(input ?? {});
  const hasCreds = !!(body.password || body.privateKey);
  if (!row.sshPrivateKeyEnc && !hasCreds) {
    throw new HttpError(400, "credentials_required", "The panel's key isn't installed yet: enter the password or key again");
  }
  const prev = onboardingJob(serverId);
  const from: OnboardingStep = body.fromStep ?? prev?.state.failedStep ?? "connect";
  startOnboarding(
    serverId,
    hasCreds ? { password: body.password, privateKey: body.privateKey, passphrase: body.passphrase } : null,
    { allowUnsupportedOs: body.allowUnsupportedOs ?? false, allowBusyPorts: body.allowBusyPorts ?? false, autoName: false, transport: body.transport ?? prev?.targetTransport ?? "ssh" },
    from,
    log,
  );
  actor("server.onboarding_retry", serverId, { fromStep: from });
  return serverDto(nodes.server(serverId));
}

// ───────────── Settings ─────────────

export function updateServer(serverId: string, input: unknown, actor: ServerActor): ServerDto {
  const row = nodes.server(serverId);
  const body = updateServerSchema.parse(input);
  if (body.name && !nameFree(body.name, row.id)) throw new HttpError(409, "exists", `A server named "${body.name}" already exists`);
  if (row.id === LOCAL_SERVER_ID && (body.publicIpv4 !== undefined || body.publicIpv6 !== undefined)) {
    throw new HttpError(400, "local_ips", "The local server's addresses come from PUBLIC_IPV4 / the panel domain");
  }
  db.update(servers).set({ ...body, updatedAt: new Date() }).where(eq(servers.id, row.id)).run();
  actor("server.update", row.id, body);
  return serverDto(nodes.server(row.id));
}

// ───────────── Keys ─────────────

/** New panel key: add it, log in with it, then remove the old one. */
export async function rekeyServer(serverId: string, actor: ServerActor) {
  const row = sshRow(serverId);
  if (!row.sshPrivateKeyEnc || !row.sshPublicKey) throw new HttpError(409, "server_not_ready", "The server has no panel key yet");
  const current = nodes.get(serverId) as SshTransport;
  const panelDomain = process.env.PANEL_DOMAIN || "panel";
  const k = await generateDeployKey(`panel@${panelDomain}:${row.id}`);
  await addAuthorizedKey(current, k.publicKey);
  const probe = new SshTransport({
    serverId,
    target: { host: row.host!, port: row.port ?? 22, username: row.username!, auth: { privateKey: k.privateKey }, hostKeyFingerprint: row.hostKeyFingerprint },
    useSudo: row.useSudo,
    dataDir: row.dataDir,
  });
  try {
    const r = await probe.execUser("true", []);
    if (r.code !== 0) throw new Error(`exit code ${r.code}`);
  } catch (err) {
    // Leave the old key in place; the new line is harmless but remove it again.
    await removeAuthorizedKey(current, k.publicKey).catch(() => undefined);
    throw new HttpError(502, "rekey_failed", `The new key does not work: ${humanizeSshError(err, { host: row.host!, port: row.port ?? 22, username: row.username! })}`);
  } finally {
    await probe.close();
  }
  db.update(servers).set({ sshPrivateKeyEnc: encrypt(k.privateKey), sshPublicKey: k.publicKey, updatedAt: new Date() }).where(eq(servers.id, row.id)).run();
  await nodes.reset(serverId);
  const fresh = nodes.get(serverId) as SshTransport;
  await removeAuthorizedKey(fresh, row.sshPublicKey);
  actor("server.rekey", serverId, {});
  return serverDto(nodes.server(serverId));
}

export async function probeServerHostKey(serverId: string): Promise<HostKeyProbe> {
  const row = sshRow(serverId);
  try {
    const k = await probeHostKey(row.host!, row.port ?? 22);
    return { stored: row.hostKeyFingerprint, presented: k.fingerprint, keyType: k.type, matches: k.fingerprint === row.hostKeyFingerprint, error: null };
  } catch (err) {
    return { stored: row.hostKeyFingerprint, presented: null, keyType: null, matches: false, error: humanizeSshError(err, { host: row.host!, port: row.port ?? 22, username: row.username! }) };
  }
}

/** Pin the host key the server presents now (after a reinstall). Requires sudo mode (checked by the route). */
export async function acceptHostKey(serverId: string, fingerprint: string, actor: ServerActor) {
  const row = sshRow(serverId);
  const probe = await probeServerHostKey(serverId);
  if (!probe.presented) throw new HttpError(502, "unreachable", probe.error ?? "Server unreachable");
  if (probe.presented !== fingerprint) {
    throw new HttpError(409, "fingerprint_changed", `The server now presents ${probe.presented}, not the key you confirmed. Check again.`);
  }
  db.update(servers).set({ hostKeyFingerprint: fingerprint, updatedAt: new Date() }).where(eq(servers.id, row.id)).run();
  await nodes.reset(serverId);
  actor("server.accept_host_key", serverId, { old: row.hostKeyFingerprint, new: fingerprint });
  if (row.dockerVersion) await nodes.check(serverId);
  return serverDto(nodes.server(serverId));
}

// ───────────── Remove ─────────────

export async function removeServer(serverId: string, input: unknown, actor: ServerActor, log?: FastifyBaseLogger) {
  const row = nodes.server(serverId);
  if (row.id === LOCAL_SERVER_ID) throw new HttpError(400, "local", "The server the panel runs on can't be removed");
  const body = removeServerSchema.parse(input ?? {});
  if (body.confirmName !== row.name) throw new HttpError(400, "confirm_mismatch", "Type the server name to confirm");
  const onIt = db.select({ name: projects.name }).from(projects).where(eq(projects.serverId, row.id)).all();
  if (onIt.length) {
    throw new HttpError(409, "has_projects", `Delete or move its projects first: ${onIt.map((p) => p.name).join(", ")}`);
  }
  const job = onboardingJob(row.id);
  if (job && (job.state.status === "running" || job.state.status === "awaiting_confirmation")) {
    throw new HttpError(409, "onboarding", "Setup is still running on this server");
  }

  if (body.mode === "purge") {
    const twin = sameMachineAs(row);
    if (twin.length) {
      throw new HttpError(
        409,
        "shared_node_stack",
        `${twin.map((s) => `"${s.name}"`).join(", ")} has the same address or SSH host key: it is likely this same machine, using the same Caddy and ${row.dataDir}, and "Stop and delete" would take it down too. ` +
          `Choose "Only detach". (If they are different machines behind one NAT, detach and stop the node stack on this one by hand.)`,
      );
    }
  }

  const warnings: string[] = [];
  if (row.transport === "ssh" && row.sshPrivateKeyEnc && row.hostKeyFingerprint) {
    let t: SshTransport | null = null;
    try {
      t = new SshTransport({
        serverId: row.id,
        target: { host: row.host!, port: row.port ?? 22, username: row.username!, auth: { privateKey: decrypt(row.sshPrivateKeyEnc) }, hostKeyFingerprint: row.hostKeyFingerprint },
        useSudo: row.useSudo,
        dataDir: row.dataDir,
      });
      if (body.mode === "purge") {
        const d = nodeDirs(row.dataDir);
        const down = ["compose", "-p", NODE_STACK_PROJECT, "-f", `${d.stack}/docker-compose.yml`, "down", "--remove-orphans", ...(body.removeVolumes ? ["--volumes"] : [])];
        const r = await t.exec("docker", down, { timeoutMs: 5 * 60_000 });
        if (r.code !== 0) warnings.push(`Stopping the node stack failed: ${r.stderr.trim().split("\n").at(-1)}`);
        const rm = await t.exec("rm", ["-rf", "--", row.dataDir, NODE_CADDY_ADMIN_DIR]);
        if (rm.code !== 0) warnings.push(`Removing ${row.dataDir} failed: ${rm.stderr.trim()}`);
      }
      if (row.sshPublicKey) await removeAuthorizedKey(t, row.sshPublicKey);
    } catch (err) {
      warnings.push(`Could not clean up on the server: ${(err as Error).message}`);
    } finally {
      await t?.close();
    }
  }

  agentHub.disconnect(row.id);
  hostSamplers.remove(row.id);
  containerStats.remove(row.id);
  invalidateContainerCache(row.id);
  await nodes.reset(row.id);
  forgetOnboarding(row.id);
  db.delete(hostMetrics).where(eq(hostMetrics.serverId, row.id)).run();
  db.delete(containerMetrics).where(eq(containerMetrics.serverId, row.id)).run();
  db.delete(alerts).where(eq(alerts.serverId, row.id)).run();
  db.delete(servers).where(eq(servers.id, row.id)).run();
  actor("server.remove", row.id, { name: row.name, mode: body.mode, removeVolumes: body.removeVolumes, warnings: warnings.length });
  if (warnings.length) log?.warn({ serverId: row.id, warnings }, "server removed with warnings");
  return { ok: true, warnings };
}

/** Run a check now (status + Docker reachability). */
export async function checkServer(serverId: string) {
  const row = nodes.server(serverId);
  if (row.transport !== "local" && !row.dockerVersion) throw new HttpError(409, "server_not_ready", "The server is not set up yet");
  const r = await nodes.check(serverId);
  return { ...r, server: serverDto(nodes.server(serverId)) };
}
