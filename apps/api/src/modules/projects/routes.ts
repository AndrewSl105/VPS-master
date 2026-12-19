import fs from "node:fs";
import path from "node:path";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  createProjectSchema,
  deleteProjectSchema,
  normalizeRepoUrl,
  projectActionSchema,
  slugify,
  updateProjectSchema,
  type ProjectDto,
  type TestConnectionResult,
} from "@panel/shared";
import { db } from "../../db/client";
import { deployments, projects } from "../../db/schema";
import { audit } from "../../lib/audit";
import { decrypt, encrypt } from "../../lib/crypto";
import { COMPOSE_PROJECT_LABEL, dockerOf, invalidateContainerCache } from "../../lib/docker";
import { HttpError } from "../../lib/errors";
import { ulid } from "../../lib/ids";
import { gitCacheDir, panelProjectPaths, projectPaths } from "../../lib/paths";
import { isProvisioned, LOCAL_SERVER_ID, nodes } from "../../nodes/registry";
import { compose, composeLocation, composeServiceNames } from "../deploy/compose";
import { listPreviousLogs, readPreviousLog } from "../deploy/previous-logs";
import { deployQueue } from "../deploy/queue";
import { checkout, ensureBareRepo, ensureRepo, fetchRef, fileExistsAt, generateDeployKey, gitAuth, lsRemote, randomSecret, revParse } from "../git/git";
import { removeProjectProxyNetwork, syncCaddy } from "../domains/caddy";
import { getProject, projectDto, projectDtos } from "./service";

function uniqueSlug(base: string): string {
  let slug = base;
  for (let i = 2; db.select({ id: projects.id }).from(projects).where(eq(projects.slug, slug)).get(); i++) {
    slug = `${base.slice(0, 36)}-${i}`;
  }
  return slug;
}

export async function projectRoutes(app: FastifyInstance) {
  app.get("/projects", async (): Promise<ProjectDto[]> => projectDtos(db.select().from(projects).orderBy(asc(projects.name)).all()));

  app.get<{ Params: { id: string } }>("/projects/:id", async (req) => projectDto(getProject(req.params.id)));

  // Logs of containers that deploys replaced (kept by the deploy; Docker drops them with the container).
  app.get<{ Params: { id: string } }>("/projects/:id/previous-logs", async (req) => listPreviousLogs(getProject(req.params.id).slug));
  app.get<{ Params: { id: string; file: string } }>("/projects/:id/previous-logs/:file", async (req) => {
    const log = readPreviousLog(getProject(req.params.id).slug, req.params.file);
    if (!log) throw new HttpError(404, "not_found", "No such saved log");
    return log;
  });

  app.post("/projects", async (req): Promise<ProjectDto> => {
    const body = createProjectSchema.parse(req.body);
    const server = nodes.server(body.serverId ?? LOCAL_SERVER_ID);
    if (!isProvisioned(server)) throw new HttpError(409, "server_not_ready", `Server "${server.name}" is not set up yet`);
    const slug = uniqueSlug(body.slug ?? slugify(body.name));
    if (slug.length > 40) throw new HttpError(400, "validation", "Slug too long");
    const id = ulid();
    let deployKeyPublic: string | null = null;
    let deployKeyPrivateEnc: string | null = null;
    if (body.authType === "deploy_key") {
      const key = await generateDeployKey(`panel-${slug}`);
      deployKeyPublic = key.publicKey;
      deployKeyPrivateEnc = encrypt(key.privateKey);
    }
    db.insert(projects)
      .values({
        id,
        name: body.name,
        slug,
        repoUrl: normalizeRepoUrl(body.repoUrl, body.authType),
        branch: body.branch,
        composePath: body.composePath,
        rootDir: body.rootDir,
        authType: body.authType,
        serverId: server.id,
        deployKeyPublic,
        deployKeyPrivateEnc,
        webhookSecretEnc: encrypt(randomSecret()),
      })
      .run();
    audit(req, { action: "project.create", targetType: "project", targetId: id, meta: { name: body.name, slug, server: server.name } });
    return projectDto(getProject(id));
  });

  app.patch<{ Params: { id: string } }>("/projects/:id", async (req): Promise<ProjectDto> => {
    const p = getProject(req.params.id);
    const body = updateProjectSchema.parse(req.body);
    const patch = { ...body, ...(body.repoUrl ? { repoUrl: normalizeRepoUrl(body.repoUrl, p.authType) } : {}), updatedAt: new Date() };
    db.update(projects).set(patch).where(eq(projects.id, p.id)).run();
    audit(req, { action: "project.update", targetType: "project", targetId: p.id, meta: { fields: Object.keys(body) } });
    return projectDto(getProject(p.id));
  });

  app.post<{ Params: { id: string } }>("/projects/:id/test-connection", async (req): Promise<TestConnectionResult> => {
    const p = getProject(req.params.id);
    let auth: ReturnType<typeof gitAuth>;
    try {
      auth = gitAuth(p);
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
    try {
      const sha = await lsRemote(p.repoUrl, p.branch, auth.env);
      if (!sha) return { ok: false, message: `Branch "${p.branch}" not found in the repository` };
      // Local: the working copy is the project directory. Remote: the panel's bare cache (no compose
      // check there: the files reach the server only when deploying).
      const remote = nodes.server(p.serverId).transport !== "local";
      const repo = remote ? gitCacheDir(p.slug) : projectPaths(nodes.get(p.serverId), p.slug).repo;
      if (remote) await ensureBareRepo(repo, p.repoUrl);
      else await ensureRepo(repo, p.repoUrl);
      await fetchRef(repo, p.branch, { env: auth.env, timeoutMs: 5 * 60_000 });
      const head = await revParse(repo, "FETCH_HEAD");
      const composeRel = path.posix.join(p.rootDir, p.composePath);
      const composeFound = await fileExistsAt(repo, head, composeRel);
      if (!composeFound) {
        return { ok: false, commitSha: head, composeFound, message: `Connected, but ${composeRel} does not exist on ${p.branch}` };
      }
      let composeServices: string[] | undefined;
      if (!remote && !deployQueue.isRunning(p.id)) {
        await checkout(repo, head);
        composeServices = await composeServiceNames(p).catch(() => undefined);
      }
      return {
        ok: true,
        commitSha: head,
        composeFound,
        composeServices,
        message: `Connected. ${composeRel} found on ${p.branch} @ ${head.slice(0, 7)}`,
      };
    } catch (err) {
      const msg = (err as Error).message;
      const hint = /Permission denied|publickey|Repository not found|Authentication failed|403|401/i.test(msg)
        ? p.authType === "deploy_key"
          ? " Add the deploy key to the repository (Settings → Deploy keys) and try again."
          : " Check that the token can read this repository."
        : "";
      return { ok: false, message: `Could not access the repository.${hint} (${msg.split("\n").at(-1)})` };
    } finally {
      auth.cleanup();
    }
  });

  app.post<{ Params: { id: string } }>("/projects/:id/actions", async (req) => {
    const p = getProject(req.params.id);
    const { action } = projectActionSchema.parse(req.body);
    const docker = dockerOf(p.serverId);
    const list = await docker.listContainers({ all: true, filters: { label: [`${COMPOSE_PROJECT_LABEL}=${p.slug}`] } });
    const results = await Promise.allSettled(
      list.map((c) => {
        const ctr = docker.getContainer(c.Id);
        if (action === "stop") return c.State === "running" ? ctr.stop({ t: 10 }) : Promise.resolve();
        if (action === "start") return c.State !== "running" ? ctr.start() : Promise.resolve();
        return ctr.restart({ t: 10 });
      }),
    );
    invalidateContainerCache(p.serverId);
    const failed = results.filter((r) => r.status === "rejected").length;
    audit(req, { action: `project.${action}`, targetType: "project", targetId: p.id, meta: { containers: list.length, failed } });
    if (failed) throw new HttpError(500, "action_failed", `${failed} of ${list.length} containers failed to ${action}`);
    return { ok: true, containers: list.length };
  });

  app.post<{ Params: { id: string } }>("/projects/:id/webhook-secret/reveal", async (req) => {
    const p = getProject(req.params.id);
    audit(req, { action: "secret.reveal", targetType: "project", targetId: p.id, meta: { what: "webhook_secret" } });
    return { secret: p.webhookSecretEnc ? decrypt(p.webhookSecretEnc) : null };
  });

  app.post<{ Params: { id: string } }>("/projects/:id/webhook-secret/rotate", async (req) => {
    const p = getProject(req.params.id);
    const secret = randomSecret();
    db.update(projects).set({ webhookSecretEnc: encrypt(secret), updatedAt: new Date() }).where(eq(projects.id, p.id)).run();
    audit(req, { action: "project.webhook_secret_rotated", targetType: "project", targetId: p.id });
    return { secret };
  });

  app.delete<{ Params: { id: string } }>("/projects/:id", async (req) => {
    const p = getProject(req.params.id);
    const body = deleteProjectSchema.parse(req.body ?? {});
    if (body.confirmName !== p.name) throw new HttpError(400, "confirm_mismatch", "Type the project name to confirm");

    // Stop any deploy activity for this project.
    const active = db
      .select({ id: deployments.id })
      .from(deployments)
      .where(and(eq(deployments.projectId, p.id), inArray(deployments.status, ["queued", "building", "deploying"])))
      .all();
    for (const d of active) deployQueue.cancel(d.id);

    // Containers, images and files on the project's server. If that server is gone or unreachable, the
    // project must still be deletable here (otherwise a dead server could never be removed either).
    const server = nodes.server(p.serverId);
    const warnings: string[] = [];
    const cleanUpOnServer = async () => {
      const node = nodes.get(p.serverId);
      const docker = dockerOf(p.serverId);
      const loc = composeLocation(p);
      const downArgs = ["down", "--remove-orphans", "--timeout", "10"];
      if (body.removeVolumes) downArgs.push("--volumes");
      let downOk = false;
      if (await node.fs.exists(loc.composeFile)) {
        downOk = await compose(p, downArgs, { timeoutMs: 5 * 60_000 })
          .then(() => true)
          .catch((err) => {
            req.log.warn({ err }, "compose down failed; removing containers directly");
            return false;
          });
      }
      if (!downOk) {
        const list = await docker.listContainers({ all: true, filters: { label: [`${COMPOSE_PROJECT_LABEL}=${p.slug}`] } });
        await Promise.allSettled(list.map((c) => docker.getContainer(c.Id).remove({ force: true, v: body.removeVolumes })));
        if (body.removeVolumes) {
          const vols = await docker.listVolumes({ filters: { label: [`${COMPOSE_PROJECT_LABEL}=${p.slug}`] } });
          await Promise.allSettled((vols.Volumes ?? []).map((v) => docker.getVolume(v.Name).remove()));
        }
      }
      if (body.removeImages) {
        const images = await docker.listImages();
        const prefix = `${p.slug}-`;
        await Promise.allSettled(
          images
            .filter((i) => (i.RepoTags ?? []).some((t) => t.startsWith(prefix)))
            .map((i) => docker.getImage(i.Id).remove({ force: true })),
        );
      }
      await removeProjectProxyNetwork(p.serverId, p.slug);
      await node.fs.rm(projectPaths(node, p.slug).base, { recursive: true }); // files on the node
    };
    if (server.transport === "local") await cleanUpOnServer();
    else {
      try {
        await cleanUpOnServer();
      } catch (err) {
        warnings.push(`Could not clean up on server "${server.name}" (${(err as Error).message}). Its containers and files may still be there.`);
      }
    }
    fs.rmSync(panelProjectPaths(p.slug).base, { recursive: true, force: true }); // deploy logs on the panel
    fs.rmSync(gitCacheDir(p.slug), { recursive: true, force: true }); // git cache of a remote project
    db.delete(projects).where(eq(projects.id, p.id)).run();
    invalidateContainerCache(p.serverId);
    await syncCaddy(p.serverId, req.log, true); // drop its domains from the proxy
    audit(req, {
      action: "project.delete",
      targetType: "project",
      targetId: p.id,
      meta: { name: p.name, removeVolumes: body.removeVolumes, removeImages: body.removeImages, warnings: warnings.length },
    });
    return { ok: true, warnings };
  });
}
