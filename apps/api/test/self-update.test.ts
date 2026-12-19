import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readGitHead, tail, UPDATE_SCRIPT, updaterCmd } from "../src/modules/system/self-update";

function gitDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-"));
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), content);
  }
  return dir;
}

describe("readGitHead", () => {
  const sha = "0f4aa1069757e0428ce83e5f2f1ea6c5f1676103";
  it("reads a branch from a loose ref", () => {
    expect(readGitHead(gitDir({ HEAD: "ref: refs/heads/main\n", "refs/heads/main": `${sha}\n` }))).toEqual({
      branch: "main",
      commit: "0f4aa10",
    });
  });
  it("reads a branch from packed-refs", () => {
    expect(
      readGitHead(
        gitDir({ HEAD: "ref: refs/heads/main\n", "packed-refs": `# pack-refs\n${sha} refs/heads/main\n` }),
      ),
    ).toEqual({ branch: "main", commit: "0f4aa10" });
  });
  it("handles a detached HEAD and a missing checkout", () => {
    expect(readGitHead(gitDir({ HEAD: `${sha}\n` }))).toEqual({ branch: null, commit: "0f4aa10" });
    expect(readGitHead("/nonexistent/.git")).toEqual({ branch: null, commit: null });
  });
});

describe("updater container", () => {
  it("enters the host's namespaces and passes paths as arguments, never inside the script", () => {
    const cmd = updaterCmd("/opt/panel", "/var/lib/panel");
    expect(cmd.slice(0, 9)).toEqual(["nsenter", "-t", "1", "-m", "-u", "-i", "-n", "-p", "--"]);
    expect(cmd.slice(-3)).toEqual(["self-update", "/opt/panel", "/var/lib/panel"]);
    expect(UPDATE_SCRIPT).not.toContain("/opt/panel");
    expect(UPDATE_SCRIPT).toContain('bash "$repo/install.sh" --update');
    expect(UPDATE_SCRIPT).toMatch(/echo \$\? >"\$data\/self-update\.exit"/);
  });
  it("keeps only the end of a long log", () => {
    const long = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    const t = tail(long, 80).split("\n");
    expect(t).toHaveLength(80);
    expect(t.at(-1)).toBe("line 499");
  });
});
