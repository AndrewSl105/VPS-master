import fs from "node:fs";
import path from "node:path";
import { config } from "../config";

// /var/lib/panel is mounted at the same path on host and in the container, so relative bind
// mounts in user compose files resolve to the same place for the Docker daemon.
export const projectsRoot = path.join(config.DATA_DIR, "projects");
export const sshDir = path.join(config.DATA_DIR, "ssh");

export function projectPaths(slug: string) {
  const base = path.join(projectsRoot, slug);
  return {
    base,
    repo: path.join(base, "repo"),
    logs: path.join(base, "logs"),
    override: path.join(base, "compose.panel.yml"),
  };
}

export function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Resolve a repo-relative path and make sure it cannot escape the repo. */
export function insideRepo(repoDir: string, ...rel: string[]): string {
  const p = path.resolve(repoDir, ...rel);
  if (p !== repoDir && !p.startsWith(repoDir + path.sep)) throw new Error("Path escapes repository");
  return p;
}
