import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  listPreviousLogs,
  PREVIOUS_LOGS_PER_SERVICE,
  previousLogsDir,
  readPreviousLog,
  saveReplaced,
  snapshotLines,
  type PreviousLogSnapshot,
} from "../src/modules/deploy/previous-logs";

const root = () => fs.mkdtempSync(path.join(os.tmpdir(), "panel-prev-logs-"));
const id = (n: number) => `${String(n).padStart(12, "0")}${"f".repeat(52)}`;
const snap = (service: string, text = "boom"): PreviousLogSnapshot => ({
  meta: { service, containerName: `app-${service}-1`, containerId: "", image: `app-${service}:abc`, state: "running", exitCode: null },
  lines: [{ t: "2026-12-15T10:00:00.000000000Z", stream: "err", text }],
});

describe("snapshotLines", () => {
  it("splits timestamps, orders stdout and stderr by time, and masks secrets", () => {
    const lines = snapshotLines(
      [
        { stream: "out", text: "2026-12-15T10:00:02.000000000Z ready\n2026-12-15T10:00:00.000000000Z key=s3cr3t-value-123\n" },
        { stream: "err", text: "2026-12-15T10:00:01.000000000Z NoSuchBucket\n\n" },
      ],
      ["s3cr3t-value-123"],
    );
    expect(lines.map((l) => [l.stream, l.text])).toEqual([
      ["out", "key=••••••"],
      ["err", "NoSuchBucket"],
      ["out", "ready"],
    ]);
    expect(lines[0]!.t).toBe("2026-12-15T10:00:00.000000000Z");
  });

  it("keeps only the newest lines within the line and byte caps", () => {
    const text = Array.from({ length: 50 }, (_, i) => `2026-12-15T10:00:${String(i).padStart(2, "0")}.0Z line ${i}`).join("\n");
    expect(snapshotLines([{ stream: "out", text }], [], 10).map((l) => l.text)).toEqual(
      Array.from({ length: 10 }, (_, i) => `line ${40 + i}`),
    );
    const bytes = snapshotLines([{ stream: "out", text }], [], 1000, 5 * 72);
    expect(bytes.length).toBe(5);
    expect(bytes.at(-1)!.text).toBe("line 49");
  });
});

describe("saveReplaced", () => {
  it("saves only containers that are gone after up, readable with their meta", () => {
    const r = root();
    const captured = new Map([
      [id(1), snap("be", "NoSuchBucket")],
      [id(2), snap("litellm")], // kept running: not replaced
    ]);
    const saved = saveReplaced("radar", captured, new Set([id(2), id(3)]), "dep1", { root: r, now: new Date("2026-12-15T17:38:00Z") });
    expect(saved).toBe(1);
    const list = listPreviousLogs("radar", r);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ service: "be", deploymentId: "dep1", replacedAt: "2026-12-15T17:38:00.000Z", lineCount: 1 });
    const log = readPreviousLog("radar", list[0]!.id, r)!;
    expect(log.lines.map((l) => l.text)).toEqual(["NoSuchBucket"]);
    const file = path.join(previousLogsDir("radar", r), list[0]!.id);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it(`keeps the newest ${PREVIOUS_LOGS_PER_SERVICE} snapshots per service`, () => {
    const r = root();
    for (let i = 0; i < 5; i++) {
      saveReplaced("radar", new Map([[id(10 + i), snap("be", `run ${i}`)], [id(20 + i), snap("fe")]]), new Set(), `dep${i}`, {
        root: r,
        now: new Date(Date.UTC(2026, 11, 15, 10, i)),
      });
    }
    const list = listPreviousLogs("radar", r);
    expect(list.filter((m) => m.service === "be").map((m) => m.deploymentId)).toEqual(["dep4", "dep3", "dep2"]);
    expect(list.filter((m) => m.service === "fe")).toHaveLength(PREVIOUS_LOGS_PER_SERVICE);
  });

  it("saves nothing when every container is still there, and refuses odd ids", () => {
    const r = root();
    expect(saveReplaced("radar", new Map([[id(1), snap("be")]]), new Set([id(1)]), "dep", { root: r })).toBe(0);
    expect(listPreviousLogs("radar", r)).toEqual([]);
    expect(readPreviousLog("radar", "../../etc/passwd", r)).toBeNull();
  });
});
