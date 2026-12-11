import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { serializeDotenv, type DeployStep } from "@panel/shared";
import { db } from "../../db/client";
import { deployments, domains, projects } from "../../db/schema";
import { ensureProjectProxyNetwork, projectProxyNetwork, proxyAlias } from "../domains/caddy";
import { decrypt, encrypt } from "../../lib/crypto";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL, containerLogTail, docker, imageExists, invalidateContainerCache } from "../../lib/docker";
import { ensureDir, projectPaths } from "../../lib/paths";
import { latestVersionId, resolveEnv } from "../env/service";
import { checkout, commitInfo, ensureRepo, fetchRef, gitAuth, hasCommit, revParse, shortSha } from "../git/git";
import { compose, composeConfig, composeLocation, writeOverride, type ComposeService } from "./compose";
import { DeployLog } from "./log";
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

  const paths = projectPaths(project.slug);
  ensureDir(paths.logs);
  const logFile = path.join(paths.logs, `${dep.id}.log`);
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

  const target = dep.rollbackOfId
    ? db.select().from(deployments).where(eq(deployments.id, dep.rollbackOfId)).get()
    : undefined;

  try {
    log.info(
      dep.mode === "rollback"
        ? `Rollback to ${shortSha(dep.commitSha ?? "")} (deployment ${dep.rollbackOfId}) — no rebuild`
        : dep.mode === "redeploy"
          ? `Redeploy of ${shortSha(dep.commitSha ?? "")} (no pull)`
          : `Deploy latest from ${project.branch}`,
    );

    // 1. Fetch + checkout
    const sha = await step("fetch", async () => {
      const auth = gitAuth(project);
      log.addSecrets(auth.secrets);
      try {
        await ensureRepo(paths.repo, project.repoUrl);
        let sha = dep.commitSha;
        const opts = { env: auth.env, onLine, signal };
        if (dep.mode === "latest") {
          log.info(`git fetch origin ${project.branch}`);
          await fetchRef(paths.repo, project.branch, opts);
          if (sha && !(await hasCommit(paths.repo, sha))) await fetchRef(paths.repo, sha, opts);
          sha ??= await revParse(paths.repo, "FETCH_HEAD");
        } else {
          if (!sha) throw new Error("No commit to redeploy");
          if (!(await hasCommit(paths.repo, sha))) {
            log.info(`Commit ${shortSha(sha)} not in cache, fetching it`);
            await fetchRef(paths.repo, sha, opts);
          }
        }
        await checkout(paths.repo, sha, { onLine });
        const info = await commitInfo(paths.repo, sha);
        update(dep.id, { commitSha: sha, commitMessage: info.message, commitAuthor: info.author });
        log.info(`Checked out ${shortSha(sha)} “${info.message}” by ${info.author}`);
        return sha;
      } finally {
        auth.cleanup();
      }
    });

    // 2. Env
    const services = await step("env", async () => {
      const loc = composeLocation(project);
      if (!fs.existsSync(loc.composeFile)) {
        throw new Error(`Compose file not found: ${path.posix.join(project.rootDir, project.composePath)}`);
      }
      let snap: ResolvedSnapshot;
      if (dep.mode === "rollback") {
        if (!target?.envResolvedEnc) throw new Error("Env snapshot of the target deployment is missing");
        snap = JSON.parse(decrypt(target.envResolvedEnc)) as ResolvedSnapshot;
        log.info(`Restoring env snapshot from ${shortSha(target.commitSha ?? "")}`);
      } else {
        const r = resolveEnv(project.id);
        snap = { vars: r.vars, secretKeys: r.secretKeys };
      }
      log.addSecrets(snap.secretKeys.map((k) => snap.vars[k] ?? ""));
      const entries = Object.entries(snap.vars).map(([key, value]) => ({ key, value }));
      fs.writeFileSync(loc.envFile, serializeDotenv(entries), { mode: 0o600 });
      fs.chmodSync(loc.envFile, 0o600);
      update(dep.id, {
        envResolvedEnc: encrypt(JSON.stringify(snap)),
        envVersionId: dep.mode === "rollback" ? (target?.envVersionId ?? null) : latestVersionId(project.id),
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
        if (!(await imageExists(ref))) {
          throw new StepError("tag", new Error(`Snapshot image ${ref} for "${svc}" no longer exists (removed by cleanup?)`));
        }
      }
      log.info(`Using snapshot images: ${Object.values(imageTags).join(", ") || "none (image-only services)"}`);
    } else {
      const buildable = Object.entries(services).filter(([, s]) => s.build);
      await step("build", async () => {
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
      });
      imageTags = await step("tag", async () => {
        const tags: Record<string, string> = {};
        const tag = shortSha(sha);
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
          if (keep && (await imageExists(keep))) {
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
      // The project's own network to Caddy (created here on first use; the override declares it external).
      const { caddyError } = await ensureProjectProxyNetwork(project.slug);
      if (caddyError) log.line(`${caddyError}. Its domains will not be reachable until Caddy is connected.`, "err");
    }
    writeOverride(
      project,
      imageTags,
      domainServices.map((s) => ({ service: s, alias: proxyAlias(project.slug, s), networks: Object.keys(services[s]!.networks ?? {}) })),
      proxyNetwork,
    );
    if (domainServices.length) log.info(`Attaching ${domainServices.join(", ")} to ${proxyNetwork} for domains`);

    // 5. Up
    update(dep.id, { status: "deploying" });
    log.status("deploying");
    await step("up", () =>
      compose(project, ["up", "-d", "--remove-orphans", "--no-build"], { onLine, signal }).finally(invalidateContainerCache),
    );

    // 6. Health
    await step("healthcheck", () => waitHealthy(project, services, log, signal));

    update(dep.id, { status: "live", finishedAt: new Date(), failedStep: null });
    log.status("live");
    log.info("Deploy is live ✓");
  } catch (err) {
    const failedStep = err instanceof StepError ? err.step : null;
    const cancelled = signal.aborted;
    const status = cancelled ? "cancelled" : "failed";
    log.line(`${cancelled ? "Cancelled" : "Failed"}${failedStep ? ` at step "${failedStep}"` : ""}: ${(err as Error).message}`, "err");
    if (!cancelled && failedStep && ["fetch", "env", "build", "tag"].includes(failedStep)) {
      log.info("Running containers were not changed.");
    }
    update(dep.id, { status, failedStep, finishedAt: new Date() });
    log.status(status, failedStep);
  } finally {
    invalidateContainerCache();
  }
}

/**
 * Wait until every service is healthy (when it has a healthcheck) or has been running stably for
 * STABLE_MS. One-off services that exit 0 with restart "no" count as done.
 */
async function waitHealthy(project: ProjectRow, services: Record<string, ComposeService>, log: DeployLog, signal: AbortSignal) {
  const STABLE_MS = 10_000;
  const deadline = Date.now() + project.healthTimeoutSec * 1000;
  const expected = Object.entries(services)
    .filter(([, s]) => (s.deploy?.replicas ?? 1) > 0)
    .map(([n]) => n);
  let lastReport = "";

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
          if (st.Health.Status === "healthy") continue;
          if (st.Health.Status === "unhealthy") {
            const last = st.Health.Log?.at(-1)?.Output?.trim().split("\n").slice(-2).join(" ");
            failure = { msg: `${name} is unhealthy${last ? `: ${last}` : ""}`, id: c.Id };
            break;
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
      const tail = await containerLogTail(failure.id, 30).catch(() => []);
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
