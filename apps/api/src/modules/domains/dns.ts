import fs from "node:fs";
import path from "node:path";
import { Resolver } from "node:dns/promises";
import type { DnsCheckResult } from "@panel/shared";
import { config } from "../../config";
import { db } from "../../db/client";
import { servers } from "../../db/schema";
import { LOCAL_SERVER_ID, nodes } from "../../nodes/registry";
import { getPublicIp } from "../overview/routes";

export interface DnsResolverLike {
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
}

/** Public resolvers, not the container's resolver/cache: we want what Let's Encrypt will see. */
function publicResolver(): DnsResolverLike {
  const r = new Resolver({ timeout: 3000, tries: 2 });
  r.setServers(["1.1.1.1", "8.8.8.8"]);
  return r;
}

let resolverFactory: () => DnsResolverLike = publicResolver;
/** Tests inject a fake resolver. */
export function setDnsResolverForTests(r: DnsResolverLike | null) {
  resolverFactory = r ? () => r : publicResolver;
}

const NO_RECORD = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN", "ENONAME"]);

async function lookup(fn: () => Promise<string[]>): Promise<string[] | Error> {
  try {
    return (await fn()).map((a) => a.toLowerCase());
  } catch (err) {
    const code = (err as { code?: string }).code ?? "";
    return NO_RECORD.has(code) ? [] : (err as Error);
  }
}

// ───────────── Server's public addresses ─────────────

/** RFC 5952 text form of a 32-hex-digit IPv6 address (as in /proc/net/if_inet6). */
export function formatIpv6(hex: string): string {
  const groups = hex.match(/.{4}/g)!.map((g) => parseInt(g, 16).toString(16));
  let best = { start: -1, len: 0 };
  for (let i = 0; i < 8; ) {
    if (groups[i] !== "0") {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === "0") j++;
    if (j - i > best.len && j - i > 1) best = { start: i, len: j - i };
    i = j;
  }
  if (best.start < 0) return groups.join(":");
  const head = groups.slice(0, best.start).join(":");
  const tail = groups.slice(best.start + best.len).join(":");
  return `${head}::${tail}`;
}

function readFirst(paths: string[]): string {
  for (const p of paths) {
    try {
      return fs.readFileSync(p, "utf8");
    } catch {
      /* next */
    }
  }
  return "";
}

/** First global, non-ULA IPv6 in /proc/net/if_inet6 text. */
export function parsePublicIpv6(text: string): string | null {
  for (const line of text.split("\n")) {
    const [addr, , , scope, , iface] = line.trim().split(/\s+/);
    if (!addr || addr.length !== 32 || scope !== "00") continue; // 00 = global scope
    if (/^f[cd]/i.test(addr) || /^(lo|docker|br-|veth)/.test(iface ?? "")) continue;
    return formatIpv6(addr.toLowerCase());
  }
  return null;
}

/** First global, non-ULA IPv6 of the host (PID 1's network namespace). */
export function hostPublicIpv6(procRoot = config.HOST_PROC): string | null {
  if (process.env.PUBLIC_IPV6 !== undefined) return process.env.PUBLIC_IPV6 || null;
  return parsePublicIpv6(readFirst([path.join(procRoot, "1/net/if_inet6"), "/proc/net/if_inet6"]));
}

const PRIVATE_V4 = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

/** First public IPv4 from /proc/net/fib_trie text (LOCAL /32 entries). */
export function parsePublicIpv4(text: string): string | null {
  const lines = text.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]!.includes("/32 host LOCAL")) continue;
    const ip = /\|--\s+(\d+\.\d+\.\d+\.\d+)/.exec(lines[i - 1]!)?.[1];
    if (ip && !PRIVATE_V4.test(ip)) return ip;
  }
  return null;
}

/** First public IPv4 assigned to the host (PID 1's namespace), from /proc/net/fib_trie LOCAL /32 entries. */
export function hostPublicIpv4(procRoot = config.HOST_PROC): string | null {
  return parsePublicIpv4(readFirst([path.join(procRoot, "1/net/fib_trie"), "/proc/net/fib_trie"]));
}

/** Public addresses from a node's own interfaces (host network namespace), read through its transport. */
export async function detectHostIps(serverId: string): Promise<{ ipv4: string | null; ipv6: string | null }> {
  const node = nodes.get(serverId);
  const first = async (paths: string[]) => {
    for (const p of paths) {
      const text = await node.readHostFile(p).catch(() => null);
      if (text) return text;
    }
    return "";
  };
  return {
    ipv4: parsePublicIpv4(await first(["/proc/1/net/fib_trie", "/proc/net/fib_trie"])),
    ipv6: parsePublicIpv6(await first(["/proc/1/net/if_inet6", "/proc/net/if_inet6"])),
  };
}

/**
 * Public addresses of a server, i.e. what its domains' DNS records must point to.
 * Local: PUBLIC_IPV4 env → the panel domain's A record (NAT/floating IPs) → the host's interfaces.
 * Other nodes: the addresses stored on the server (detected at onboarding, editable).
 */
export async function serverIps(serverId: string = LOCAL_SERVER_ID): Promise<{ ipv4: string | null; ipv6: string | null }> {
  if (serverId === LOCAL_SERVER_ID) {
    const ipv4 = process.env.PUBLIC_IPV4 || (await getPublicIp()) || (await detectHostIps(serverId)).ipv4;
    const ipv6 = process.env.PUBLIC_IPV6 !== undefined ? process.env.PUBLIC_IPV6 || null : (await detectHostIps(serverId)).ipv6;
    return { ipv4, ipv6 };
  }
  const s = nodes.server(serverId);
  return { ipv4: s.publicIpv4, ipv6: s.publicIpv6 };
}

/** Name of a server of this panel that owns one of these addresses (by its stored public IPs). */
export function serverWithIp(ips: string[]): string | null {
  if (!ips.length) return null;
  try {
    const rows = db.select({ name: servers.name, v4: servers.publicIpv4, v6: servers.publicIpv6 }).from(servers).all();
    return rows.find((s) => ips.some((ip) => ip === s.v4 || ip === s.v6?.toLowerCase()))?.name ?? null;
  } catch {
    return null; // only a hint for the message; never let it break the check
  }
}

// ───────────── Check ─────────────

/**
 * Is `hostname` ready for a certificate on this server? A must contain our IPv4; if any AAAA exists it
 * must be our IPv6 (Let's Encrypt prefers IPv6 — a stale AAAA makes validation fail).
 */
export async function checkDns(
  hostname: string,
  expected?: { ipv4: string | null; ipv6: string | null },
  resolver: DnsResolverLike = resolverFactory(),
): Promise<DnsCheckResult> {
  const exp = expected ?? (await serverIps());
  const [a, aaaa] = await Promise.all([lookup(() => resolver.resolve4(hostname)), lookup(() => resolver.resolve6(hostname))]);
  const required: DnsCheckResult["required"] = [];
  if (exp.ipv4) required.push({ type: "A", name: hostname, value: exp.ipv4 });
  if (exp.ipv6) required.push({ type: "AAAA", name: hostname, value: exp.ipv6, optional: true });
  const base = { hostname, expected: exp, required, checkedAt: new Date().toISOString() };

  if (a instanceof Error && aaaa instanceof Error) {
    return { ...base, ok: false, code: "lookup_failed", a: [], aaaa: [], message: `DNS lookup failed (${a.message}). Try again in a minute.` };
  }
  const A = a instanceof Error ? [] : a;
  const AAAA = aaaa instanceof Error ? [] : aaaa;
  const r = { ...base, a: A, aaaa: AAAA };
  const want4 = exp.ipv4 ?? "this server's IPv4";

  if (!A.length && !AAAA.length) {
    return { ...r, ok: false, code: "missing", message: `No DNS record yet. Create an A record ${hostname} → ${want4}.` };
  }
  if (!A.length) {
    const v6ok = !!exp.ipv6 && AAAA.includes(exp.ipv6);
    return {
      ...r,
      ok: v6ok,
      code: "only_aaaa",
      message: v6ok
        ? `Only an AAAA record exists (it points here). IPv4-only visitors can't reach it — add A ${hostname} → ${want4}.`
        : `Only an AAAA record exists (${AAAA.join(", ")}) and it doesn't point to this server. Create A ${hostname} → ${want4}${exp.ipv6 ? ` and fix AAAA → ${exp.ipv6} (or remove it)` : " and remove the AAAA record"}.`,
    };
  }
  if (!exp.ipv4 || !A.includes(exp.ipv4)) {
    const other = serverWithIp(A);
    if (other) {
      return {
        ...r,
        ok: false,
        code: "wrong_ip",
        message: `A record points to ${A.join(", ")}: that is the server "${other}" in this panel, but this domain's project runs on another server. Point it to ${want4}.`,
      };
    }
    return {
      ...r,
      ok: false,
      code: "wrong_ip",
      message: `A record points to another IP: ${A.join(", ")} (expected ${want4}). If a CDN/proxy is enabled for this record (e.g. Cloudflare's orange cloud), switch it to "DNS only".`,
    };
  }
  if (AAAA.length && !(exp.ipv6 && AAAA.includes(exp.ipv6))) {
    return {
      ...r,
      ok: false,
      code: "aaaa_mismatch",
      message: `A is correct, but AAAA points elsewhere (${AAAA.join(", ")}). Let's Encrypt prefers IPv6, so validation would fail — ${exp.ipv6 ? `point AAAA to ${exp.ipv6} or remove it` : "remove the AAAA record (this server has no public IPv6)"}.`,
    };
  }
  return { ...r, ok: true, code: "ok", message: `Points to this server (${[...A, ...AAAA].join(", ")}).` };
}
