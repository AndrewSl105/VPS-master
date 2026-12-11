import fs from "node:fs";
import path from "node:path";
import { run, runOk, type RunOptions } from "../../lib/exec";
import { insideRepo, projectPaths } from "../../lib/paths";

export interface ComposeProjectRef {
  slug: string;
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

export function composeLocation(p: ComposeProjectRef) {
  const { repo, override } = projectPaths(p.slug);
  const composeFile = insideRepo(repo, p.rootDir, p.composePath);
  const projectDir = path.dirname(composeFile);
  return { repo, composeFile, projectDir, envFile: path.join(projectDir, ".env"), override };
}

/** Base `docker compose` args for a project; adds the panel override file when it exists. */
export function composeArgs(p: ComposeProjectRef, withOverride = true): string[] {
  const loc = composeLocation(p);
  const args = ["compose", "-p", p.slug, "--project-directory", loc.projectDir, "-f", loc.composeFile];
  if (withOverride && fs.existsSync(loc.override)) args.push("-f", loc.override);
  return args;
}

/** Compose must never see the panel's own environment (shell env beats .env in compose precedence). */
const composeEnv: RunOptions = { cleanEnv: true, env: { DOCKER_CLI_HINTS: "false", COMPOSE_ANSI: "never" } };

export function compose(p: ComposeProjectRef, args: string[], opts: RunOptions = {}, withOverride = true) {
  return runOk("docker", [...composeArgs(p, withOverride), ...args], {
    timeoutMs: 60 * 60_000,
    ...composeEnv,
    ...opts,
    env: { ...composeEnv.env, ...opts.env },
  });
}

export async function composeConfig(p: ComposeProjectRef, interpolate = true): Promise<Record<string, ComposeService>> {
  const args = ["config", "--format", "json"];
  if (!interpolate) args.push("--no-interpolate");
  const res = await compose(p, args, { timeoutMs: 60_000, keepBytes: 4 * 1024 * 1024 }, false);
  const parsed = JSON.parse(res.stdout) as { services?: Record<string, ComposeService> };
  return parsed.services ?? {};
}

export async function composeServiceNames(p: ComposeProjectRef): Promise<string[]> {
  const res = await run("docker", [...composeArgs(p, false), "config", "--services", "--no-interpolate"], {
    timeoutMs: 60_000,
    ...composeEnv,
  });
  if (res.code !== 0) throw new Error((res.stderr || res.stdout).trim().split("\n").slice(-3).join(" "));
  return res.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
}

/**
 * Override that pins built services to their per-commit snapshot tags, and attaches services that
 * have a domain to the project's own proxy network `proxyNetwork` (keeping their existing networks).
 */
export function writeOverride(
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
  fs.writeFileSync(override, JSON.stringify(doc, null, 2), { mode: 0o600 });
}

export function removeOverride(p: ComposeProjectRef) {
  fs.rmSync(composeLocation(p).override, { force: true });
}
