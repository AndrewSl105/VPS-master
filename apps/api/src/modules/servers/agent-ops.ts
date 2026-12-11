import { eq } from "drizzle-orm";
import type { AgentInfo, DockerStatus } from "@panel/shared";
import { db } from "../../db/client";
import { servers } from "../../db/schema";
import { decrypt } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { agentHub } from "../../nodes/agent/hub";
import { LOCAL_SERVER_ID, nodes, type ServerRow } from "../../nodes/registry";
import { humanizeSshError, SshTransport } from "../../nodes/ssh";
import { AGENT_BIN, nodeInstallScript } from "../agents/install-script";
import { bundledAgentVersion } from "../agents/routes";
import { createJoinToken, panelPublicUrl } from "../agents/tokens";
import { nodeDirs } from "./stack";

const AGENT_CONNECT_TIMEOUT_MS = 120_000;

/** uname -m / GOARCH → the agent binary's arch suffix. */
export const agentArch = (arch: string | null) => (arch === "aarch64" || arch === "arm64" ? "arm64" : "amd64");

/**
 * Install (or reinstall) the agent on a server we can reach over SSH and wait until it connects:
 * a join token bound to this server, the node install script uploaded and run (idempotent: Docker and
 * the node stack are already there), then the agent's first connection.
 */
export async function installAgentOverSsh(t: SshTransport, serverId: string, onLine?: (line: string, stream: "out" | "err") => void) {
  const version = bundledAgentVersion();
  if (!version) throw new Error("This panel build has no agent binaries (build them with `pnpm agent:build`)");
  const panelUrl = panelPublicUrl();
  if (!/^https?:\/\/[A-Za-z0-9.\-:[\]]+$/.test(panelUrl)) throw new Error("Set PANEL_DOMAIN so the agent knows how to reach the panel");
  const { token } = createJoinToken(serverId, "install agent over SSH");
  const row = nodes.server(serverId);
  const script = `${nodeDirs(row.dataDir).stack}/install-agent.sh`;
  await t.fs.mkdirp(nodeDirs(row.dataDir).stack, 0o700);
  await t.fs.writeFile(script, nodeInstallScript(panelUrl, version), 0o700);
  const connected = agentHub.waitFor(serverId, AGENT_CONNECT_TIMEOUT_MS);
  connected.catch(() => {}); // awaited below; avoid an unhandled rejection if the install fails first
  const r = await t.exec("bash", [script, "--join", token, "--allow-busy-ports", "--allow-unsupported-os"], { onLine, timeoutMs: 30 * 60_000 });
  if (r.code !== 0) throw new Error(`Installing the agent failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")}`);
  await connected;
}

function sshTransportFor(row: ServerRow): SshTransport {
  if (!row.sshPrivateKeyEnc || !row.hostKeyFingerprint || !row.host || !row.username) {
    throw new HttpError(409, "no_ssh", "The panel has no SSH access to this server. Add it again with IP and password to use SSH.");
  }
  return new SshTransport({
    serverId: row.id,
    target: { host: row.host, port: row.port ?? 22, username: row.username, auth: { privateKey: decrypt(row.sshPrivateKeyEnc) }, hostKeyFingerprint: row.hostKeyFingerprint },
    useSudo: row.useSudo,
    dataDir: row.dataDir,
  });
}

/**
 * Switch how the panel reaches a server. Containers, files and Caddy are the same either way, so
 * projects keep running. ssh → agent keeps the panel's SSH key as a fallback; agent → ssh can also
 * remove the agent.
 */
export async function switchTransport(serverId: string, to: "ssh" | "agent", opts: { removeAgent?: boolean } = {}) {
  const row = nodes.server(serverId);
  if (row.id === LOCAL_SERVER_ID) throw new HttpError(400, "local", "The local server always uses the local transport");
  if (row.transport === to) return { changed: false };
  if (!row.dockerVersion) throw new HttpError(409, "server_not_ready", "Finish setting up the server first");

  if (to === "agent") {
    const t = nodes.get(serverId);
    if (!(t instanceof SshTransport)) throw new HttpError(409, "not_ssh", "Only a server reached over SSH can be switched to the agent");
    await installAgentOverSsh(t, serverId);
  } else {
    const t = sshTransportFor(row);
    try {
      const r = await t.execUser("true", []);
      if (r.code !== 0) throw new Error(`exit code ${r.code}`);
      if (opts.removeAgent) {
        await t.exec(AGENT_BIN, ["uninstall"], { timeoutMs: 60_000 }).catch(() => undefined);
      }
    } catch (err) {
      throw new HttpError(502, "ssh_failed", `SSH to the server doesn't work: ${humanizeSshError(err, { host: row.host!, port: row.port ?? 22, username: row.username! })}`);
    } finally {
      await t.close();
    }
    if (opts.removeAgent) {
      agentHub.disconnect(serverId);
      db.update(servers).set({ agentPublicKey: null, agentVersion: null }).where(eq(servers.id, serverId)).run();
    }
  }
  db.update(servers).set({ transport: to, updatedAt: new Date() }).where(eq(servers.id, serverId)).run();
  await nodes.reset(serverId);
  await nodes.check(serverId);
  return { changed: true };
}

/** Restart the Docker daemon on a server (not on the panel's own: the panel runs in Docker). */
export async function restartDocker(serverId: string): Promise<DockerStatus> {
  const row = nodes.server(serverId);
  if (row.transport === "local") throw new HttpError(400, "local", "Restart Docker on the panel's own server from a shell (the panel itself runs in Docker)");
  if (row.transport === "agent") {
    const s = agentHub.session(serverId);
    if (!s) throw new HttpError(503, "offline", "The agent is not connected");
    return s.rpc<DockerStatus>("docker.restart", {}, 3 * 60_000);
  }
  const r = await nodes.get(serverId).exec("systemctl", ["restart", "docker"], { timeoutMs: 3 * 60_000 });
  if (r.code !== 0) throw new HttpError(502, "failed", `systemctl restart docker failed: ${r.stderr.trim().slice(-300)}`);
  return { ok: true };
}

/** Self-update an agent to the version this panel bundles. */
export async function updateAgent(serverId: string) {
  const row = nodes.server(serverId);
  if (row.transport !== "agent") throw new HttpError(400, "not_agent", "This server doesn't use the agent");
  const s = agentHub.session(serverId);
  if (!s) throw new HttpError(503, "offline", "The agent is not connected");
  const version = bundledAgentVersion();
  if (!version) throw new HttpError(503, "no_agent", "This panel build has no agent binaries");
  const info = await s.rpc<AgentInfo>("agent.info", {}, 10_000);
  const url = panelPublicUrl();
  const arch = agentArch(info.arch);
  await s.rpc("agent.update", { version, binaryUrl: `${url}/node/agent/${version}/linux-${arch}`, sumsUrl: `${url}/node/agent/${version}/SHA256SUMS` }, 5 * 60_000);
  return { from: info.version, to: version };
}
