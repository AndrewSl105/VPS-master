import dns from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { asc } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { OverviewResponse } from "@panel/shared";
import { config } from "../../config";
import { db } from "../../db/client";
import { projects } from "../../db/schema";
import { hostSampler } from "../host/sampler";
import { openAlerts } from "../metrics/store";
import { projectDtos } from "../projects/service";

function readHostFile(rel: string): string | null {
  for (const base of [config.HOST_ROOT, "/"]) {
    try {
      return fs.readFileSync(path.join(base, rel), "utf8");
    } catch {
      /* try next */
    }
  }
  return null;
}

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

export function serverInfo(): Omit<OverviewResponse["server"], "publicIp"> {
  const osRelease = readHostFile("etc/os-release") ?? "";
  const pretty = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(osRelease)?.[1] ?? os.type();
  return {
    hostname: readHostFile("etc/hostname")?.trim() || os.hostname(),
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
    const [list, ip] = await Promise.all([projectDtos(rows), getPublicIp()]);
    return {
      mock: false,
      server: { ...serverInfo(), publicIp: ip },
      kpi: hostSampler.kpi() ?? EMPTY_KPI,
      alerts: openAlerts(),
      projects: list.map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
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
