import fs from "node:fs";
import path from "node:path";
import type Docker from "dockerode";
import type { ExposureReport, ExposureWarning, PortDto } from "@panel/shared";
import { config } from "../../config";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL, SYSTEM_LABEL } from "../../lib/docker";

/** public = reachable on every interface (0.0.0.0 / ::); local = loopback; internal = not published. */
export function portExposure(ip: string | null | undefined, publicPort: number | null | undefined): PortDto["exposure"] {
  if (!publicPort) return "internal";
  const v = (ip ?? "").trim();
  if (v === "127.0.0.1" || v === "::1" || v.startsWith("127.")) return "local";
  return "public"; // "", 0.0.0.0, ::, or a specific (non-loopback) address
}

/** Ports that should practically never face the internet directly. */
export const RISKY_PORTS: Record<number, { what: string; severity: ExposureWarning["severity"] }> = {
  2375: { what: "Docker API (unencrypted — full root access)", severity: "critical" },
  2376: { what: "Docker API", severity: "critical" },
  2019: { what: "Caddy admin API", severity: "critical" },
  5432: { what: "PostgreSQL", severity: "critical" },
  3306: { what: "MySQL / MariaDB", severity: "critical" },
  6379: { what: "Redis", severity: "critical" },
  27017: { what: "MongoDB", severity: "critical" },
  11211: { what: "Memcached", severity: "critical" },
  9200: { what: "Elasticsearch / OpenSearch", severity: "critical" },
  5984: { what: "CouchDB", severity: "critical" },
  9000: { what: "MinIO S3 API (or another admin service)", severity: "warning" },
  9001: { what: "MinIO console", severity: "critical" },
  5672: { what: "RabbitMQ", severity: "warning" },
  15672: { what: "RabbitMQ management", severity: "critical" },
  9092: { what: "Kafka", severity: "critical" },
  8086: { what: "InfluxDB", severity: "warning" },
  7474: { what: "Neo4j browser", severity: "warning" },
};

/**
 * Risky ports published on all interfaces. Note: Docker writes its own iptables rules, so ports published
 * as 0.0.0.0 are reachable even when ufw denies them.
 */
export function exposureWarnings(containers: Docker.ContainerInfo[], domainServices: Set<string> = new Set()): ExposureWarning[] {
  const out: ExposureWarning[] = [];
  for (const c of containers) {
    if (c.State !== "running" || c.Labels?.[SYSTEM_LABEL] === "system") continue;
    const project = c.Labels?.[COMPOSE_PROJECT_LABEL] ?? null;
    const service = c.Labels?.[COMPOSE_SERVICE_LABEL] ?? null;
    const seen = new Set<string>();
    for (const p of c.Ports ?? []) {
      if (portExposure(p.IP, p.PublicPort) !== "public") continue;
      const key = `${p.PublicPort}/${p.PrivatePort}`;
      if (seen.has(key)) continue; // IPv4 + IPv6 entries
      seen.add(key);
      const risky = RISKY_PORTS[p.PrivatePort] ?? RISKY_PORTS[p.PublicPort!];
      const hasDomain = !!project && !!service && domainServices.has(`${project}/${service}`);
      if (!risky && !hasDomain) continue;
      const bind = `"127.0.0.1:${p.PublicPort}:${p.PrivatePort}"`;
      out.push({
        severity: risky?.severity ?? "warning",
        containerId: c.Id,
        containerName: (c.Names?.[0] ?? c.Id).replace(/^\//, ""),
        project,
        service,
        hostIp: p.IP || "0.0.0.0",
        publicPort: p.PublicPort!,
        privatePort: p.PrivatePort,
        what: risky ? `${risky.what} is open to the internet` : "Reachable directly on a public port, bypassing the domain (HTTPS, auth, limits)",
        advice: hasDomain
          ? `This service already has a domain: remove the "ports" entry, or bind it to localhost with ${bind}.`
          : `Bind it to localhost in the compose file with ${bind}, or remove the "ports" entry if nothing outside the server needs it.`,
      });
    }
  }
  const rank = { critical: 0, warning: 1 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || a.publicPort - b.publicPort);
}

function readHost(rel: string): string | null {
  try {
    return fs.readFileSync(path.join(config.HOST_ROOT, rel), "utf8");
  } catch {
    return null;
  }
}

/** ufw state from the host's config files (read-only mount). */
export function ufwStatus(): ExposureReport["ufw"] {
  const conf = readHost("etc/ufw/ufw.conf");
  if (conf === null) return { available: false, enabled: null, rules: null, note: "ufw is not installed." };
  const enabled = /^\s*ENABLED\s*=\s*yes/im.test(conf);
  const rules = (readHost("etc/ufw/user.rules") ?? "").split("\n").filter((l) => l.startsWith("### tuple")).length;
  return {
    available: true,
    enabled,
    rules,
    note: enabled
      ? "ufw is on, but Docker-published ports bypass ufw rules — bind them to 127.0.0.1 instead."
      : "ufw is installed but off. Even when on, Docker-published ports bypass it — bind them to 127.0.0.1.",
  };
}
