import path from "node:path";
import { eq } from "drizzle-orm";
import { serializeDotenv, type DeployStep } from "@panel/shared";
import { db } from "../../db/client";
import { deployments, domains, projects } from "../../db/schema";
import { ensureProjectProxyNetwork, projectProxyNetwork, proxyAlias } from "../domains/caddy";
import { decrypt, encrypt } from "../../lib/crypto";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL, containerLogTail, dockerOf, imageExists, invalidateContainerCache } from "../../lib/docker";
import { ensureDir, gitCacheDir, panelProjectPaths, projectPaths } from "../../lib/paths";
import { nodes } from "../../nodes/registry";
import { latestVersionId, resolveEnv } from "../env/service";
import { checkout, commitInfo, ensureBareRepo, ensureRepo, fetchRef, gitAuth, hasCommit, revParse, shortSha } from "../git/git";
import { getSetting } from "../settings/service";
import { buildSlots } from "./build-slots";
import { syncTree } from "./sync";
import { compose, composeConfig, composeLocation, writeOverride, type ComposeService } from "./compose";
import { DeployLog } from "./log";
import { captureProjectLogs, saveReplaced, type PreviousLogSnapshot } from "./previous-logs";
import { imageFingerprint, reusableRef } from "./reuse";

type ProjectRow = typeof projects.$inferSelect;
type DeploymentRow = typeof deployments.$inferSelect;

class StepError extends Error {
  constructor(
    public step: DeployStep,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

interface ResolvedSnapshot {
  vars: Record<string, string>;
  secretKeys: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function update(id: string, patch: Partial<DeploymentRow>) {
  db.update(deployments).set(patch).where(eq(deployments.id, id)).run();
}

export async function runDeployment(deploymentId: string, signal: AbortSignal): Promise<void> {
  const dep = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
  if (!dep) return;
  const project = db.select().from(projects).where(eq(projects.id, dep.projectId)).get();
  if (!project) return;

  const panelPaths = panelProjectPaths(project.slug);
  ensureDir(panelPaths.logs);
  const logFile = path.join(panelPaths.logs, `${dep.id}.log`);
  const log = new DeployLog(dep.id, logFile);
  update(dep.id, { status: "building", startedAt: new Date(), logPath: logFile });
  log.status("building");

  const step = async <T>(name: DeployStep, fn: () => Promise<T>): Promise<T> => {
    if (signal.aborted) throw new StepError(name, new Error("Cancelled"));
    log.stepStart(name);
    const t0 = Date.now();
    try {
      const r = await fn();
      log.stepEnd(name, true, Date.now() - t0);
      return r;
    } catch (err) {
      log.stepEnd(name, false, Date.now() - t0);
      throw new StepError(name, err);
    }
  };
  const onLine = (line: string, stream: "out" | "err") => log.line(line, stream);
  const serverId = project.serverId;
  const refreshContainers = () => invalidateContainerCache(serverId);

  const target = dep.rollbackOfId
    ? db.select().from(deployments).where(eq(deployments.id, dep.rollbackOfId)).get()
    : undefined;

  try {
    const node = nodes.get(serverId);
    const server = nodes.server(serverId);
    // Local: the git working copy is the project directory compose runs in (pre-0.11 behaviour).
    const paths = projectPaths(node, project.slug);
    log.info(`Server: ${server.name} (${server.transport})`);
    log.info(
      dep.mode === "restore"
        ? `Restore of ${shortSha(dep.commitSha ?? "")} after the server was rebuilt (same env as deployment ${dep.rollbackOfId}; images are rebuilt)`
        : dep.mode === "rollback"
        ? `Rollback to ${shortSha(dep.commitSha ?? "")} (deployment ${dep.rollbackOfId}) — no rebuild`
        : dep.mode === "redeploy"
          ? `Redeploy of ${shortSha(dep.commitSha ?? "")} (no pull)`
          : `Deploy latest from ${project.branch}`,
    );

    // Git always runs on the panel (keys and tokens never reach a node). Local: the working copy is the
    // project directory, as before 0.11. Remote: a bare cache here, files copied to the node ("sync").
    const remote = node.kind !== "local";
    const gitDir = remote ? gitCacheDir(project.slug) : paths.repo;

    // 1. Fetch (+ checkout locally)
    const sha = await step("fetch", async () => {
      const auth = gitAuth(project);
      log.addSecrets(auth.secrets);
      try {
        if (remote) await ensureBareRepo(gitDir, project.repoUrl);
        else await ensureRepo(gitDir, project.repoUrl);
        let sha = dep.commitSha;
        const opts = { env: auth.env, onLine, signal };
        if (dep.mode === "latest") {
          log.info(`git fetch origin ${project.branch}`);
          await fetchRef(gitDir, project.branch, opts);
          if (sha && !(await hasCommit(gitDir, sha))) await fetchRef(gitDir, sha, opts);
          sha ??= await revParse(gitDir, "FETCH_HEAD");
        } else {
          if (!sha) throw new Error("No commit to redeploy");
          if (!(await hasCommit(gitDir, sha))) {
            log.info(`Commit ${shortSha(sha)} not in cache, fetching it`);
            await fetchRef(gitDir, sha, opts);
          }
        }
        if (!remote) await checkout(gitDir, sha, { onLine });
        const info = await commitInfo(gitDir, sha);
        update(dep.id, { commitSha: sha, commitMessage: info.message, commitAuthor: info.author });
        log.info(`${remote ? "Fetched" : "Checked out"} ${shortSha(sha)} “${info.message}” by ${info.author}`);
        return sha;
      } finally {
        auth.cleanup();
      }
    });

    // 1b. Copy the commit's files to the node (untracked files such as ./data stay untouched)
    if (remote) {
      await step("sync", async () => {
        log.info(`Copying ${shortSha(sha)} to ${server.name}:${paths.repo}`);
        const r = await syncTree({ node, gitDir, sha, repoDir: paths.repo, signal, log: (t) => log.info(t) });
        log.info(`${r.files} file(s) in place; files not tracked by git were left as they are`);
      });
    }

    // 2. Env
    const services = await step("env", async () => {
      const loc = composeLocation(project);
      if (!(await node.fs.exists(loc.composeFile))) {
        throw new Error(`Compose file not found: ${path.posix.join(project.rootDir, project.composePath)}`);
      }
      let snap: ResolvedSnapshot;
      // rollback and restore bring back the exact env of the target deployment.
      if (dep.mode === "rollback" || dep.mode === "restore") {
        if (!target?.envResolvedEnc) throw new Error("Env snapshot of the target deployment is missing");
        snap = JSON.parse(decrypt(target.envResolvedEnc)) as ResolvedSnapshot;
        log.info(`Restoring env snapshot from ${shortSha(target.commitSha ?? "")}`);
      } else {
        const r = resolveEnv(project.id);
        snap = { vars: r.vars, secretKeys: r.secretKeys };
      }
      log.addSecrets(snap.secretKeys.map((k) => snap.vars[k] ?? ""));
      const entries = Object.entries(snap.vars).map(([key, value]) => ({ key, value }));
      await node.fs.writeFile(loc.envFile, serializeDotenv(entries), 0o600);
      update(dep.id, {
        envResolvedEnc: encrypt(JSON.stringify(snap)),
        envVersionId: dep.mode === "rollback" || dep.mode === "restore" ? (target?.envVersionId ?? null) : latestVersionId(project.id),
      });
      log.info(`Wrote ${entries.length} variable(s) to ${path.posix.join(project.rootDir, ".env")} (values hidden)`);

      const svcs = await composeConfig(project);
      const names = Object.keys(svcs);
      if (!names.length) throw new Error("Compose file defines no services");
      update(dep.id, { composeServices: names });
      log.info(`Services: ${names.join(", ")}`);
      return svcs;
    });

    // 3–4. Build + tag (skipped on rollback: reuse snapshot images)
    let imageTags: Record<string, string>;
    if (dep.mode === "rollback") {
      imageTags = target?.imageTags ?? {};
      for (const [svc, ref] of Object.entries(imageTags)) {
        if (!(await imageExists(serverId, ref))) {
          throw new StepError("tag", new Error(`Snapshot image ${ref} for "${svc}" no longer exists (removed by cleanup?)`));
        }
      }
      log.info(`Using snapshot images: ${Object.values(imageTags).join(", ") || "none (image-only services)"}`);
    } else {
      const buildable = Object.entries(services).filter(([, s]) => s.build);
      await step("build", async () => {
        // Builds are heavy: limit how many run at once on one server.
        const limit = Math.max(1, Number(getSetting<number>("max_parallel_builds_per_server", 2)) || 2);
        const release = buildable.length ? await buildSlots.acquire(serverId, limit, signal, (n) => log.info(`Waiting for a build slot on ${server.name} (${n} build(s) running)`)) : null;
        try {
          if (buildable.length) {
            // Base images are refreshed only on an explicit redeploy: on a regular deploy a moved upstream
            // tag (node:24-alpine, golang:…) would otherwise cold-rebuild and restart every service.
            const buildArgs = dep.mode === "redeploy" ? ["build", "--pull"] : ["build"];
            log.info(`docker compose ${buildArgs.join(" ")} (${buildable.map(([n]) => n).join(", ")}) — unchanged layers come from cache`);
            await compose(project, buildArgs, { onLine, signal }, false);
          } else {
            log.info("No services with a build section");
          }
          if (buildable.length < Object.keys(services).length) {
            log.info("Pulling images for image-only services");
            await compose(project, ["pull", "--ignore-buildable", "--ignore-pull-failures"], { onLine, signal }, false);
          }
        } finally {
          release?.();
        }
      });
      imageTags = await step("tag", async () => {
        const tags: Record<string, string> = {};
        const tag = shortSha(sha);
        const docker = dockerOf(serverId);
        const current = await docker.listContainers({ all: true, filters: { label: [`${COMPOSE_PROJECT_LABEL}=${project.slug}`] } });
        const changed: string[] = [];
        for (const [name, svc] of buildable) {
          const source = svc.image ?? `${project.slug}-${name}`;
          const repo = `${project.slug}-${name}`;
          const built = imageFingerprint(await docker.getImage(source).inspect());
          const runningFp = new Map<string, string | null>();
          for (const c of current) {
            if (c.Labels?.[COMPOSE_SERVICE_LABEL] !== name || runningFp.has(c.ImageID)) continue;
            runningFp.set(c.ImageID, await docker.getImage(c.ImageID).inspect().then(imageFingerprint, () => null));
          }
          const keep = reusableRef(current, name, (id) => runningFp.get(id) === built, `${repo}:`);
          if (keep && (await imageExists(serverId, keep))) {
            tags[name] = keep;
            log.info(`Unchanged ${name}: keeping ${keep} (container is not restarted)`);
            continue;
          }
          await docker.getImage(source).tag({ repo, tag });
          tags[name] = `${repo}:${tag}`;
          changed.push(name);
          log.info(`Tagged ${source} → ${repo}:${tag}`);
        }
        log.info(changed.length ? `Changed images: ${changed.join(", ")}` : "No image changed");
        return tags;
      });
    }
    update(dep.id, { imageTags });
    const domainServices = [
      ...new Set(db.select({ s: domains.serviceName }).from(domains).where(eq(domains.projectId, project.id)).all().map((d) => d.s)),
    ].filter((s) => services[s]);
    const proxyNetwork = projectProxyNetwork(project.slug);
    if (domainServices.length) {
      // The project's own network to its server's Caddy (created here on first use; the override declares it external).
      const { caddyError } = await ensureProjectProxyNetwork(serverId, project.slug);
      if (caddyError) log.line(`${caddyError}. Its domains will not be reachable until Caddy is connected.`, "err");
    }
    await writeOverride(
      project,
      imageTags,
      domainServices.map((s) => ({ service: s, alias: proxyAlias(project.slug, s), networks: Object.keys(services[s]!.networks ?? {}) })),
      proxyNetwork,
    );
    if (domainServices.length) log.info(`Attaching ${domainServices.join(", ")} to ${proxyNetwork} for domains`);

    // 5. Up
    update(dep.id, { status: "deploying" });
    log.status("deploying");
    // Compose removes the containers it recreates, and Docker their logs with them: keep their tails.
    const captured = await captureProjectLogs(serverId, project.slug, signal).catch(() => new Map<string, PreviousLogSnapshot>());
    try {
      await step("up", () =>
        compose(project, ["up", "-d", "--remove-orphans", "--no-build"], { onLine, signal }).finally(refreshContainers),
      );
    } finally {
      await keepReplacedLogs(project, captured, dep.id, log);
    }

    // 6. Health
    await step("healthcheck", () => waitHealthy(project, services, log, signal));

    update(dep.id, { status: "live", finishedAt: new Date(), failedStep: null });
    log.status("live");
    log.info("Deploy is live ✓");
  } catch (err) {
    const failedStep = err instanceof StepError ? err.step : null;
    const cancelled = signal.aborted;
    const status = cancelled ? "cancelled" : "failed";
    const message = (err as Error).message;
    if (!cancelled && /Lost connection to the server|Server offline|Connection lost/i.test(message)) {
      log.line(`Lost the connection to the server during "${failedStep ?? "deploy"}". What already ran on the server keeps running.`, "err");
    }
    log.line(`${cancelled ? "Cancelled" : "Failed"}${failedStep ? ` at step "${failedStep}"` : ""}: ${message}`, "err");
    if (!cancelled && failedStep && ["fetch", "env", "build", "tag"].includes(failedStep)) {
      log.info("Running containers were not changed.");
    }
    update(dep.id, { status, failedStep, finishedAt: new Date() });
    log.status(status, failedStep);
  } finally {
    refreshContainers();
  }
}

/** Saves the captured logs of the containers `up` replaced. Never fails the deploy. */
async function keepReplacedLogs(project: ProjectRow, captured: Map<string, PreviousLogSnapshot>, deploymentId: string, log: DeployLog) {
  if (!captured.size) return;
  try {
    const now = await dockerOf(project.serverId).listContainers({
      all: true,
      filters: { label: [`${COMPOSE_PROJECT_LABEL}=${project.slug}`] },
    });
    const saved = saveReplaced(project.slug, captured, new Set(now.map((c) => c.Id)), deploymentId);
    if (saved) log.info(`Saved the logs of ${saved} replaced container${saved === 1 ? "" : "s"} (Logs → Previous containers)`);
  } catch (err) {
    log.info(`Could not save the logs of replaced containers: ${(err as Error).message}`);
  }
}

/**
 * How long a container may stay "unhealthy" before the deploy fails. Docker flips a busy service
 * (a long CPU-bound job that delays its health probe) to unhealthy and back on its own, so one
 * unhealthy reading is not proof that the deploy broke it.
 */
export const UNHEALTHY_GRACE_MS = 120_000;

/** Whether a container first seen unhealthy at `since` has run out of grace at `now`. */
export function unhealthyExpired(since: number, now: number, graceMs = UNHEALTHY_GRACE_MS): boolean {
  return now - since >= graceMs;
}

/**
 * Wait until every service is healthy (when it has a healthcheck) or has been running stably for
 * STABLE_MS. One-off services that exit 0 with restart "no" count as done. An unhealthy container
 * fails the deploy only after UNHEALTHY_GRACE_MS without recovering.
 */
async function waitHealthy(project: ProjectRow, services: Record<string, ComposeService>, log: DeployLog, signal: AbortSignal) {
  const STABLE_MS = 10_000;
  const deadline = Date.now() + project.healthTimeoutSec * 1000;
  const expected = Object.entries(services)
    .filter(([, s]) => (s.deploy?.replicas ?? 1) > 0)
    .map(([n]) => n);
  let lastReport = "";
  const docker = dockerOf(project.serverId);
  const unhealthySince = new Map<string, number>();

  while (true) {
    if (signal.aborted) throw new Error("Cancelled");
    const list = await docker.listContainers({
      all: true,
      filters: { label: [`${COMPOSE_PROJECT_LABEL}=${project.slug}`] },
    });
    const pending: string[] = [];
    let failure: { msg: string; id: string } | null = null;

    for (const name of expected) {
      const cs = list.filter((c) => c.Labels?.[COMPOSE_SERVICE_LABEL] === name);
      if (!cs.length) {
        pending.push(`${name} (no container)`);
        continue;
      }
      for (const c of cs) {
        const info = await docker.getContainer(c.Id).inspect();
        const st = info.State;
        const restartPolicy = info.HostConfig.RestartPolicy?.Name ?? "";
        if (st.Health) {
          if (st.Health.Status === "healthy") {
            unhealthySince.delete(c.Id);
            continue;
          }
          if (st.Health.Status === "unhealthy" && st.Running) {
            const now = Date.now();
            const since = unhealthySince.get(c.Id) ?? now;
            unhealthySince.set(c.Id, since);
            if (unhealthyExpired(since, now)) {
              const last = st.Health.Log?.at(-1)?.Output?.trim().split("\n").slice(-2).join(" ");
              failure = {
                msg: `${name} is unhealthy${last ? `: ${last}` : ""} (no recovery in ${Math.round(UNHEALTHY_GRACE_MS / 1000)}s)`,
                id: c.Id,
              };
              break;
            }
            pending.push(`${name} (unhealthy, waiting up to ${Math.round((since + UNHEALTHY_GRACE_MS - now) / 1000)}s to recover)`);
            continue;
          }
        }
        if (st.Status === "exited" || st.Status === "dead") {
          if (st.ExitCode === 0 && (restartPolicy === "" || restartPolicy === "no")) continue;
          failure = { msg: `${name} exited with code ${st.ExitCode}`, id: c.Id };
          break;
        }
        if (st.Restarting || st.Status === "restarting") {
          if (info.RestartCount >= 3) {
            failure = { msg: `${name} is crash-looping (${info.RestartCount} restarts)`, id: c.Id };
            break;
          }
          pending.push(`${name} (restarting)`);
          continue;
        }
        if (st.Health) {
          pending.push(`${name} (health: ${st.Health.Status})`);
          continue;
        }
        if (st.Running && Date.now() - Date.parse(st.StartedAt) >= STABLE_MS) continue;
        pending.push(`${name} (${st.Running ? "stabilizing" : st.Status})`);
      }
      if (failure) break;
    }

    if (failure) {
      const tail = await containerLogTail(project.serverId, failure.id, 30).catch(() => []);
      if (tail.length) {
        log.info(`Last log lines of the failing container:`);
        for (const l of tail) log.line(l, "err");
      }
      throw new Error(failure.msg);
    }
    if (!pending.length) {
      log.info(`All ${expected.length} service(s) are up`);
      return;
    }
    const report = pending.join(", ");
    if (report !== lastReport) log.info(`Waiting for: ${report}`);
    lastReport = report;
    if (Date.now() > deadline) throw new Error(`Timed out after ${project.healthTimeoutSec}s waiting for: ${report}`);
    await sleep(2000);
  }
}
