import type Docker from "dockerode";
import { nodes } from "../nodes/registry";

export const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
export const COMPOSE_SERVICE_LABEL = "com.docker.compose.service";
export const SYSTEM_LABEL = "panel.managed";

/** dockerode client of a node (shorthand for nodes.docker). */
export const dockerOf = (serverId: string): Docker => nodes.docker(serverId);

const cache = new Map<string, { at: number; data: Docker.ContainerInfo[] }>();

/** All containers on a node (running or not), cached per node for 2s to keep list endpoints cheap. */
export async function listAllContainers(serverId: string, fresh = false): Promise<Docker.ContainerInfo[]> {
  const hit = cache.get(serverId);
  if (!fresh && hit && Date.now() - hit.at < 2000) return hit.data;
  const data = await dockerOf(serverId).listContainers({ all: true });
  cache.set(serverId, { at: Date.now(), data });
  return data;
}

/** Drop the container list cache of one node (or of all nodes). */
export function invalidateContainerCache(serverId?: string) {
  if (serverId === undefined) cache.clear();
  else cache.delete(serverId);
}

export function containersOfProject(all: Docker.ContainerInfo[], slug: string) {
  return all.filter((c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === slug);
}

export async function imageExists(serverId: string, ref: string): Promise<boolean> {
  try {
    await dockerOf(serverId).getImage(ref).inspect();
    return true;
  } catch {
    return false;
  }
}

/** Docker multiplexes stdout/stderr for non-TTY containers with 8-byte frame headers. */
export function demuxDockerLogs(buf: Buffer): { stream: "out" | "err"; text: string }[] {
  const out: { stream: "out" | "err"; text: string }[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const type = buf[i];
    const len = buf.readUInt32BE(i + 4);
    if (type !== 1 && type !== 2) {
      // Not multiplexed (TTY container): return as-is.
      return [{ stream: "out", text: buf.toString("utf8") }];
    }
    out.push({ stream: type === 2 ? "err" : "out", text: buf.subarray(i + 8, i + 8 + len).toString("utf8") });
    i += 8 + len;
  }
  return out;
}

export async function containerLogTail(serverId: string, id: string, tail = 30): Promise<string[]> {
  const c = dockerOf(serverId).getContainer(id);
  const info = await c.inspect();
  const raw = (await c.logs({ stdout: true, stderr: true, tail, follow: false })) as unknown as Buffer;
  const chunks = info.Config.Tty ? [{ stream: "out" as const, text: raw.toString("utf8") }] : demuxDockerLogs(raw);
  return chunks.flatMap((c) => c.text.split("\n")).filter((l) => l.trim());
}

export function isDockerAvailable(serverId: string): Promise<boolean> {
  return dockerOf(serverId)
    .ping()
    .then(() => true)
    .catch(() => false);
}
