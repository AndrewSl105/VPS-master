import https from "node:https";
import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../../db/client";
import { domains } from "../../db/schema";
import { setAlert } from "../metrics/store";
import { caddyHostOf, certStatus, syncCaddy } from "./caddy";
import { caddyCertErrors } from "./certs";
import { checkDns, serverIps } from "./dns";
import { domainRows, refreshDomainDns } from "./service";
const DAY = 86_400_000;
const DOWN_AFTER = 3;
const CERT_WARN_DAYS = 14;

export interface ProbeResult {
  ok: boolean;
  status: number | null;
  ms: number;
  error: string | null;
  certExpiresAt: Date | null;
  certIssuer: string | null;
}

/** HTTPS GET through the node's Caddy with the real SNI/Host, validating the certificate. <500 counts as up. */
export function probeDomain(serverId: string, hostname: string, timeoutMs = 10_000): Promise<ProbeResult> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const req = https.request(
      { host: caddyHostOf(serverId), port: 443, servername: hostname, path: "/", method: "GET", headers: { host: hostname, "user-agent": "panel-monitor" }, timeout: timeoutMs },
      (res) => {
        const cert = (res.socket as import("node:tls").TLSSocket).getPeerCertificate?.();
        res.resume();
        const status = res.statusCode ?? 0;
        resolve({
          ok: status > 0 && status < 500,
          status,
          ms: Date.now() - t0,
          error: status >= 500 ? `HTTP ${status} (the service behind the domain is failing or down)` : null,
          certExpiresAt: cert?.valid_to ? new Date(cert.valid_to) : null,
          certIssuer: cert?.issuer ? [cert.issuer.O, cert.issuer.CN].filter(Boolean).join(" ") || null : null,
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`no response within ${Math.round(timeoutMs / 1000)}s`)));
    req.on("error", (e) => resolve({ ok: false, status: null, ms: Date.now() - t0, error: e.message, certExpiresAt: null, certIssuer: null }));
    req.end();
  });
}

const errorsCache = new Map<string, { at: number; map: Map<string, { message: string; at: number }> }>();
async function certErrors(serverId: string) {
  let hit = errorsCache.get(serverId);
  if (!hit || Date.now() - hit.at > 60_000) {
    hit = { at: Date.now(), map: await caddyCertErrors(serverId) };
    errorsCache.set(serverId, hit);
  }
  return hit.map;
}

/** Every minute: pending DNS → active; www checks; follow certificate issuance of routed domains. */
export async function dnsTick(log?: FastifyBaseLogger) {
  const sync = new Set<string>();
  for (const r of domainRows()) {
    const routed = r.status === "active" || r.status === "error";
    if (r.status === "pending_dns" || (routed && r.redirectWww && !r.wwwDnsOk)) {
      const { changed } = await refreshDomainDns(r).catch(() => ({ changed: false }));
      if (changed) sync.add(r.serverId);
    }
  }
  for (const serverId of sync) await syncCaddy(serverId, log, true);

  for (const r of domainRows()) {
    if ((r.status !== "active" && r.status !== "error") || r.certStatus === "issued") continue;
    const c = await certStatus(r.serverId, r.hostname);
    if (c.status === "issued") {
      db.update(domains)
        .set({ certStatus: "issued", certIssuer: c.issuer, certExpiresAt: c.expiresAt ? new Date(c.expiresAt) : null, certError: null, status: "active", statusMessage: null })
        .where(eq(domains.id, r.id))
        .run();
      log?.info({ hostname: r.hostname }, "certificate issued");
      continue;
    }
    const e = (await certErrors(r.serverId)).get(r.hostname);
    if (e) db.update(domains).set({ certStatus: "error", certError: e.message, status: "error", statusMessage: e.message }).where(eq(domains.id, r.id)).run();
  }
}

/** Every 5 minutes: availability, certificate expiry, DNS drift → domain fields + alerts. */
export async function healthTick() {
  for (const r of domainRows()) {
    if (r.status !== "active" && r.status !== "error") continue;
    const [probe, dns] = await Promise.all([probeDomain(r.serverId, r.hostname), serverIps(r.serverId).then((ips) => checkDns(r.hostname, ips))]);
    const failStreak = probe.ok ? 0 : r.failStreak + 1;
    const certValid = probe.status !== null && !!probe.certExpiresAt;
    db.update(domains)
      .set({
        lastCheckAt: new Date(),
        lastHttpStatus: probe.status,
        lastResponseMs: probe.ms,
        lastCheckError: probe.error,
        failStreak,
        dnsOk: dns.ok,
        dnsDetail: dns as unknown as Record<string, unknown>,
        dnsCheckedAt: new Date(),
        ...(certValid ? { certStatus: "issued" as const, certExpiresAt: probe.certExpiresAt, certIssuer: probe.certIssuer, certError: null } : {}),
      })
      .where(eq(domains.id, r.id))
      .run();

    setAlert("domain_down", r.hostname, failStreak >= DOWN_AFTER, failStreak);
    const expires = probe.certExpiresAt ?? r.certExpiresAt;
    const daysLeft = expires ? (expires.getTime() - Date.now()) / DAY : Infinity;
    setAlert("cert_expiring", r.hostname, daysLeft < CERT_WARN_DAYS, daysLeft);
    // Only a definite answer counts as drift; a failed lookup is not evidence.
    setAlert("domain_dns", r.hostname, !dns.ok && dns.code !== "lookup_failed", 0);
  }
}

export function startDomainMonitor(log: FastifyBaseLogger) {
  const safe = (fn: () => Promise<void>, what: string) => () => void fn().catch((err) => log.warn({ err }, `${what} failed`));
  setTimeout(safe(() => dnsTick(log), "domain DNS check"), 15_000).unref();
  setInterval(safe(() => dnsTick(log), "domain DNS check"), 60_000).unref();
  setTimeout(safe(healthTick, "domain health check"), 90_000).unref();
  setInterval(safe(healthTick, "domain health check"), 5 * 60_000).unref();
}
