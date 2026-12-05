import { describe, expect, it } from "vitest";
import { humanizeAcmeError, parseCaddyCertErrors } from "../src/modules/domains/certs";

const line = (o: Record<string, unknown>) => JSON.stringify({ logger: "tls.obtain", ...o });

describe("Caddy certificate errors", () => {
  it("ignores cancellation caused by a config reload, then success", () => {
    // Real sequence seen in production when two domains were added 2 s apart.
    const m = parseCaddyCertErrors([
      line({ level: "error", ts: 1, identifier: "app.example.com", msg: "could not get certificate from issuer", error: "solving challenges: context canceled" }),
      line({ level: "error", ts: 2, identifier: "app.example.com", msg: "could not get certificate from issuer", error: "HTTP 404 urn:ietf:params:acme:error:malformed - No such challenge" }),
    ]);
    expect(m.size).toBe(0);
  });

  it("reports a real failure until a later success", () => {
    const fail = line({ level: "error", ts: 10, identifier: "s3.example.com", msg: "could not get certificate from issuer", error: "DNS problem: NXDOMAIN looking up A for s3.example.com" });
    expect(parseCaddyCertErrors([fail]).get("s3.example.com")?.message).toMatch(/could not resolve the hostname/);
    const ok = line({ level: "info", ts: 20, identifier: "s3.example.com", msg: "certificate obtained successfully" });
    expect(parseCaddyCertErrors([fail, ok]).size).toBe(0);
  });

  it("humanizes common ACME errors", () => {
    expect(humanizeAcmeError("urn:ietf:params:acme:error:rateLimited: too many certificates")).toMatch(/rate limit/);
    expect(humanizeAcmeError("Timeout during connect (likely firewall problem)")).toMatch(/port 80\/443/);
    expect(humanizeAcmeError("CAA record for example.com prevents issuance")).toMatch(/CAA/);
    expect(humanizeAcmeError("Invalid response from http://x/.well-known/acme-challenge/abc: 404")).toMatch(/did not reach this server/);
  });
});
