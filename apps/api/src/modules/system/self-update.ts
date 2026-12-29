import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Docker from "dockerode";
import type { PanelUpdateStatus } from "@panel/shared";
import { config } from "../../config";
import { dockerOf } from "../../lib/docker";
import { HttpError } from "../../lib/errors";
import { LOCAL_SERVER_ID } from "../../nodes/registry";

/**
 * "Update the panel" button: git pull + rebuild + recreate, exactly what `sudo ./install.sh --update`
 * does on the host. The panel can't do that from inside its own container (it gets recreated midway),
 * so it starts a one-shot sibling container that enters the host's namespaces (nsenter -t 1) and runs
 * install.sh there as root. That container is independent of the panel's, so it outlives the restart.
 * The panel already holds the Docker socket (root on the host), so this adds no new privilege.
 */

export const UPDATER_NAME = "panel-self-update";
export const UPDATER_IMAGE = "alpine:3.20";
const LOG = "self-update.log";
const STATE = "self-update.json";
const EXIT = "self-update.exit";
const SAFE_PATH = /^\/[A-Za-z0-9._\-/]+$/;

/** Runs on the host (bash, as root): install.sh --update, its output and exit code into the data dir. */
export const UPDATE_SCRIPT = [
  "set -u",
  'repo="$1"; data="$2"',
  `log="$data/${LOG}"`,
  `{ echo "== $(date -u +%FT%TZ) install.sh --update in $repo"; bash "$repo/install.sh" --update; } >"$log" 2>&1`,
  `echo $? >"$data/${EXIT}"`,
].join("\n");

/** The command of the updater container: enter PID 1's namespaces (the host), then run the script. */
export function updaterCmd(repoDir: string, dataDir: string): string[] {
  return [
    "nsenter",
    "-t",
    "1",
    "-m",
    "-u",
    "-i",
    "-n",
    "-p",
    "--",
    "/bin/bash",
    "-c",
    UPDATE_SCRIPT,
    "self-update",
    repoDir,
    dataDir,
  ];
}

/** Pure: the checkout's branch and commit from its .git directory (no git binary needed). */
export function readGitHead(gitDir: string): { branch: string | null; commit: string | null } {
  try {
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (!head.startsWith("ref: ")) return { branch: null, commit: head.slice(0, 7) || null };
    const ref = head.slice(5);
    const branch = ref.replace(/^refs\/heads\//, "");
    const loose = path.join(gitDir, ref);
    if (fs.existsSync(loose)) return { branch, commit: fs.readFileSync(loose, "utf8").trim().slice(0, 7) };
    const packed = path.join(gitDir, "packed-refs");
    const line = fs.existsSync(packed)
      ? fs
          .readFileSync(packed, "utf8")
          .split("\n")
          .find((l) => l.endsWith(` ${ref}`))
      : undefined;
    return { branch, commit: line ? line.slice(0, 7) : null };
  } catch {
    return { branch: null, commit: null };
  }
}

/** Where the panel's checkout is on the host: the compose working dir of the panel's own container. */
async function findRepoDir(docker: Docker): Promise<{ repoDir: string | null; reason: string | null }> {
  let info: Docker.ContainerInspectInfo | null = null;
  for (const ref of [os.hostname(), "panel"]) {
    info = await docker
      .getContainer(ref)
      .inspect()
      .catch(() => null);
    if (info) break;
  }
  if (!info)
    return {
      repoDir: null,
      reason: "The panel's own container was not found (is the panel running in Docker?)",
    };
  const dir = info.Config.Labels?.["com.docker.compose.project.working_dir"];
  if (!dir)
    return {
      repoDir: null,
      reason: "The panel was not started with docker compose (install.sh): update it on the server",
    };
  if (!SAFE_PATH.test(dir)) return { repoDir: null, reason: `Unsupported checkout path: ${dir}` };
  const onHost = path.join(config.HOST_ROOT, dir);
  if (!fs.existsSync(path.join(onHost, "install.sh")))
    return { repoDir: null, reason: `install.sh not found in ${dir}` };
  if (!fs.existsSync(path.join(onHost, ".git")))
    return { repoDir: null, reason: `${dir} is not a git checkout: there is nothing to pull` };
  return { repoDir: dir, reason: null };
}

const dataFile = (name: string) => path.join(config.DATA_DIR, name);
const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
};

/** Last lines of a log, so a long build doesn't flood the page. */
export function tail(text: string, lines = 80): string {
  const all = text.split("\n");
  return all.slice(Math.max(0, all.length - lines)).join("\n");
}

async function updaterRunning(docker: Docker): Promise<boolean> {
  const info = await docker
    .getContainer(UPDATER_NAME)
    .inspect()
    .catch(() => null);
  return !!info?.State?.Running;
}

export async function updateStatus(): Promise<PanelUpdateStatus> {
  let docker: Docker | null = null;
  try {
    docker = dockerOf(LOCAL_SERVER_ID);
  } catch {
    docker = null;
  }
  const found = docker
    ? await findRepoDir(docker).catch((e: Error) => ({ repoDir: null, reason: e.message }))
    : { repoDir: null, reason: "Docker is not reachable" };
  const git = found.repoDir
    ? readGitHead(path.join(config.HOST_ROOT, found.repoDir, ".git"))
    : { branch: null, commit: null };
  const running = docker ? await updaterRunning(docker).catch(() => false) : false;
  const state = readJson<{ startedAt: string; fromCommit: string | null }>(dataFile(STATE));
  let last: PanelUpdateStatus["last"] = null;
  if (state) {
    const exitText = fs.existsSync(dataFile(EXIT)) ? fs.readFileSync(dataFile(EXIT), "utf8").trim() : "";
    const exitCode = exitText === "" ? null : Number(exitText);
    const finishedAt = exitCode === null ? null : fs.statSync(dataFile(EXIT)).mtime.toISOString();
    const log = fs.existsSync(dataFile(LOG)) ? tail(fs.readFileSync(dataFile(LOG), "utf8")) : "";
    last = {
      startedAt: state.startedAt,
      finishedAt,
      exitCode: Number.isNaN(exitCode) ? null : exitCode,
      fromCommit: state.fromCommit,
      log,
    };
  }
  return {
    running,
    version: config.PANEL_VERSION,
    commit: git.commit,
    branch: git.branch,
    repoDir: found.repoDir,
    available: !!found.repoDir && !running,
    unavailableReason: running ? "An update is already running" : found.reason,
    last,
  };
}

async function ensureImage(docker: Docker, ref: string) {
  if (
    await docker
      .getImage(ref)
      .inspect()
      .then(
        () => true,
        () => false,
      )
  )
    return;
  await new Promise<void>((resolve, reject) => {
    docker.pull(ref, (err: Error | null, stream: NodeJS.ReadableStream) => {
      if (err) return reject(new HttpError(502, "pull_failed", `Could not pull ${ref}: ${err.message}`));
      docker.modem.followProgress(stream, (e: Error | null) =>
        e ? reject(new HttpError(502, "pull_failed", e.message)) : resolve(),
      );
    });
  });
}

/** Starts the update. Returns right away; the panel restarts when install.sh recreates it. */
export async function startUpdate(): Promise<PanelUpdateStatus> {
  const docker = dockerOf(LOCAL_SERVER_ID);
  if (await updaterRunning(docker))
    throw new HttpError(409, "update_running", "An update is already running");
  const { repoDir, reason } = await findRepoDir(docker);
  if (!repoDir)
    throw new HttpError(409, "update_unavailable", reason ?? "The panel can't update itself here");
  const git = readGitHead(path.join(config.HOST_ROOT, repoDir, ".git"));

  // A finished updater from last time (it is kept until the next run, not auto-removed, so a crash is visible).
  await docker
    .getContainer(UPDATER_NAME)
    .remove({ force: false })
    .catch(() => undefined);
  for (const f of [LOG, EXIT]) fs.rmSync(dataFile(f), { force: true });
  fs.writeFileSync(
    dataFile(STATE),
    JSON.stringify({ startedAt: new Date().toISOString(), fromCommit: git.commit }),
    { mode: 0o600 },
  );

  await ensureImage(docker, UPDATER_IMAGE);
  const c = await docker.createContainer({
    name: UPDATER_NAME,
    Image: UPDATER_IMAGE,
    Cmd: updaterCmd(repoDir, config.DATA_DIR),
    Labels: { "panel.managed": "system" },
    HostConfig: { Privileged: true, PidMode: "host", NetworkMode: "host", AutoRemove: false },
  });
  await c.start();
  return updateStatus();
}
