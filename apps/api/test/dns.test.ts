import { describe, expect, it } from "vitest";
import { checkDns, formatIpv6, type DnsResolverLike } from "../src/modules/domains/dns";

const expected = { ipv4: "203.0.113.10", ipv6: "2001:db8::10" };
const err = (code: string) => Object.assign(new Error(code), { code });

function fake(a: string[] | Error, aaaa: string[] | Error): DnsResolverLike {
  return {
    resolve4: async () => {
      if (a instanceof Error) throw a;
      return a;
    },
    resolve6: async () => {
      if (aaaa instanceof Error) throw aaaa;
      return aaaa;
    },
  };
}

describe("checkDns (fake resolver)", () => {
  it("match: A points here, no AAAA", async () => {
    const r = await checkDns("app.example.com", expected, fake(["203.0.113.10"], err("ENODATA")));
    expect(r).toMatchObject({ ok: true, code: "ok", a: ["203.0.113.10"], aaaa: [] });
    expect(r.required).toEqual([
      { type: "A", name: "app.example.com", value: "203.0.113.10" },
      { type: "AAAA", name: "app.example.com", value: "2001:db8::10", optional: true },
    ]);
  });

  it("match: A and AAAA both point here", async () => {
    const r = await checkDns("app.example.com", expected, fake(["203.0.113.10"], ["2001:db8::10"]));
    expect(r.ok).toBe(true);
  });

  it("other IP", async () => {
    const r = await checkDns("app.example.com", expected, fake(["198.51.100.7"], []));
    expect(r).toMatchObject({ ok: false, code: "wrong_ip" });
    expect(r.message).toContain("198.51.100.7");
    expect(r.message).toContain("203.0.113.10");
  });

  it("NXDOMAIN: no records", async () => {
    const r = await checkDns("nope.example.com", expected, fake(err("ENOTFOUND"), err("ENOTFOUND")));
    expect(r).toMatchObject({ ok: false, code: "missing", a: [], aaaa: [] });
    expect(r.message).toMatch(/Create an A record nope\.example\.com → 203\.0\.113\.10/);
  });

  it("only AAAA (pointing here) is usable but flagged", async () => {
    const r = await checkDns("v6.example.com", expected, fake(err("ENODATA"), ["2001:db8::10"]));
    expect(r).toMatchObject({ ok: true, code: "only_aaaa" });
    expect(r.message).toMatch(/IPv4-only visitors/);
  });

  it("only AAAA pointing elsewhere is not ready", async () => {
    const r = await checkDns("v6.example.com", expected, fake([], ["2001:db8::99"]));
    expect(r).toMatchObject({ ok: false, code: "only_aaaa" });
  });

  it("stale AAAA blocks issuance even when A is right", async () => {
    const r = await checkDns("app.example.com", expected, fake(["203.0.113.10"], ["2001:db8::99"]));
    expect(r).toMatchObject({ ok: false, code: "aaaa_mismatch" });
    expect(r.message).toMatch(/prefers IPv6/);
  });

  it("resolver failure is reported as such, not as a missing record", async () => {
    const r = await checkDns("app.example.com", expected, fake(err("ETIMEOUT"), err("ETIMEOUT")));
    expect(r).toMatchObject({ ok: false, code: "lookup_failed" });
  });
});

describe("formatIpv6", () => {
  it("formats /proc/net/if_inet6 addresses per RFC 5952", () => {
    expect(formatIpv6("2a02c207237043260000000000000001")).toBe("2a02:c207:2370:4326::1");
    expect(formatIpv6("20010db8000000000001000000000001")).toBe("2001:db8::1:0:0:1");
    expect(formatIpv6("20010db8000100020003000400050006")).toBe("2001:db8:1:2:3:4:5:6");
  });
});

describe("hostPublicIpv4 (fallback when the panel domain doesn't resolve)", () => {
  it("picks the first public LOCAL /32 from fib_trie", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { hostPublicIpv4 } = await import("../src/modules/domains/dns");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proc-"));
    fs.mkdirSync(path.join(dir, "1/net"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "1/net/fib_trie"),
      ["Main:", "  +-- 0.0.0.0/0 3 0 5", "     |-- 127.0.0.1", "        /32 host LOCAL", "     |-- 172.17.0.1", "        /32 host LOCAL", "     |-- 203.0.113.10", "        /32 host LOCAL", ""].join("\n"),
    );
    expect(hostPublicIpv4(dir)).toBe("203.0.113.10");
  });
});
