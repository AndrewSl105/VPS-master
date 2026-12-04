import { and, asc, desc, eq, lt } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  envGroupSchema,
  envSaveSchema,
  revealSchema,
  type EnvDiffEntry,
  type EnvDto,
  type EnvGroupDto,
  type EnvInputVar,
  type EnvVarDto,
  type EnvVersionDetail,
  type EnvVersionDto,
} from "@panel/shared";
import { db } from "../../db/client";
import { envGroups, envVars, envVersions, projectEnvGroups, projects } from "../../db/schema";
import { audit } from "../../lib/audit";
import { decrypt } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { ulid } from "../../lib/ids";
import { deployQueue } from "../deploy/queue";
import { currentLive, getProject, latestDeployment } from "../projects/service";
import { attachedGroupIds, listVars, replaceVars, type EnvScope, type PlainVar } from "./service";

const MASK = "••••••";

const toDto = (v: PlainVar & { updatedAt: Date }): EnvVarDto => ({
  key: v.key,
  value: v.isSecret ? null : v.value,
  isSecret: v.isSecret,
  updatedAt: v.updatedAt.toISOString(),
});

function getGroup(id: string) {
  const g = db.select().from(envGroups).where(eq(envGroups.id, id)).get();
  if (!g) throw new HttpError(404, "not_found", "Environment group not found");
  return g;
}

const versionWhere = (s: EnvScope) =>
  "projectId" in s ? eq(envVersions.projectId, s.projectId) : eq(envVersions.envGroupId, s.envGroupId);

interface Snapshot {
  vars: PlainVar[];
  groups: string[];
}
const readSnapshot = (enc: string): Snapshot => JSON.parse(decrypt(enc)) as Snapshot;

function groupRefs(ids: string[]) {
  return ids.map((id) => ({ id, name: db.select({ name: envGroups.name }).from(envGroups).where(eq(envGroups.id, id)).get()?.name ?? "(deleted group)" }));
}

function diffSnapshots(before: PlainVar[], after: PlainVar[]): EnvDiffEntry[] {
  const b = new Map(before.map((v) => [v.key, v]));
  const a = new Map(after.map((v) => [v.key, v]));
  const keys = [...new Set([...b.keys(), ...a.keys()])].sort();
  return keys.map((key) => {
    const x = b.get(key);
    const y = a.get(key);
    const isSecret = !!(x?.isSecret || y?.isSecret);
    const show = (v?: PlainVar) => (v ? (isSecret ? MASK : v.value) : null);
    const kind = !x ? "added" : !y ? "removed" : x.value !== y.value || x.isSecret !== y.isSecret ? "changed" : "same";
    return { key, kind, isSecret, before: show(x), after: show(y) };
  });
}

/** Resolve `{keep: true}` entries against stored values; never trust the client with secrets it didn't see. */
function resolveSave(scope: EnvScope, vars: ReturnType<typeof envSaveSchema.parse>["vars"]): EnvInputVar[] {
  const existing = new Map(listVars(scope).map((v) => [v.key, v]));
  const keys = vars.map((v) => v.key);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup) throw new HttpError(400, "validation", `Duplicate variable: ${dup}`);
  return vars.map((v) => {
    if ("keep" in v) {
      const src = existing.get(v.fromKey ?? v.key);
      if (!src) throw new HttpError(400, "validation", `No stored value for ${v.fromKey ?? v.key}`);
      return { key: v.key, value: src.value, isSecret: v.isSecret };
    }
    return v;
  });
}

/** Shared env endpoints for projects (/projects/:id) and groups (/env-groups/:id). */
function scopeRoutes(app: FastifyInstance, base: string, resolve: (id: string) => { scope: EnvScope; targetType: string; targetId: string; projectId?: string }) {
  app.get<{ Params: { id: string } }>(`${base}/env`, async (req): Promise<EnvDto> => {
    const { scope } = resolve(req.params.id);
    const groups =
      "projectId" in scope
        ? groupRefs(attachedGroupIds(scope.projectId)).map((g) => ({ ...g, vars: listVars({ envGroupId: g.id }).map(toDto) }))
        : [];
    const versionCount = db.select({ id: envVersions.id }).from(envVersions).where(versionWhere(scope)).all().length;
    return { vars: listVars(scope).map(toDto), groups, versionCount };
  });

  app.put<{ Params: { id: string } }>(`${base}/env`, async (req) => {
    const r = resolve(req.params.id);
    const body = envSaveSchema.parse(req.body);
    if (body.groupIds) for (const gid of body.groupIds) getGroup(gid);
    const vars = resolveSave(r.scope, body.vars);
    const { versionId, summary } = replaceVars(r.scope, vars, "projectId" in r.scope ? body.groupIds : undefined);
    audit(req, { action: "env.update", targetType: r.targetType, targetId: r.targetId, meta: { ...summary, versionId, groups: body.groupIds } });
    const deploymentId = body.redeploy && r.projectId ? redeploy(req, r.projectId) : null;
    return { ok: true, versionId, summary, deploymentId };
  });

  app.get<{ Params: { id: string } }>(`${base}/env/versions`, async (req): Promise<EnvVersionDto[]> => {
    const { scope } = resolve(req.params.id);
    return db
      .select()
      .from(envVersions)
      .where(versionWhere(scope))
      .orderBy(desc(envVersions.version))
      .limit(200)
      .all()
      .map((v) => ({
        id: v.id,
        version: v.version,
        createdAt: v.createdAt.toISOString(),
        summary: v.changeSummary ?? { added: [], changed: [], removed: [] },
      }));
  });

  app.get<{ Params: { id: string; versionId: string } }>(`${base}/env/versions/:versionId`, async (req): Promise<EnvVersionDetail> => {
    const { scope } = resolve(req.params.id);
    const v = db.select().from(envVersions).where(and(eq(envVersions.id, req.params.versionId), versionWhere(scope))).get();
    if (!v) throw new HttpError(404, "not_found", "Version not found");
    const prev = db
      .select()
      .from(envVersions)
      .where(and(versionWhere(scope), lt(envVersions.version, v.version)))
      .orderBy(desc(envVersions.version))
      .get();
    const after = readSnapshot(v.snapshotEnc);
    const before = prev ? readSnapshot(prev.snapshotEnc) : { vars: [], groups: [] };
    return {
      id: v.id,
      version: v.version,
      createdAt: v.createdAt.toISOString(),
      summary: v.changeSummary ?? { added: [], changed: [], removed: [] },
      groupsBefore: groupRefs(before.groups),
      groupsAfter: groupRefs(after.groups),
      diff: diffSnapshots(before.vars, after.vars),
    };
  });

  app.post<{ Params: { id: string; versionId: string }; Body: { redeploy?: boolean } }>(`${base}/env/restore/:versionId`, async (req) => {
    const r = resolve(req.params.id);
    const v = db.select().from(envVersions).where(and(eq(envVersions.id, req.params.versionId), versionWhere(r.scope))).get();
    if (!v) throw new HttpError(404, "not_found", "Version not found");
    const snap = readSnapshot(v.snapshotEnc);
    const existingGroups = snap.groups.filter((gid) => db.select({ id: envGroups.id }).from(envGroups).where(eq(envGroups.id, gid)).get());
    const { versionId, summary } = replaceVars(r.scope, snap.vars, "projectId" in r.scope ? existingGroups : undefined);
    audit(req, { action: "env.restore", targetType: r.targetType, targetId: r.targetId, meta: { from: v.version, versionId, ...summary } });
    const deploymentId = req.body?.redeploy && r.projectId ? redeploy(req, r.projectId) : null;
    return { ok: true, versionId, summary, deploymentId };
  });
}

function redeploy(_req: FastifyRequest, projectId: string): string {
  const sha = currentLive(projectId)?.commitSha ?? latestDeployment(projectId)?.commitSha ?? null;
  return deployQueue.enqueue({ projectId, trigger: "env_change", mode: sha ? "redeploy" : "latest", commitSha: sha }).id;
}

export async function envRoutes(app: FastifyInstance) {
  scopeRoutes(app, "/projects/:id", (id) => {
    const p = getProject(id);
    return { scope: { projectId: p.id }, targetType: "project", targetId: p.id, projectId: p.id };
  });
  scopeRoutes(app, "/env-groups/:id", (id) => {
    const g = getGroup(id);
    return { scope: { envGroupId: g.id }, targetType: "env_group", targetId: g.id };
  });

  /** The only endpoint that returns a decrypted secret. Always audited. */
  app.post("/env/reveal", async (req) => {
    const body = revealSchema.parse(req.body);
    let value: string | undefined;
    if (body.versionId) {
      const v = db.select().from(envVersions).where(eq(envVersions.id, body.versionId)).get();
      const owner = "projectId" in body.scope ? v?.projectId === body.scope.projectId : v?.envGroupId === body.scope.envGroupId;
      if (v && owner) value = readSnapshot(v.snapshotEnc).vars.find((x) => x.key === body.key)?.value;
    } else {
      const scope: EnvScope = "projectId" in body.scope ? { projectId: getProject(body.scope.projectId).id } : { envGroupId: getGroup(body.scope.envGroupId).id };
      value = listVars(scope).find((x) => x.key === body.key)?.value;
    }
    if (value === undefined) throw new HttpError(404, "not_found", "Variable not found");
    audit(req, {
      action: "secret.reveal",
      targetType: "projectId" in body.scope ? "project" : "env_group",
      targetId: "projectId" in body.scope ? body.scope.projectId : body.scope.envGroupId,
      meta: { key: body.key, versionId: body.versionId },
    });
    return { value };
  });

  // ── Groups CRUD ──
  const groupDto = (g: typeof envGroups.$inferSelect): EnvGroupDto => ({
    id: g.id,
    name: g.name,
    description: g.description,
    updatedAt: g.updatedAt.toISOString(),
    varCount: db.select({ id: envVars.id }).from(envVars).where(eq(envVars.envGroupId, g.id)).all().length,
    projects: db
      .select({ id: projects.id, name: projects.name, slug: projects.slug })
      .from(projectEnvGroups)
      .innerJoin(projects, eq(projects.id, projectEnvGroups.projectId))
      .where(eq(projectEnvGroups.envGroupId, g.id))
      .all(),
  });

  app.get("/env-groups", async () => db.select().from(envGroups).orderBy(asc(envGroups.name)).all().map(groupDto));
  app.get<{ Params: { id: string } }>("/env-groups/:id", async (req) => groupDto(getGroup(req.params.id)));

  app.post("/env-groups", async (req) => {
    const body = envGroupSchema.parse(req.body);
    if (db.select().from(envGroups).where(eq(envGroups.name, body.name)).get()) {
      throw new HttpError(409, "exists", "A group with this name already exists");
    }
    const id = ulid();
    db.insert(envGroups).values({ id, name: body.name, description: body.description ?? null }).run();
    audit(req, { action: "env_group.create", targetType: "env_group", targetId: id, meta: { name: body.name } });
    return groupDto(getGroup(id));
  });

  app.patch<{ Params: { id: string } }>("/env-groups/:id", async (req) => {
    const g = getGroup(req.params.id);
    const body = envGroupSchema.partial().parse(req.body);
    db.update(envGroups).set({ ...body, updatedAt: new Date() }).where(eq(envGroups.id, g.id)).run();
    audit(req, { action: "env_group.update", targetType: "env_group", targetId: g.id });
    return groupDto(getGroup(g.id));
  });

  app.delete<{ Params: { id: string } }>("/env-groups/:id", async (req) => {
    const g = getGroup(req.params.id);
    const attached = groupDto(g).projects;
    if (attached.length) {
      throw new HttpError(409, "in_use", `Detach it from ${attached.map((p) => p.name).join(", ")} first`);
    }
    db.delete(envGroups).where(eq(envGroups.id, g.id)).run();
    audit(req, { action: "env_group.delete", targetType: "env_group", targetId: g.id, meta: { name: g.name } });
    return { ok: true };
  });
}
