import crypto from "node:crypto";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { ENV_KEY_RE, parseDotenv, type EnvFileDto, type EnvFileImportResult, type EnvInputVar } from "@panel/shared";
import { db } from "../../db/client";
import { envVars, envVersions, projectEnvFiles } from "../../db/schema";
import { HttpError } from "../../lib/errors";
import { ulid } from "../../lib/ids";
import { gitCacheDir } from "../../lib/paths";
import { nodes } from "../../nodes/registry";
import type { NodeTransport } from "../../nodes/types";
import { COMPOSE_ENV, composeArgs, composeLocation } from "../deploy/compose";
import { fileExistsAt } from "../git/git";
import { currentLive, latestDeployment, type ProjectRow } from "../projects/service";
import { listVars, replaceVars } from "./service";

/*
 * Env files besides the main .env that the compose file names in `env_file`. The panel writes only the
 * files that were imported (or created) here. Values never appear in errors: Compose quotes the
 * offending text in its own messages, so those are reduced to the file and the line.
 */

const MAX_VARS = 1000;
const MAX_VALUE = 64 * 1024;
const TIMEOUT_MS = 60_000;
const KEEP_BYTES = 16 * 1024 * 1024;

export const contentHash = (data: string | Buffer) => crypto.createHash("sha256").update(data).digest("hex");

type FileRow = typeof projectEnvFiles.$inferSelect;
const rowWhere = (projectId: string, file: string) => and(eq(projectEnvFiles.projectId, projectId), eq(projectEnvFiles.path, file));

export function managedFiles(projectId: string): FileRow[] {
  return db.select().from(projectEnvFiles).where(eq(projectEnvFiles.projectId, projectId)).orderBy(asc(projectEnvFiles.path)).all();
}

export function managedFile(projectId: string, file: string): FileRow {
  const row = db.select().from(projectEnvFiles).where(rowWhere(projectId, file)).get();
  if (!row) throw new HttpError(404, "not_found", `${file} is not managed by the panel`);
  return row;
}

export function setContentHash(projectId: string, file: string, hash: string | null) {
  db.update(projectEnvFiles).set({ contentHash: hash }).where(rowWhere(projectId, file)).run();
}

/** Forget a file with its values and history. The file on the server stays as it is. */
export function unmanageFile(projectId: string, file: string) {
  managedFile(projectId, file);
  db.transaction((tx) => {
    tx.delete(envVars).where(and(eq(envVars.projectId, projectId), eq(envVars.file, file))).run();
    tx.delete(envVersions).where(and(eq(envVersions.projectId, projectId), eq(envVersions.file, file))).run();
    tx.delete(projectEnvFiles).where(rowWhere(projectId, file)).run();
  });
}

// ───────────── Compose ─────────────

interface EnvFileEntry {
  path: string;
  required?: boolean;
  format?: string;
}
export interface ConfigDoc {
  services?: Record<string, { env_file?: string | (string | EnvFileEntry)[] | null; environment?: Record<string, string | null> | null }>;
}

/** What went wrong, without any text that may come from an env file. */
export function safeComposeError(stderr: string, repo: string): string {
  if (/unknown flag/i.test(stderr)) return "Docker Compose on this server is too old to list env files. Update the docker-compose-plugin package";
  const bad = /failed to read (.+?): line (\d+)/i.exec(stderr);
  // For an unclosed quote Compose names the line where the value ends.
  if (bad) return `${path.posix.relative(repo, bad[1]!)} is not valid near line ${bad[2]}`;
  const missing = /required variable ([A-Za-z_][A-Za-z0-9_]*) is missing a value/i.exec(stderr);
  if (missing) return `The compose file needs ${missing[1]}, which is not set in .env on the server`;
  return "Docker Compose could not read this project's configuration";
}

async function composeJson(node: NodeTransport, repo: string, args: string[], input?: string): Promise<ConfigDoc> {
  const res = await node.exec("docker", args, { env: COMPOSE_ENV, timeoutMs: TIMEOUT_MS, keepBytes: KEEP_BYTES, input });
  if (res.code !== 0) throw new HttpError(422, "compose", safeComposeError(res.stderr, repo));
  try {
    return JSON.parse(res.stdout) as ConfigDoc;
  } catch {
    // JSON.parse quotes the text it failed on.
    throw new HttpError(422, "compose", "Docker Compose returned an answer the panel could not read");
  }
}

interface Discovered {
  path: string;
  required: boolean;
  raw: boolean;
  outside: boolean;
  services: string[];
  /** For each service: the files Compose reads before this one (their variables can be used in it). */
  preceding: string[][];
}

async function discover(project: ProjectRow): Promise<Discovered[]> {
  const node = nodes.get(project.serverId);
  const loc = composeLocation(project);
  if (!(await node.fs.exists(loc.composeFile))) {
    throw new HttpError(409, "not_deployed", "The project's files are not on the server yet. Deploy it once first");
  }
  const args = [...(await composeArgs(project, false)), "--profile", "*", "config", "--no-env-resolution", "--format", "json"];
  return envFilesOf(await composeJson(node, loc.repo, args), loc);
}

/** Every env file of a `compose config` document except the main .env. */
export function envFilesOf(doc: ConfigDoc, loc: { repo: string; projectDir: string; envFile: string }): Discovered[] {
  const found = new Map<string, Discovered>();
  for (const [service, s] of Object.entries(doc.services ?? {})) {
    const before: string[] = [];
    // Depending on its version, Compose prints an entry as an object or as a plain path.
    for (const entry of [s.env_file ?? []].flat()) {
      const e: EnvFileEntry = typeof entry === "string" ? { path: entry } : entry;
      const abs = path.posix.resolve(loc.projectDir, e.path);
      if (abs !== loc.envFile) {
        const outside = !abs.startsWith(loc.repo + "/");
        const rel = outside ? abs : path.posix.relative(loc.repo, abs);
        const f = found.get(rel) ?? { path: rel, required: false, raw: false, outside, services: [], preceding: [] };
        f.required ||= e.required !== false;
        f.raw ||= !!e.format;
        f.services.push(service);
        f.preceding.push([...before]);
        found.set(rel, f);
      }
      before.push(abs);
    }
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Git repository on the panel and the commit whose files are on the server. */
async function isTracked(project: ProjectRow, file: string): Promise<boolean> {
  const sha = (currentLive(project.id) ?? latestDeployment(project.id))?.commitSha;
  if (!sha) return false;
  const gitDir = nodes.get(project.serverId).kind === "local" ? composeLocation(project).repo : gitCacheDir(project.slug);
  return fileExistsAt(gitDir, sha, file);
}

async function blockedReason(project: ProjectRow, f: Discovered): Promise<string | null> {
  if (f.outside) return "Outside the project's repository folder";
  if (f.raw) return "Uses the raw env file format, which the panel can't write";
  if (await isTracked(project, f.path)) return "Part of the git repository: change it there";
  return null;
}

const varCount = (projectId: string, file: string) => listVars({ projectId, file }).length;

/** Managed files only, from the database: works with the server offline. */
export function listManaged(projectId: string): EnvFileDto[] {
  return managedFiles(projectId).map((r) => ({
    path: r.path,
    managed: true,
    state: "unknown",
    varCount: varCount(projectId, r.path),
    required: false,
    services: [],
    blocked: null,
  }));
}

/** Files named by the compose file on the server, plus managed ones it no longer names. */
export async function scanFiles(project: ProjectRow): Promise<EnvFileDto[]> {
  const node = nodes.get(project.serverId);
  const { repo } = composeLocation(project);
  const rows = new Map(managedFiles(project.id).map((r) => [r.path, r]));
  const found = await discover(project);
  for (const p of rows.keys()) {
    if (!found.some((f) => f.path === p)) found.push({ path: p, required: false, raw: false, outside: false, services: [], preceding: [] });
  }
  return Promise.all(
    found.map(async (f): Promise<EnvFileDto> => {
      const row = rows.get(f.path);
      const abs = path.posix.join(repo, f.path);
      const exists = !f.outside && (await node.fs.exists(abs));
      const changed = row && exists ? contentHash(await node.fs.readFile(abs)) !== row.contentHash : false;
      return {
        path: f.path,
        managed: !!row,
        state: f.outside ? "unknown" : !exists ? "missing" : changed ? "changed" : "present",
        varCount: row ? varCount(project.id, f.path) : null,
        required: f.required,
        services: f.services,
        blocked: row ? null : await blockedReason(project, f),
      };
    }),
  );
}

async function importable(project: ProjectRow, file: string): Promise<Discovered> {
  // Only paths the compose file names: this must not become a way to read any file on the server.
  const f = (await discover(project)).find((x) => x.path === file);
  if (!f) throw new HttpError(404, "not_found", `The compose file does not use ${file}`);
  const blocked = await blockedReason(project, f);
  if (blocked) throw new HttpError(409, "blocked", `${file}: ${blocked}`);
  return f;
}

/**
 * The values containers receive from an env file now. Compose itself reads it, since it expands $VAR
 * from .env and from the files listed before it; our own parser only tells which values that changed.
 */
async function effectiveVars(node: NodeTransport, project: ProjectRow, f: Discovered, text: string) {
  const loc = composeLocation(project);
  const abs = path.posix.join(loc.repo, f.path);
  const contexts = [[], ...f.preceding].map((files) => [...new Set(files)].filter((p) => p !== abs));
  const services = Object.fromEntries(
    contexts.map((files, i) => [`s${i}`, { image: "scratch", env_file: [...files.map((p) => ({ path: p, required: false })), { path: abs }] }]),
  );
  const doc = await composeJson(
    node,
    loc.repo,
    ["compose", "-p", project.slug, "--project-directory", loc.projectDir, "-f", "-", "config", "--format", "json"],
    JSON.stringify({ services }),
  );
  // `config` prints $ as $$ so that its output is a valid compose file.
  const envs = contexts.map((_, i) =>
    Object.fromEntries(Object.entries(doc.services?.[`s${i}`]?.environment ?? {}).map(([k, v]) => [k, v === null ? null : v.replaceAll("$$", "$")])),
  );
  const keys = Object.keys(envs[0]!);
  const refuse = (why: string, names: string[]) => {
    if (names.length) throw new HttpError(422, "unsupported", `${f.path} was not imported. ${why}: ${names.join(", ")}`);
  };

  const parsed = parseDotenv(text);
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const lost = parsed.errors.filter((e) => {
    const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=|$)/.exec(lines[e.line - 1] ?? "")?.[1];
    return !key || !keys.includes(key);
  });
  refuse("Lines without a value the panel can keep", lost.map((e) => `line ${e.line}`));
  refuse("Names the panel does not support", keys.filter((k) => !ENV_KEY_RE.test(k)));
  refuse("Variables without a value", keys.filter((k) => envs[0]![k] === null));
  refuse("Values longer than 64 KB", keys.filter((k) => envs[0]![k]!.length > MAX_VALUE));
  if (keys.length > MAX_VARS) refuse(`More than ${MAX_VARS} variables`, [String(keys.length)]);

  // Where every service agrees, that is the value; envs[0] (no other files) is only for the names.
  const perService = envs.slice(1);
  refuse("Values that differ between services, because they use variables of other env files", keys.filter((k) => new Set(perService.map((e) => e[k])).size > 1));

  const vars = keys.map((key) => ({ key, value: perService[0]![key]! }));
  const literal = new Map(parsed.entries.map((e) => [e.key, e.value]));
  return { vars, expanded: vars.filter((v) => literal.get(v.key) !== v.value).map((v) => v.key) };
}

/**
 * Copy a file's values into the panel and manage it from now on. Every new variable is stored as
 * secret. With values Compose expands, nothing is saved until `confirmHash` names the same content.
 */
export async function importFile(project: ProjectRow, file: string, confirmHash?: string): Promise<EnvFileImportResult & { versionId: string | null }> {
  const f = await importable(project, file);
  const node = nodes.get(project.serverId);
  const abs = path.posix.join(composeLocation(project).repo, file);
  if (!(await node.fs.exists(abs))) throw new HttpError(409, "missing", `${file} is not on the server`);
  const data = await node.fs.readFile(abs);
  const hash = contentHash(data);
  const { vars, expanded } = await effectiveVars(node, project, f, data.toString("utf8"));
  if (contentHash(await node.fs.readFile(abs)) !== hash) throw new HttpError(409, "changed", `${file} changed while it was read. Try again`);
  if (expanded.length && confirmHash !== hash) return { imported: false, count: vars.length, expanded, hash, versionId: null };

  const secret = new Map(listVars({ projectId: project.id, file }).map((v) => [v.key, v.isSecret]));
  const input: EnvInputVar[] = vars.map((v) => ({ ...v, isSecret: secret.get(v.key) ?? true }));
  const versionId = db.transaction(() => {
    const r = replaceVars({ projectId: project.id, file }, input);
    db.insert(projectEnvFiles)
      .values({ id: ulid(), projectId: project.id, path: file, contentHash: hash })
      .onConflictDoUpdate({ target: [projectEnvFiles.projectId, projectEnvFiles.path], set: { contentHash: hash } })
      .run();
    return r.versionId;
  });
  return { imported: true, count: vars.length, expanded, hash, versionId };
}

/** Start managing a file the compose file names but the server doesn't have. Written on the next deploy. */
export async function createFile(project: ProjectRow, file: string) {
  await importable(project, file);
  if (await nodes.get(project.serverId).fs.exists(path.posix.join(composeLocation(project).repo, file))) {
    throw new HttpError(409, "exists", `${file} is already on the server. Import it instead`);
  }
  db.insert(projectEnvFiles).values({ id: ulid(), projectId: project.id, path: file }).onConflictDoNothing().run();
}

/** The version now on the server may be overwritten by the next deploy; a later change stops it again. */
export async function acceptOverwrite(project: ProjectRow, file: string) {
  managedFile(project.id, file);
  const node = nodes.get(project.serverId);
  const abs = path.posix.join(composeLocation(project).repo, file);
  setContentHash(project.id, file, (await node.fs.exists(abs)) ? contentHash(await node.fs.readFile(abs)) : null);
}
