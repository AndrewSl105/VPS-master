import dns from "node:dns/promises";
import os from "node:os";
import { asc } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { OverviewResponse } from "@panel/shared";
import { db } from "../../db/client";
import { projects } from "../../db/schema";
import { LOCAL_SERVER_ID, nodes } from "../../nodes/registry";
import { hostSamplers } from "../host/sampler";
import { openAlerts } from "../metrics/store";
import { projectDtos } from "../projects/service";

let publicIp: { value: string | null; at: number } = { value: null, at: 0 };
/** Our public IP = what the panel domain resolves to (no third-party IP lookup services). */
export async function getPublicIp(): Promise<string | null> {
  if (Date.now() - publicIp.at < 10 * 60_000) return publicIp.value;
  const domain = process.env.PANEL_DOMAIN;
  let value: string | null = null;
  if (domain) value = await dns.lookup(domain, { family: 4 }).then((r) => r.address).catch(() => null);
  publicIp = { value, at: Date.now() };
  return value;
}

/** Host facts of a server. CPU/RAM/uptime come from the panel's own OS, so this is for the local node. */
export async function serverInfo(serverId: string = LOCAL_SERVER_ID): Promise<Omit<OverviewResponse["server"], "publicIp">> {
  const node = nodes.get(serverId);
  const read = (p: string) => node.readHostFile(p).catch(() => null);
  const osRelease = (await read("/etc/os-release")) ?? "";
  const pretty = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(osRelease)?.[1] ?? os.type();
  return {
    hostname: (await read("/etc/hostname"))?.trim() || os.hostname(),
    os: pretty,
    cpuCores: os.cpus().length,
    memTotal: os.totalmem(),
    uptimeSec: Math.floor(os.uptime()),
  };
}

const EMPTY_KPI = {
  cpu: { pct: 0, load: [0, 0, 0] as [number, number, number], spark: [] },
  mem: { used: 0, cached: 0, total: os.totalmem(), swapUsed: 0, spark: [] },
  disk: { used: 0, total: 1, dockerUsed: null, spark: [] },
  net: { rxBps: 0, txBps: 0, rxSpark: [], txSpark: [] },
};

export async function overviewRoutes(app: FastifyInstance) {
  app.get("/overview", async (): Promise<OverviewResponse> => {
    const rows = db.select().from(projects).orderBy(asc(projects.name)).all();
    const [list, ip, info] = await Promise.all([projectDtos(rows), getPublicIp(), serverInfo(LOCAL_SERVER_ID)]);
    return {
      mock: false,
      server: { ...info, publicIp: ip },
      kpi: hostSamplers.kpi(LOCAL_SERVER_ID) ?? EMPTY_KPI,
      alerts: openAlerts(),
      projects: list.map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        serverId: p.serverId,
        health: p.health,
        servicesRunning: p.servicesRunning,
        servicesTotal: p.servicesTotal,
        branch: p.branch,
        shortSha: p.shortSha,
        lastDeployAt: p.lastDeployAt,
        cpuPct: p.cpuPct,
        cpuSpark: p.cpuSpark,
      })),
    };
  });
}
