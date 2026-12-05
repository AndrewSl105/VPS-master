import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { exposureWarnings, portExposure } from "../src/modules/docker/exposure";

const ctr = (ports: Partial<Docker.Port>[], labels: Record<string, string> = {}) =>
  ({
    Id: "c1",
    Names: ["/shop-postgres-1"],
    State: "running",
    Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "postgres", ...labels },
    Ports: ports.map((p) => ({ Type: "tcp", ...p })),
  }) as unknown as Docker.ContainerInfo;

describe("port exposure", () => {
  it("classifies bind addresses", () => {
    expect(portExposure("0.0.0.0", 5432)).toBe("public");
    expect(portExposure("::", 5432)).toBe("public");
    expect(portExposure("", 5432)).toBe("public");
    expect(portExposure("127.0.0.1", 5432)).toBe("local");
    expect(portExposure("::1", 5432)).toBe("local");
    expect(portExposure(undefined, undefined)).toBe("internal");
  });

  it("0.0.0.0:5432 → critical warning with a fix", () => {
    const w = exposureWarnings([ctr([{ IP: "0.0.0.0", PublicPort: 5432, PrivatePort: 5432 }, { IP: "::", PublicPort: 5432, PrivatePort: 5432 }])]);
    expect(w).toHaveLength(1); // IPv4 + IPv6 entries collapse
    expect(w[0]).toMatchObject({ severity: "critical", publicPort: 5432, project: "shop", service: "postgres" });
    expect(w[0]!.advice).toContain('"127.0.0.1:5432:5432"');
  });

  it("127.0.0.1:5432 → no warning", () => {
    expect(exposureWarnings([ctr([{ IP: "127.0.0.1", PublicPort: 5432, PrivatePort: 5432 }])])).toEqual([]);
  });

  it("a public port of a service that has a domain is flagged (bypasses the proxy)", () => {
    const web = ctr([{ IP: "0.0.0.0", PublicPort: 8080, PrivatePort: 8080 }], { "com.docker.compose.service": "web" });
    expect(exposureWarnings([web])).toEqual([]);
    expect(exposureWarnings([web], new Set(["shop/web"]))[0]).toMatchObject({ severity: "warning", publicPort: 8080 });
  });

  it("ignores the panel's own containers", () => {
    const caddy = ctr([{ IP: "0.0.0.0", PublicPort: 2019, PrivatePort: 2019 }], { "panel.managed": "system" });
    expect(exposureWarnings([caddy])).toEqual([]);
  });
});
