import { demuxDockerLogs, dockerOf } from "../../lib/docker";
import { LOCAL_SERVER_ID } from "../../nodes/registry";

/** Caddy's container name: the panel's own stack on local, the node stack elsewhere. */
const caddyContainerOf = (serverId: string) => (serverId === LOCAL_SERVER_ID ? (process.env.CADDY_CONTAINER ?? "panel-caddy") : "panel-node-caddy");

/**
 * Not real failures: a config reload (e.g. adding another domain) cancels in-flight issuance and Caddy
 * retries right away; the cancelled order's leftovers then report "No such challenge".
 */
const TRANSIENT = /context canceled|No such challenge|deactivating authorization/i;

/** Turn an ACME/Let's Encrypt error into something a person can act on. */
export function humanizeAcmeError(raw: string): string {
  const e = raw.toLowerCase();
  if (e.includes("ratelimit") || e.includes("rate limit") || e.includes("too many")) {
    return "Let's Encrypt rate limit reached for this hostname. Caddy retries automatically later (usually within an hour).";
  }
  if (e.includes("nxdomain") || e.includes("no valid a records") || e.includes("dns problem")) {
    return "Let's Encrypt could not resolve the hostname. Check the A/AAAA records (and wait for DNS to propagate).";
  }
  if (e.includes("timeout") || e.includes("connection refused") || e.includes("connection reset")) {
    return "Let's Encrypt could not connect to this server on port 80/443. Check the firewall and that the DNS record points here.";
  }
  if (e.includes("caa")) return "A CAA DNS record forbids Let's Encrypt from issuing for this domain.";
  if (e.includes("unauthorized") || e.includes("invalid response") || e.includes("403") || e.includes("404")) {
    return "Validation request did not reach this server (another server or proxy answered). Check that DNS points here and no CDN proxy is in front.";
  }
  return `Certificate issuance failed: ${raw.slice(0, 200)}`;
}

/**
 * Latest certificate error per hostname from a node's Caddy JSON logs (last 6 h). Only errors newer than a
 * successful "certificate obtained" for the same hostname count.
 */
export async function caddyCertErrors(serverId: string): Promise<Map<string, { message: string; at: number }>> {
  let raw: Buffer;
  try {
    raw = (await dockerOf(serverId).getContainer(caddyContainerOf(serverId)).logs({
      stdout: true,
      stderr: true,
      since: Math.floor(Date.now() / 1000) - 6 * 3600,
      tail: 5000,
      follow: false,
    })) as unknown as Buffer;
  } catch {
    return new Map();
  }
  return parseCaddyCertErrors(demuxDockerLogs(raw).flatMap((c) => c.text.split("\n")));
}

/** Pure part of caddyCertErrors: Caddy JSON log lines → latest unresolved error per hostname. */
export function parseCaddyCertErrors(lines: string[]): Map<string, { message: string; at: number }> {
  const out = new Map<string, { message: string; at: number }>();
  const okAt = new Map<string, number>();
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    let j: { level?: string; msg?: string; identifier?: string; error?: string; ts?: number };
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const host = j.identifier;
    if (!host) continue;
    const at = (j.ts ?? 0) * 1000;
    if (j.msg === "certificate obtained successfully") okAt.set(host, at);
    else if (j.level === "error" && j.error && /certificate|obtain|challenge|acme/i.test(j.msg ?? "") && !TRANSIENT.test(j.error)) {
      out.set(host, { message: humanizeAcmeError(j.error), at });
    }
  }
  for (const [host, e] of out) if ((okAt.get(host) ?? 0) > e.at) out.delete(host);
  return out;
}
