import fs from "node:fs";
import path from "node:path";
import { config } from "../config";

// ── Panel side (this machine) ──
// Deploy logs and SSH known_hosts are written by the panel, so they always live in its DATA_DIR.
export const panelProjectsRoot = path.join(config.DATA_DIR, "projects");
export const sshDir = path.join(config.DATA_DIR, "ssh");

export function panelProjectPaths(slug: string) {
  const base = path.join(panelProjectsRoot, slug);
  return { base, logs: path.join(base, "logs") };
}

/**
 * Bare git cache of a project deployed to a remote node. Fetching happens on the panel, so deploy keys
 * and the GitHub token never reach a node. (Local projects keep their working copy in the project dir.)
 */
export const gitCacheDir = (slug: string) => path.join(config.DATA_DIR, "git", slug);

// ── Node side ──
// Files compose reads must be on the node that runs compose (the Docker daemon resolves relative bind
// mounts and build contexts on its own host). For `local`, dataDir = /var/lib/panel, which is mounted
// at the same path on host and in the panel container, so these are the pre-0.11 paths unchanged.
export function projectPaths(node: { dataDir: string }, slug: string) {
  const base = path.posix.join(node.dataDir, "projects", slug);
  return {
    base,
    repo: path.posix.join(base, "repo"),
    override: path.posix.join(base, "compose.panel.yml"),
  };
}

export function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Resolve a repo-relative path and make sure it cannot escape the repo. */
export function insideRepo(repoDir: string, ...rel: string[]): string {
  const p = path.posix.resolve(repoDir, ...rel);
  if (p !== repoDir && !p.startsWith(repoDir + "/")) throw new Error("Path escapes repository");
  return p;
}
