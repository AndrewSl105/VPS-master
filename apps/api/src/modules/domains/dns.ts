import fs from "node:fs";
import path from "node:path";
import { Resolver } from "node:dns/promises";
import type { DnsCheckResult } from "@panel/shared";
import { config } from "../../config";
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

/** First global, non-ULA IPv6 of the host (PID 1's network namespace). */
export function hostPublicIpv6(procRoot = config.HOST_PROC): string | null {
  if (process.env.PUBLIC_IPV6 !== undefined) return process.env.PUBLIC_IPV6 || null;
  let text = "";
  for (const p of [path.join(procRoot, "1/net/if_inet6"), "/proc/net/if_inet6"]) {
    try {
      text = fs.readFileSync(p, "utf8");
      break;
    } catch {
      /* next */
    }
  }
  for (const line of text.split("\n")) {
    const [addr, , , scope, , iface] = line.trim().split(/\s+/);
    if (!addr || addr.length !== 32 || scope !== "00") continue; // 00 = global scope
    if (/^f[cd]/i.test(addr) || /^(lo|docker|br-|veth)/.test(iface ?? "")) continue;
    return formatIpv6(addr.toLowerCase());
  }
  return null;
}

const PRIVATE_V4 = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

/** First public IPv4 assigned to the host (PID 1's namespace), from /proc/net/fib_trie LOCAL /32 entries. */
export function hostPublicIpv4(procRoot = config.HOST_PROC): string | null {
  let text = "";
  for (const p of [path.join(procRoot, "1/net/fib_trie"), "/proc/net/fib_trie"]) {
    try {
      text = fs.readFileSync(p, "utf8");
      break;
    } catch {
      /* next */
    }
  }
  const lines = text.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]!.includes("/32 host LOCAL")) continue;
    const ip = /\|--\s+(\d+\.\d+\.\d+\.\d+)/.exec(lines[i - 1]!)?.[1];
    if (ip && !PRIVATE_V4.test(ip)) return ip;
  }
  return null;
}

export async function serverIps(): Promise<{ ipv4: string | null; ipv6: string | null }> {
  // The panel domain's A record is the best signal (NAT/floating IPs); the host's own interfaces are the fallback.
  const ipv4 = process.env.PUBLIC_IPV4 || (await getPublicIp()) || hostPublicIpv4();
  return { ipv4, ipv6: hostPublicIpv6() };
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
