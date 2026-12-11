import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_ROLLBACK_UNIT, AGENT_UNIT, nodeInstallScript } from "../src/modules/agents/install-script";
import { NODE_CADDYFILE, nodeBootstrapScript, nodeStackCompose } from "../src/modules/servers/stack";

const script = nodeInstallScript("https://panel.example.com", "0.12.0");
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pis-")), "install.sh");
fs.writeFileSync(file, script);

describe("node install.sh (served at /node/install.sh)", () => {
  it("is valid bash", () => {
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it.skipIf(spawnSync("shellcheck", ["--version"]).status !== 0)("passes shellcheck", () => {
    const r = spawnSync("shellcheck", ["-S", "warning", file], { encoding: "utf8" });
    expect(r.stdout).toBe("");
  });

  it("downloads the right binary and verifies it against SHA256SUMS", () => {
    expect(script).toContain('PANEL_URL="https://panel.example.com"');
    expect(script).toContain('AGENT_VERSION="0.12.0"');
    expect(script).toContain('curl -fsSL "$PANEL_URL/node/agent/$AGENT_VERSION/linux-$ARCH" -o "$TMP/linux-$ARCH"');
    expect(script).toContain('curl -fsSL "$PANEL_URL/node/agent/$AGENT_VERSION/SHA256SUMS" -o "$TMP/SHA256SUMS"');
    expect(script).toContain('grep " linux-$ARCH\\$" SHA256SUMS | sha256sum -c --quiet -');
    expect(script).toContain('/usr/local/bin/panel-agent enroll --panel "$PANEL_URL" --token "$JOIN"');
  });

  it("embeds exactly the node stack, the bootstrap script and the systemd units", () => {
    const blocks = [...script.matchAll(/echo "([A-Za-z0-9+/=]+)" \| base64 -d/g)].map((m) => Buffer.from(m[1]!, "base64").toString("utf8"));
    expect(blocks).toEqual(
      expect.arrayContaining([
        nodeBootstrapScript(),
        NODE_CADDYFILE,
        nodeStackCompose({ publishPorts: true }),
        nodeStackCompose({ publishPorts: false }),
        AGENT_UNIT,
        AGENT_ROLLBACK_UNIT,
      ]),
    );
    expect(AGENT_UNIT).toContain("OnFailure=panel-agent-rollback.service");
    expect(AGENT_UNIT).toContain("KillMode=process");
    expect(AGENT_UNIT).not.toContain("MemoryMax"); // would also cap builds and shells the agent starts
  });

  it("runs its argument checks before touching anything", () => {
    const r = spawnSync("bash", [file, "--bogus"], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Unknown option|Run as root/);
  });
});
