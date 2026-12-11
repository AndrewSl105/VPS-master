import type { NodeExecOptions } from "./types";
import type { RunResult } from "../lib/exec";

/**
 * Shell implementation of NodeFs.removeFiles for transports that run commands (local, SSH). Paths come
 * on stdin, one per line; the agent does the same natively.
 */
const DELETE_SCRIPT = `root=$(pwd -P)
n=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  d=$(dirname -- "$f")
  real=$(cd -- "$d" 2>/dev/null && pwd -P) || continue
  if [ "$d" = "." ]; then want="$root"; else want="$root/$d"; fi
  if [ "$real" != "$want" ]; then echo "skipped:$f" >&2; continue; fi
  if [ -e "$f" ] || [ -L "$f" ]; then [ -d "$f" ] && [ ! -L "$f" ] && continue; rm -f -- "$f" && n=$((n+1)); fi
done
echo "removed:$n"`;

export async function removeFilesViaShell(
  exec: (cmd: string, args: string[], opts: NodeExecOptions) => Promise<RunResult>,
  dir: string,
  files: string[],
): Promise<{ removed: number; skipped: string[] }> {
  if (!files.length) return { removed: 0, skipped: [] };
  const r = await exec("sh", ["-c", DELETE_SCRIPT], { cwd: dir, input: files.join("\n") + "\n" });
  if (r.code !== 0) throw new Error(`Removing deleted files failed: ${r.stderr.trim()}`);
  const removed = Number(/removed:(\d+)/.exec(r.stdout)?.[1] ?? 0);
  const skipped = r.stderr
    .split("\n")
    .filter((l) => l.startsWith("skipped:"))
    .map((l) => l.slice("skipped:".length));
  return { removed, skipped };
}
