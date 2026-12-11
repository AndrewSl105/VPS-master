import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { composeLocation, writeOverride } from "../src/modules/deploy/compose";
import { isProxyNetwork, projectProxyNetwork, proxyAlias } from "../src/modules/domains/caddy";

describe("projectProxyNetwork", () => {
  it("is one network per project", () => {
    expect(projectProxyNetwork("radar")).toBe("panel_proxy_radar");
    expect(projectProxyNetwork("radar-staging")).toBe("panel_proxy_radar-staging");
    expect(projectProxyNetwork("radar")).not.toBe(projectProxyNetwork("radar-staging"));
  });

  it("is a valid Docker network name", () => {
    expect(projectProxyNetwork("My App")).toMatch(/^[a-z0-9][a-z0-9_.-]*$/);
  });

  it("is protected like the panel's own network", () => {
    expect(isProxyNetwork("panel_proxy")).toBe(true);
    expect(isProxyNetwork(projectProxyNetwork("radar"))).toBe(true);
    expect(isProxyNetwork("radar_default")).toBe(false);
    expect(isProxyNetwork("panel_proxyfoo")).toBe(false);
  });
});

describe("writeOverride", () => {
  const p = { slug: "radar-staging", rootDir: ".", composePath: "docker-compose.yml" };
  const read = () => JSON.parse(fs.readFileSync(composeLocation(p).override, "utf8"));

  it("attaches proxied services to the project's network only, keeping their own networks", () => {
    fs.mkdirSync(composeLocation(p).projectDir, { recursive: true });
    const net = projectProxyNetwork(p.slug);
    writeOverride(
      p,
      { be: "radar-staging-be:abc1234" },
      [
        { service: "be", alias: proxyAlias(p.slug, "be"), networks: ["edge", "internal"] },
        { service: "fe", alias: proxyAlias(p.slug, "fe"), networks: [] },
      ],
      net,
    );
    const doc = read();
    expect(doc.networks).toEqual({ [net]: { external: true, name: net } });
    expect(doc.services.be).toEqual({
      image: "radar-staging-be:abc1234",
      pull_policy: "never",
      networks: { edge: {}, internal: {}, [net]: { aliases: ["p-radar-staging-be"] } },
    });
    expect(doc.services.fe.networks).toEqual({ default: {}, [net]: { aliases: ["p-radar-staging-fe"] } });
    expect(JSON.stringify(doc)).not.toContain('"panel_proxy"');
  });

  it("declares no network without proxied services", () => {
    writeOverride(p, { be: "radar-staging-be:abc1234" });
    expect(read().networks).toBeUndefined();
  });

  it("refuses proxied services without a network", () => {
    expect(() => writeOverride(p, {}, [{ service: "fe", alias: "x", networks: [] }])).toThrow(/proxy network/);
  });
});
