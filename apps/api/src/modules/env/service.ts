import { and, asc, desc, eq, isNull, max } from "drizzle-orm";
import type { EnvInputVar } from "@panel/shared";
import { db } from "../../db/client";
import { envGroups, envVars, envVersions, projectEnvFiles, projectEnvGroups } from "../../db/schema";
import { decrypt, encrypt } from "../../lib/crypto";
import { ulid } from "../../lib/ids";
import { MIN_SECRET_MASK_LEN } from "../deploy/log";

export interface PlainVar {
  key: string;
  value: string;
  isSecret: boolean;
}

/** `file`: a managed env file of the project; absent or "" = the main .env. */
export type EnvScope = { projectId: string; file?: string } | { envGroupId: string };

const scopeWhere = (s: EnvScope) =>
  "projectId" in s
    ? and(eq(envVars.projectId, s.projectId), eq(envVars.file, s.file ?? ""), isNull(envVars.envGroupId))
    : and(eq(envVars.envGroupId, s.envGroupId), isNull(envVars.projectId));

export const versionWhere = (s: EnvScope) =>
  "projectId" in s
    ? and(eq(envVersions.projectId, s.projectId), eq(envVersions.file, s.file ?? ""))
    : eq(envVersions.envGroupId, s.envGroupId);

export function listVars(scope: EnvScope): (PlainVar & { updatedAt: Date })[] {
  return db
    .select()
    .from(envVars)
    .where(scopeWhere(scope))
    .orderBy(asc(envVars.key))
    .all()
    .map((r) => ({ key: r.key, value: decrypt(r.valueEnc), isSecret: r.isSecret, updatedAt: r.updatedAt }));
}

export interface ChangeSummary {
  added: string[];
  changed: string[];
  removed: string[];
}

export function diffVars(before: PlainVar[], after: PlainVar[]): ChangeSummary {
  const b = new Map(before.map((v) => [v.key, v]));
  const a = new Map(after.map((v) => [v.key, v]));
  return {
    added: [...a.keys()].filter((k) => !b.has(k)),
    changed: [...a.keys()].filter((k) => b.has(k) && (b.get(k)!.value !== a.get(k)!.value || b.get(k)!.isSecret !== a.get(k)!.isSecret)),
    removed: [...b.keys()].filter((k) => !a.has(k)),
  };
}

export function attachedGroupIds(projectId: string): string[] {
  return db
    .select({ id: projectEnvGroups.envGroupId })
    .from(projectEnvGroups)
    .where(eq(projectEnvGroups.projectId, projectId))
    .orderBy(asc(projectEnvGroups.position))
    .all()
    .map((r) => r.id);
}

/**
 * Replace all vars of a scope (and, for projects, the attached groups) and record a version snapshot.
 * Returns the new version id, or null when nothing changed.
 */
export function replaceVars(scope: EnvScope, vars: EnvInputVar[], groupIds?: string[]): { versionId: string | null; summary: ChangeSummary } {
  return db.transaction((tx) => {
    const before = listVars(scope);
    const summary = diffVars(before, vars);
    const isProject = "projectId" in scope;
    const file = isProject ? (scope.file ?? "") : "";
    if (file) groupIds = undefined; // groups belong to the main .env
    const prevGroups = isProject && !file ? attachedGroupIds(scope.projectId) : [];
    const groupsChanged = isProject && groupIds !== undefined && groupIds.join(",") !== prevGroups.join(",");

    if (!summary.added.length && !summary.changed.length && !summary.removed.length && !groupsChanged) {
      return { versionId: null, summary };
    }

    const now = new Date();
    const prevByKey = new Map(before.map((v) => [v.key, v]));
    tx.delete(envVars).where(scopeWhere(scope)).run();
    for (const v of vars) {
      const prev = prevByKey.get(v.key);
      const unchanged = prev && prev.value === v.value && prev.isSecret === v.isSecret;
      tx.insert(envVars)
        .values({
          id: ulid(),
          projectId: isProject ? scope.projectId : null,
          envGroupId: isProject ? null : scope.envGroupId,
          file,
          key: v.key,
          valueEnc: encrypt(v.value),
          isSecret: v.isSecret,
          updatedAt: unchanged ? prev.updatedAt : now,
        })
        .run();
    }

    if (isProject && groupIds !== undefined) {
      tx.delete(projectEnvGroups).where(eq(projectEnvGroups.projectId, scope.projectId)).run();
      groupIds.forEach((envGroupId, position) =>
        tx.insert(projectEnvGroups).values({ projectId: scope.projectId, envGroupId, position }).run(),
      );
    }
    if (!isProject) tx.update(envGroups).set({ updatedAt: now }).where(eq(envGroups.id, scope.envGroupId)).run();

    const versionId = recordVersion(scope, vars, isProject ? (groupIds ?? prevGroups) : [], summary);
    return { versionId, summary };
  });
}

function recordVersion(scope: EnvScope, vars: PlainVar[], groups: string[], summary: ChangeSummary): string {
  const isProject = "projectId" in scope;
  const last = db.select({ v: max(envVersions.version) }).from(envVersions).where(versionWhere(scope)).get()?.v ?? 0;
  const id = ulid();
  db.insert(envVersions)
    .values({
      id,
      projectId: isProject ? scope.projectId : null,
      envGroupId: isProject ? null : scope.envGroupId,
      file: isProject ? (scope.file ?? "") : "",
      version: last + 1,
      snapshotEnc: encrypt(JSON.stringify({ vars, groups })),
      changeSummary: summary,
    })
    .run();
  return id;
}

export function latestVersionId(projectId: string): string | null {
  return (
    db
      .select({ id: envVersions.id })
      .from(envVersions)
      .where(versionWhere({ projectId }))
      .orderBy(desc(envVersions.version))
      .get()?.id ?? null
  );
}

export interface ResolvedEnv {
  vars: Record<string, string>;
  secretKeys: string[];
  /** Values that must be masked in logs, those of the managed env files included. */
  secrets: string[];
}

/** Values of every managed env file, by path. Never merged into the main .env. */
export function resolveEnvFiles(projectId: string): Record<string, { vars: Record<string, string>; secretKeys: string[] }> {
  const rows = db.select({ path: projectEnvFiles.path }).from(projectEnvFiles).where(eq(projectEnvFiles.projectId, projectId)).all();
  return Object.fromEntries(
    rows.map(({ path }) => {
      const list = listVars({ projectId, file: path });
      return [path, { vars: Object.fromEntries(list.map((v) => [v.key, v.value])), secretKeys: list.filter((v) => v.isSecret).map((v) => v.key) }];
    }),
  );
}

/** Main .env: groups (in attach order) then project vars; project wins on conflicts. */
export function resolveEnv(projectId: string): ResolvedEnv {
  const vars: Record<string, string> = {};
  const secretKeys = new Set<string>();
  const apply = (list: PlainVar[]) => {
    for (const v of list) {
      vars[v.key] = v.value;
      if (v.isSecret) secretKeys.add(v.key);
      else secretKeys.delete(v.key);
    }
  };
  for (const gid of attachedGroupIds(projectId)) apply(listVars({ envGroupId: gid }));
  apply(listVars({ projectId }));
  const keys = [...secretKeys];
  const secrets = [
    ...keys.map((k) => vars[k]!),
    ...Object.values(resolveEnvFiles(projectId)).flatMap((f) => f.secretKeys.map((k) => f.vars[k]!)),
  ];
  return { vars, secretKeys: keys, secrets: [...new Set(secrets)].filter((v) => v.length >= MIN_SECRET_MASK_LEN) };
}
