import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { OnboardingState } from "@panel/shared";
import { deleteSetupLog, readSetupLog, SetupLogWriter, setupLogPath } from "../src/modules/servers/setup-log";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "panel-setup-log-"));
const state = (status: OnboardingState["status"], error: string | null = null): OnboardingState => ({
  serverId: "srv1",
  status,
  steps: [],
  hostKey: null,
  failedStep: error ? "inspect" : null,
  error,
  needsCredentials: false,
});
const line = (text: string, stream: "out" | "err" | "info" = "info") => ({ type: "line" as const, t: Date.now(), step: "connect" as const, stream, text });

describe("setup log", () => {
  it("keeps every run with its lines and outcome, newest first", () => {
    const d = dir();
    const a = new SetupLogWriter("srv1", { from: "connect" }, d);
    a.line(line("Connecting"));
    a.line(line("unknown OS", "err"));
    a.finish(state("failed", "unknown OS is not supported"));
    const b = new SetupLogWriter("srv1", { from: "inspect" }, d);
    b.line(line("Ubuntu 24.04.5 LTS"));
    b.finish(state("done"));
    const c = new SetupLogWriter("srv1", { from: "connect", onlySteps: ["stack"] as never }, d);
    c.line(line("rebuilding"));
    c.close(); // panel stopped mid-run

    const runs = readSetupLog("srv1", d);
    expect(runs.map((r) => r.status)).toEqual(["interrupted", "done", "failed"]);
    expect(runs[1]!.from).toBe("inspect");
    expect(runs[1]!.lines.map((l) => l.text)).toEqual(["Ubuntu 24.04.5 LTS"]);
    expect(runs[2]!.state?.error).toBe("unknown OS is not supported");
    expect(runs[2]!.finishedAt).not.toBeNull();
    expect(runs[0]!.finishedAt).toBeNull();
    expect(fs.statSync(setupLogPath("srv1", d)).mode & 0o777).toBe(0o600);
  });

  it("is empty without a file, rejects odd ids, and is deleted with the server", () => {
    const d = dir();
    expect(readSetupLog("nope", d)).toEqual([]);
    expect(() => setupLogPath("../etc", d)).toThrow(/Invalid server id/);
    new SetupLogWriter("srv2", { from: "connect" }, d).finish(state("done"));
    deleteSetupLog("srv2", d);
    expect(fs.existsSync(path.dirname(setupLogPath("srv2", d)))).toBe(false);
  });

  it("drops the oldest part when the file grows past 2 MB", () => {
    const d = dir();
    const big = "x".repeat(1000);
    for (let r = 0; r < 3; r++) {
      const w = new SetupLogWriter("srv3", { from: "connect" }, d);
      for (let i = 0; i < 1000; i++) w.line(line(big, "out"));
      w.finish(state("done"));
    }
    expect(fs.statSync(setupLogPath("srv3", d)).size).toBeLessThan(2.2 * 1024 * 1024);
    const runs = readSetupLog("srv3", d);
    expect(runs[0]!.status).toBe("done");
    expect(runs[0]!.lines).toHaveLength(1000);
  });
});
