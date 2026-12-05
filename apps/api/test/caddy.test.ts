import { beforeAll, describe, expect, it } from "vitest";
import { buildCaddyConfig, buildCaddyConfigFrom } from "../src/modules/domains/caddy";
import { db, runMigrations } from "../src/db/client";
import { domains, projects } from "../src/db/schema";

type Route = { match: { host: string[] }[]; handle: { routes: { handle: Record<string, unknown>[] }[] }[] };
const routesOf = (cfg: ReturnType<typeof buildCaddyConfigFrom>) => cfg.apps.http.servers.srv0.routes as Route[];
const hostOf = (r: Route) => r.match[0]!.host[0];
const handlersOf = (r: Route) => r.handle[0]!.routes[0]!.handle;

describe("buildCaddyConfigFrom", () => {
  const full = buildCaddyConfigFrom({
    panelDomain: "panel.example.com",
    email: "ops@example.com",
    domains: [
      { hostname: "zeta.example.com", dial: "p-app-web:8080" },
      {
        hostname: "s3.example.com",
        dial: "p-app-minio:9000",
        maxBodyMb: 500,
        readTimeoutSec: 3600,
        writeTimeoutSec: 3600,
        redirectWww: true,
        wwwDnsOk: true,
        basicAuthUser: "admin",
        basicAuthHash: "$2a$12$abcdefghijklmnopqrstuuJ8m0LQ1z0nqf9w3yQe1g1tY7mY5Gm1y",
      },
      { hostname: "nowww.example.com", dial: "p-app-x:80", redirectWww: true, wwwDnsOk: false },
    ],
  });

  it("matches the snapshot", () => {
    expect(full.apps).toMatchSnapshot();
  });

  it("always puts the panel first", () => {
    expect(hostOf(routesOf(full)[0]!)).toBe("panel.example.com");
    const onlyDomains = buildCaddyConfigFrom({ panelDomain: "panel.example.com", domains: [{ hostname: "a.example.com", dial: "x:1" }] });
    expect(routesOf(onlyDomains).map(hostOf)).toEqual(["panel.example.com", "a.example.com"]);
  });

  it("generates route options as Caddy expects (verified with `caddy adapt`)", () => {
    const s3 = routesOf(full).find((r) => hostOf(r) === "s3.example.com")!;
    const h = handlersOf(s3);
    expect(h.find((x) => x.handler === "request_body")).toEqual({ handler: "request_body", max_size: 500_000_000 });
    expect(h.find((x) => x.handler === "authentication")).toMatchObject({
      providers: { http_basic: { accounts: [{ username: "admin" }], hash: { algorithm: "bcrypt" } } },
    });
    expect(h.find((x) => x.handler === "reverse_proxy")).toEqual({
      handler: "reverse_proxy",
      upstreams: [{ dial: "p-app-minio:9000" }],
      transport: { protocol: "http", read_timeout: 3_600_000_000_000, write_timeout: 3_600_000_000_000 },
    });
  });

  it("adds a www → apex 301 only when www DNS is verified", () => {
    const hosts = routesOf(full).map(hostOf);
    expect(hosts).toContain("www.s3.example.com");
    expect(hosts).not.toContain("www.nowww.example.com");
    const www = routesOf(full).find((r) => hostOf(r) === "www.s3.example.com")!;
    expect(handlersOf(www)).toEqual([
      { handler: "static_response", status_code: 301, headers: { Location: ["https://s3.example.com{http.request.uri}"] } },
    ]);
  });

  it("passes Host and X-Forwarded-* through untouched (S3 presigned URLs sign the Host)", () => {
    for (const r of routesOf(full)) {
      for (const h of handlersOf(r)) {
        if (h.handler !== "reverse_proxy") continue;
        // No `headers` block: Caddy then keeps the client's Host and adds X-Forwarded-For/Proto/Host.
        expect(h).not.toHaveProperty("headers");
        expect(JSON.stringify(h)).not.toMatch(/Host|X-Forwarded/i);
      }
    }
  });

  it("defaults keep the old behaviour (no limits, no auth, no transport overrides)", () => {
    const plain = routesOf(full).find((r) => hostOf(r) === "zeta.example.com")!;
    expect(handlersOf(plain).map((x) => x.handler)).toEqual(["headers", "encode", "reverse_proxy"]);
    expect(handlersOf(plain).at(-1)).not.toHaveProperty("transport");
  });
});

describe("buildCaddyConfig (from the database)", () => {
  beforeAll(() => {
    runMigrations();
    db.insert(projects).values({ id: "p1", name: "Shop", slug: "shop", repoUrl: "https://github.com/a/b.git", authType: "public" }).run();
    const base = { projectId: "p1", serviceName: "web", containerPort: 8080 };
    db.insert(domains)
      .values([
        { ...base, id: "d1", hostname: "live.example.com", status: "active" },
        { ...base, id: "d2", hostname: "waiting.example.com", status: "pending_dns" },
        { ...base, id: "d3", hostname: "off.example.com", status: "disabled" },
        { ...base, id: "d4", hostname: "failing.example.com", status: "error" },
      ])
      .run();
  });

  it("routes only active/error domains — pending_dns never reaches Caddy (no ACME attempts)", () => {
    const hosts = routesOf(buildCaddyConfig()).map(hostOf);
    expect(hosts).toEqual(["panel.example.com", "failing.example.com", "live.example.com"]);
  });

  it("dials the project service through its panel_proxy alias", () => {
    const live = routesOf(buildCaddyConfig()).find((r) => hostOf(r) === "live.example.com")!;
    expect(handlersOf(live).at(-1)).toMatchObject({ upstreams: [{ dial: "p-shop-web:8080" }] });
  });
});
