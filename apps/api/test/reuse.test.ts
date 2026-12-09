import { describe, expect, it } from "vitest";
import { imageFingerprint, reusableRef, type ServiceContainer } from "../src/modules/deploy/reuse";

const ctr = (service: string, image: string, imageId: string, state = "running"): ServiceContainer => ({
  Image: image,
  ImageID: imageId,
  State: state,
  Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": service },
});

describe("imageFingerprint", () => {
  const cfg = { Cmd: ["node", "dist/main.js"], Env: ["NODE_ENV=production"] };

  it("matches rebuilds with identical content but a different image ID (containerd store + attestations)", () => {
    const a = { Id: "sha256:aaa", Created: "2026-12-08T19:48:00Z", RootFS: { Layers: ["sha256:l1", "sha256:l2"] }, Config: cfg };
    const b = { Id: "sha256:bbb", Created: "2026-12-09T14:32:00Z", RootFS: { Layers: ["sha256:l1", "sha256:l2"] }, Config: { ...cfg } };
    expect(imageFingerprint(a)).toBe(imageFingerprint(b));
  });

  it("differs when a layer or the config changes", () => {
    const base = { RootFS: { Layers: ["sha256:l1", "sha256:l2"] }, Config: cfg };
    expect(imageFingerprint({ ...base, RootFS: { Layers: ["sha256:l1", "sha256:l3"] } })).not.toBe(imageFingerprint(base));
    expect(imageFingerprint({ ...base, Config: { ...cfg, Env: ["NODE_ENV=development"] } })).not.toBe(imageFingerprint(base));
  });
});

describe("reusableRef", () => {
  const prefix = "shop-api:";
  const same = (ids: string[]) => (id: string) => ids.includes(id);

  it("keeps the running ref when the built image has the same content", () => {
    expect(reusableRef([ctr("api", "shop-api:aaaaaaa", "sha256:1")], "api", same(["sha256:1"]), prefix)).toBe("shop-api:aaaaaaa");
  });

  it("gives a new tag when the content changed", () => {
    expect(reusableRef([ctr("api", "shop-api:aaaaaaa", "sha256:1")], "api", same([]), prefix)).toBeNull();
  });

  it("ignores other services and non-running containers", () => {
    const cs = [ctr("web", "shop-web:aaaaaaa", "sha256:1"), ctr("api", "shop-api:aaaaaaa", "sha256:1", "created")];
    expect(reusableRef(cs, "api", same(["sha256:1"]), prefix)).toBeNull();
  });

  it("gives a new tag when running replicas disagree", () => {
    const cs = [ctr("api", "shop-api:aaaaaaa", "sha256:1"), ctr("api", "shop-api:bbbbbbb", "sha256:1")];
    expect(reusableRef(cs, "api", same(["sha256:1"]), prefix)).toBeNull();
    const mixed = [ctr("api", "shop-api:aaaaaaa", "sha256:1"), ctr("api", "shop-api:aaaaaaa", "sha256:2")];
    expect(reusableRef(mixed, "api", same(["sha256:1"]), prefix)).toBeNull();
  });

  it("only reuses the panel's own snapshot tags", () => {
    expect(reusableRef([ctr("api", "shop-api:latest", "sha256:1")], "api", same(["sha256:1"]), prefix)).toBeNull();
    expect(reusableRef([ctr("api", "shop-api", "sha256:1")], "api", same(["sha256:1"]), prefix)).toBeNull();
  });
});
