import { spawn } from "node:child_process";
import { fileExistsAt, listFilesAt, readFileAt } from "../git/git";
import type { NodeTransport } from "../../nodes/types";

/** Files extracted by the previous deploy, relative to the repo dir. */
export const MANIFEST = ".panel-manifest";

/** Pure: tracked files of the previous deploy that the new commit no longer has. */
export function staleFiles(previous: string[], next: string[]): string[] {
  const keep = new Set(next);
  return previous.filter((f) => !keep.has(f)).sort();
}

/** A repo path we are willing to delete: relative, no "..", no control characters (newline-separated list). */
export function isSafeRepoPath(p: string): boolean {
  if (!p || p.startsWith("/") || /[\0\n\r]/.test(p)) return false;
  return !p.split("/").some((seg) => seg === ".." || seg === "." || seg === "");
}

/**
 * Deletes the listed files (stdin, one per line) inside the current directory, skipping any path whose
 * parent directory resolves elsewhere (a symlink left in the tree must not redirect a delete).
 */
const DELETE_SCRIPT = `root=$(pwd -P)
while IFS= read -r f; do
  [ -n "$f" ] || continue
  d=$(dirname -- "$f")
  real=$(cd -- "$d" 2>/dev/null && pwd -P) || continue
  if [ "$d" = "." ]; then want="$root"; else want="$root/$d"; fi
  [ "$real" = "$want" ] || { echo "skipped (parent is a symlink): $f" >&2; continue; }
  rm -f -- "$f"
done`;

export interface SyncResult {
  files: number;
  removed: number;
}

/**
 * Put the tree of `sha` into `repoDir` on the node without touching anything git doesn't track
 * (bind-mounted ./data, uploads…):
 *  1. refuse submodules / Git LFS (not supported in v1);
 *  2. delete files the previous deploy extracted that the new commit dropped;
 *  3. stream `git archive` into `tar -x` on the node;
 *  4. write the new manifest atomically.
 */
export async function syncTree(opts: {
  node: NodeTransport;
  gitDir: string;
  sha: string;
  repoDir: string;
  signal?: AbortSignal;
  log?: (text: string) => void;
}): Promise<SyncResult> {
  const { node, gitDir, sha, repoDir, signal, log } = opts;

  if (await fileExistsAt(gitDir, sha, ".gitmodules")) {
    throw new Error("The repository uses git submodules, which deploys to remote servers don't support yet. Vendor them into the repository, or deploy to the local server.");
  }
  if (await fileExistsAt(gitDir, sha, ".gitattributes")) {
    const attrs = await readFileAt(gitDir, sha, ".gitattributes");
    if (/filter=lfs/.test(attrs)) {
      throw new Error("The repository uses Git LFS, which deploys to remote servers don't support yet. Commit the files directly, or deploy to the local server.");
    }
  }

  const next = await listFilesAt(gitDir, sha);
  const unsafe = next.find((f) => !isSafeRepoPath(f));
  if (unsafe) throw new Error(`Unsupported file name in the repository: ${JSON.stringify(unsafe)}`);

  await node.fs.mkdirp(repoDir, 0o755);
  const manifestPath = `${repoDir}/${MANIFEST}`;
  let previous: string[] = [];
  if (await node.fs.exists(manifestPath)) {
    try {
      previous = (JSON.parse((await node.fs.readFile(manifestPath)).toString("utf8")) as { files?: string[] }).files ?? [];
    } catch {
      log?.("Previous manifest unreadable; not removing any files this time");
    }
  }

  const stale = staleFiles(previous, next).filter(isSafeRepoPath);
  if (stale.length) {
    const r = await node.exec("sh", ["-c", DELETE_SCRIPT], { cwd: repoDir, input: stale.join("\n") + "\n", signal });
    if (r.code !== 0) throw new Error(`Removing deleted files failed: ${r.stderr.trim()}`);
    for (const l of r.stderr.split("\n").filter(Boolean)) log?.(l);
    log?.(`Removed ${stale.length} file(s) deleted in git`);
  }

  // git archive → tar on the node. Untracked files are never part of the stream, so they stay.
  const child = spawn("git", ["-C", gitDir, "archive", "--format=tar", sha], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME ?? "/root", LANG: "C.UTF-8" },
  });
  let gitErr = "";
  child.stderr.on("data", (d: Buffer) => (gitErr += d.toString()));
  const onAbort = () => child.kill("SIGTERM");
  signal?.addEventListener("abort", onAbort, { once: true });
  const gitDone = new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1)));
  try {
    await node.fs.extractTar(repoDir, child.stdout);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  const code = await gitDone;
  if (code !== 0) throw new Error(`git archive failed: ${gitErr.trim() || `exit code ${code}`}`);

  await node.fs.writeFile(manifestPath, JSON.stringify({ sha, files: next }), 0o600);
  return { files: next.length, removed: stale.length };
}
