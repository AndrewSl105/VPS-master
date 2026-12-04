import Docker from "dockerode";

export const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });

export const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
export const COMPOSE_SERVICE_LABEL = "com.docker.compose.service";
export const SYSTEM_LABEL = "panel.managed";

let cache: { at: number; data: Docker.ContainerInfo[] } | null = null;

/** All containers (running or not), cached for 2s to keep list endpoints cheap. */
export async function listAllContainers(fresh = false): Promise<Docker.ContainerInfo[]> {
  if (!fresh && cache && Date.now() - cache.at < 2000) return cache.data;
  const data = await docker.listContainers({ all: true });
  cache = { at: Date.now(), data };
  return data;
}

export function invalidateContainerCache() {
  cache = null;
}

export function containersOfProject(all: Docker.ContainerInfo[], slug: string) {
  return all.filter((c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === slug);
}

export async function imageExists(ref: string): Promise<boolean> {
  try {
    await docker.getImage(ref).inspect();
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

export async function containerLogTail(id: string, tail = 30): Promise<string[]> {
  const c = docker.getContainer(id);
  const info = await c.inspect();
  const raw = (await c.logs({ stdout: true, stderr: true, tail, follow: false })) as unknown as Buffer;
  const chunks = info.Config.Tty ? [{ stream: "out" as const, text: raw.toString("utf8") }] : demuxDockerLogs(raw);
  return chunks.flatMap((c) => c.text.split("\n")).filter((l) => l.trim());
}

export function isDockerAvailable(): Promise<boolean> {
  return docker
    .ping()
    .then(() => true)
    .catch(() => false);
}
