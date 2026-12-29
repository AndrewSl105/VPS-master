import path from "node:path";
import { CommandError, type RunResult } from "../../lib/exec";
import { insideRepo, projectPaths } from "../../lib/paths";
import { nodes } from "../../nodes/registry";
import type { NodeExecOptions } from "../../nodes/types";

export interface ComposeProjectRef {
  slug: string;
  /** Node the project runs on; compose runs there, with paths on that node. */
  serverId: string;
  rootDir: string;
  composePath: string;
}

export interface ComposeService {
  image?: string;
  build?: unknown;
  restart?: string;
  healthcheck?: { disable?: boolean };
  deploy?: { replicas?: number };
  ports?: { target?: number; published?: string | number }[];
  expose?: (string | number)[];
  networks?: Record<string, unknown> | null;
}

/** Paths of a project's compose files on its node. */
export function composeLocation(p: ComposeProjectRef) {
  const { repo, override } = projectPaths(nodes.get(p.serverId), p.slug);
  const composeFile = insideRepo(repo, p.rootDir, p.composePath);
  const projectDir = path.posix.dirname(composeFile);
  return { repo, composeFile, projectDir, envFile: path.posix.join(projectDir, ".env"), override };
}

/** Base `docker compose` args for a project; adds the panel override file when it exists. */
export async function composeArgs(p: ComposeProjectRef, withOverride = true): Promise<string[]> {
  const loc = composeLocation(p);
  const args = ["compose", "-p", p.slug, "--project-directory", loc.projectDir, "-f", loc.composeFile];
  if (withOverride && (await nodes.get(p.serverId).fs.exists(loc.override))) args.push("-f", loc.override);
  return args;
}

/**
 * Compose must never see the panel's own environment (shell env beats .env in compose precedence).
 * Transports always run commands with a clean env; these are the only extra variables.
 */
export const COMPOSE_ENV = { DOCKER_CLI_HINTS: "false", COMPOSE_ANSI: "never" };

function failIfNonZero(args: string[], res: RunResult): RunResult {
  if (res.code === 0) return res;
  const detail = (res.stderr || res.stdout).trim().split("\n").slice(-5).join("\n");
  const why = res.aborted ? "cancelled" : res.timedOut ? "timed out" : `exit code ${res.code}`;
  throw new CommandError(`docker ${args[0] ?? ""} failed (${why})${detail ? `: ${detail}` : ""}`, res);
}

/** `docker compose …` on the project's node; throws CommandError on a non-zero exit. */
export async function compose(p: ComposeProjectRef, args: string[], opts: NodeExecOptions = {}, withOverride = true) {
  const full = [...(await composeArgs(p, withOverride)), ...args];
  const res = await nodes.get(p.serverId).exec("docker", full, {
    timeoutMs: 60 * 60_000,
    ...opts,
    env: { ...COMPOSE_ENV, ...opts.env },
  });
  return failIfNonZero(full, res);
}

export async function composeConfig(p: ComposeProjectRef, interpolate = true): Promise<Record<string, ComposeService>> {
  const args = ["config", "--format", "json"];
  if (!interpolate) args.push("--no-interpolate");
  const res = await compose(p, args, { timeoutMs: 60_000, keepBytes: 4 * 1024 * 1024 }, false);
  const parsed = JSON.parse(res.stdout) as { services?: Record<string, ComposeService> };
  return parsed.services ?? {};
}

export async function composeServiceNames(p: ComposeProjectRef): Promise<string[]> {
  const res = await nodes.get(p.serverId).exec("docker", [...(await composeArgs(p, false)), "config", "--services", "--no-interpolate"], {
    timeoutMs: 60_000,
    env: COMPOSE_ENV,
  });
  if (res.code !== 0) throw new Error((res.stderr || res.stdout).trim().split("\n").slice(-3).join(" "));
  return res.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
}

/**
 * Override that pins built services to their per-commit snapshot tags, and attaches services that
 * have a domain to the project's own proxy network `proxyNetwork` (keeping their existing networks).
 */
export async function writeOverride(
  p: ComposeProjectRef,
  imageTags: Record<string, string>,
  proxied: { service: string; alias: string; networks: string[] }[] = [],
  proxyNetwork?: string,
) {
  const { override } = composeLocation(p);
  const services: Record<string, Record<string, unknown>> = {};
  for (const [svc, image] of Object.entries(imageTags)) services[svc] = { image, pull_policy: "never" };
  if (proxied.length && !proxyNetwork) throw new Error("writeOverride: proxied services need a proxy network");
  for (const x of proxied) {
    const nets: Record<string, unknown> = Object.fromEntries((x.networks.length ? x.networks : ["default"]).map((n) => [n, {}]));
    nets[proxyNetwork!] = { aliases: [x.alias] };
    services[x.service] = { ...(services[x.service] ?? {}), networks: nets };
  }
  const doc: Record<string, unknown> = { services };
  if (proxied.length) doc.networks = { [proxyNetwork!]: { external: true, name: proxyNetwork } };
  // JSON is valid YAML.
  await nodes.get(p.serverId).fs.writeFile(override, JSON.stringify(doc, null, 2), 0o600);
}

export async function removeOverride(p: ComposeProjectRef) {
  await nodes.get(p.serverId).fs.rm(composeLocation(p).override);
}
