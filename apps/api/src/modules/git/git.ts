import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decrypt } from "../../lib/crypto";
import { run, runOk, type RunOptions } from "../../lib/exec";
import { ensureDir, sshDir } from "../../lib/paths";
import { getSecretSetting } from "../settings/service";

export interface GitAuthSource {
  repoUrl: string;
  authType: "public" | "deploy_key" | "github_token";
  deployKeyPrivateEnc: string | null;
}

/**
 * Builds env for git commands. Deploy keys are written to a private temp file for the duration of
 * the operation; tokens are passed via GIT_CONFIG_* env (never in argv or .git/config).
 * Call cleanup() when done.
 */
export function gitAuth(src: GitAuthSource): { env: NodeJS.ProcessEnv; secrets: string[]; cleanup: () => void } {
  ensureDir(sshDir);
  const knownHosts = path.join(sshDir, "known_hosts");
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${knownHosts} -o ConnectTimeout=15`,
  };
  const secrets: string[] = [];
  let cleanup = () => {};

  if (src.authType === "deploy_key") {
    if (!src.deployKeyPrivateEnc) throw new Error("Project has no deploy key");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "panel-key-"));
    const keyFile = path.join(dir, "id_ed25519");
    fs.writeFileSync(keyFile, decrypt(src.deployKeyPrivateEnc), { mode: 0o600 });
    env.GIT_SSH_COMMAND += ` -o IdentitiesOnly=yes -i ${keyFile}`;
    cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  } else if (src.authType === "github_token") {
    const token = getSecretSetting("github_token");
    if (!token) throw new Error("No GitHub token configured (Settings → GitHub)");
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
    secrets.push(token, basic);
  }
  return { env, secrets, cleanup };
}

/** Generate an ed25519 key pair with ssh-keygen (OpenSSH format, what GitHub expects). */
export async function generateDeployKey(comment: string): Promise<{ privateKey: string; publicKey: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "panel-keygen-"));
  try {
    const file = path.join(dir, "key");
    await runOk("ssh-keygen", ["-t", "ed25519", "-N", "", "-C", comment, "-f", file, "-q"], { cleanEnv: true });
    return { privateKey: fs.readFileSync(file, "utf8"), publicKey: fs.readFileSync(`${file}.pub`, "utf8").trim() };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export const git = (args: string[], opts: RunOptions = {}) =>
  runOk("git", args, { timeoutMs: 10 * 60_000, cleanEnv: true, ...opts });

/** Make sure `repoDir` is a git repo with `origin` = url (cached clone; no full re-clone each deploy). */
export async function ensureRepo(repoDir: string, url: string) {
  ensureDir(repoDir);
  if (!fs.existsSync(path.join(repoDir, ".git"))) {
    await git(["init", "-q", repoDir]);
    await git(["-C", repoDir, "remote", "add", "origin", url]);
  } else {
    await git(["-C", repoDir, "remote", "set-url", "origin", url]);
  }
}

/** Bare cache repo (no working tree) with `origin` = url. */
export async function ensureBareRepo(repoDir: string, url: string) {
  ensureDir(repoDir);
  if (!fs.existsSync(path.join(repoDir, "HEAD"))) {
    await git(["init", "-q", "--bare", repoDir]);
    await git(["-C", repoDir, "remote", "add", "origin", url]);
  } else {
    await git(["-C", repoDir, "remote", "set-url", "origin", url]);
  }
}

/** Tracked file paths at a commit (regular files and symlinks; no submodule entries). */
export async function listFilesAt(repoDir: string, sha: string): Promise<string[]> {
  const res = await git(["-C", repoDir, "ls-tree", "-r", "-z", "--full-tree", sha], { keepBytes: 64 * 1024 * 1024 });
  return res.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const [meta, file] = [entry.slice(0, entry.indexOf("\t")), entry.slice(entry.indexOf("\t") + 1)];
      return { type: meta.split(" ")[1], file };
    })
    .filter((e) => e.type === "blob")
    .map((e) => e.file);
}

export async function lsRemote(url: string, branch: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const res = await runOk("git", ["ls-remote", "--", url, `refs/heads/${branch}`], { env, timeoutMs: 60_000, cleanEnv: true });
  const sha = res.stdout.trim().split(/\s+/)[0];
  return sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

export async function fetchRef(repoDir: string, ref: string, opts: RunOptions) {
  await git(["-C", repoDir, "fetch", "--depth", "1", "--no-tags", "--force", "origin", ref], opts);
}

export async function hasCommit(repoDir: string, sha: string): Promise<boolean> {
  const res = await run("git", ["-C", repoDir, "cat-file", "-e", `${sha}^{commit}`], { cleanEnv: true });
  return res.code === 0;
}

export async function revParse(repoDir: string, ref: string): Promise<string> {
  return (await git(["-C", repoDir, "rev-parse", "--verify", `${ref}^{commit}`])).stdout.trim();
}

export async function checkout(repoDir: string, sha: string, opts: RunOptions = {}) {
  // No `git clean`: containers may keep data in untracked bind-mounted dirs inside the repo.
  await git(["-C", repoDir, "-c", "advice.detachedHead=false", "checkout", "--force", "--detach", sha], opts);
}

export async function commitInfo(repoDir: string, sha: string): Promise<{ message: string; author: string }> {
  const out = (await git(["-C", repoDir, "log", "-1", "--format=%s%x00%an", sha])).stdout.trim();
  const [message = "", author = ""] = out.split("\0");
  return { message: message.slice(0, 500), author: author.slice(0, 200) };
}

export async function fileExistsAt(repoDir: string, sha: string, relPath: string): Promise<boolean> {
  const p = path.posix.normalize(relPath).replace(/^\.\//, "");
  const res = await run("git", ["-C", repoDir, "cat-file", "-e", `${sha}:${p}`], { cleanEnv: true });
  return res.code === 0;
}

export async function readFileAt(repoDir: string, sha: string, relPath: string): Promise<string> {
  const p = path.posix.normalize(relPath).replace(/^\.\//, "");
  return (await git(["-C", repoDir, "show", `${sha}:${p}`], { keepBytes: 2 * 1024 * 1024 })).stdout;
}

export const shortSha = (sha: string) => sha.slice(0, 7);

export function randomSecret(bytes = 24): string {
  return crypto.randomBytes(bytes).toString("hex");
}
