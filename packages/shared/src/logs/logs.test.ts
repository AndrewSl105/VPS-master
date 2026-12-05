import { describe, expect, it } from "vitest";
import {
  buildRows,
  ContainerLogParser,
  detectLevel,
  errorSummary,
  explainStatus,
  isPolling,
  parseAccessLine,
  parseClfDate,
  parseLine,
  parseQuery,
  shortenIds,
  shortUserAgent,
  splitPath,
  tsKey,
  type LogEntry,
  type RawLine,
} from "./index";

const ACCESS =
  '172.18.0.3 - - [05/Dec/2026:11:10:32 +0000] "GET /api/admin/videos/4b4d2317-9c1e-4f7a-8b2d-1a2b3c4d36c8 HTTP/1.1" 200 4874 "https://admin.example.com/users" "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:161.0) Gecko/20100101 Firefox/161.0" "91.123.155.133"';

describe("access log", () => {
  it("parses the combined format with X-Forwarded-For", () => {
    const a = parseAccessLine(ACCESS)!;
    expect(a).toMatchObject({
      upstreamIp: "172.18.0.3",
      method: "GET",
      path: "/api/admin/videos/4b4d2317-9c1e-4f7a-8b2d-1a2b3c4d36c8",
      protocol: "HTTP/1.1",
      status: 200,
      bytes: 4874,
      referer: "https://admin.example.com/users",
      clientIp: "91.123.155.133",
      durationMs: null,
      loggedAt: "2026-12-05T11:10:32.000Z",
    });
    expect(a.userAgent).toContain("Firefox/161.0");
  });

  it("takes the first X-Forwarded-For address and falls back to the peer when it is '-'", () => {
    expect(parseAccessLine(ACCESS.replace('"91.123.155.133"', '"91.1.1.1, 10.0.0.2"'))!.clientIp).toBe(
      "91.1.1.1",
    );
    expect(parseAccessLine(ACCESS.replace('"91.123.155.133"', '"-"'))!.clientIp).toBe("172.18.0.3");
  });

  it("handles the common format (no referer/UA), '-' bytes and odd requests", () => {
    const a = parseAccessLine('10.0.0.1 - frank [10/Oct/2026:13:55:36 -0700] "POST /login HTTP/1.0" 302 -')!;
    expect(a).toMatchObject({
      method: "POST",
      path: "/login",
      status: 302,
      bytes: null,
      referer: null,
      userAgent: null,
      clientIp: "10.0.0.1",
    });
    expect(a.loggedAt).toBe("2026-10-10T20:55:36.000Z");
    const bad = parseAccessLine(
      '1.2.3.4 - - [05/Dec/2026:11:10:32 +0000] "\\x16\\x03\\x01" 400 157 "-" "-"',
    )!;
    expect(bad).toMatchObject({ method: null, path: null, status: 400 });
  });

  it("reads a trailing request time in seconds or rt=", () => {
    expect(parseAccessLine(`${ACCESS} 0.042`)!.durationMs).toBeCloseTo(42);
    expect(parseAccessLine(`${ACCESS} rt=1.250 uct="0.000"`)!.durationMs).toBeCloseTo(1250);
    expect(parseAccessLine(`${ACCESS} 87ms`)!.durationMs).toBe(87);
  });

  it("marks access entries with a level by status class", () => {
    expect(parseLine(ACCESS)).toMatchObject({
      type: "access",
      level: "info",
      message: "GET /api/admin/videos/4b4d2317-9c1e-4f7a-8b2d-1a2b3c4d36c8",
    });
    expect(parseLine(ACCESS.replace('" 200 ', '" 503 ')).level).toBe("error");
    expect(parseLine(ACCESS.replace('" 200 ', '" 404 ')).level).toBe("warn");
  });

  it("parses CLF dates with offsets", () => {
    expect(parseClfDate("05/Dec/2026:13:10:32 +0200")).toBe("2026-12-05T11:10:32.000Z");
    expect(parseClfDate("nonsense")).toBeNull();
  });
});

describe("JSON lines", () => {
  it("detects level, message and time keys and keeps the rest as fields", () => {
    const p = parseLine(
      '{"time":"2026-12-05T11:10:40Z","level":"info","msg":"video analyzed","video_id":"4b4d2317","frames":1820,"nsfw":0.02}',
    );
    expect(p).toMatchObject({
      type: "app",
      level: "info",
      message: "video analyzed",
      lineTs: "2026-12-05T11:10:40.000Z",
    });
    expect(p.fields).toEqual({ video_id: "4b4d2317", frames: "1820", nsfw: "0.02" });
  });

  it("understands pino numeric levels, 'message' and epoch ms", () => {
    const p = parseLine('{"level":50,"time":1796469453000,"message":"db down","pid":7}');
    expect(p).toMatchObject({ level: "error", message: "db down" });
    expect(p.lineTs).toBe(new Date(1796469453000).toISOString());
  });

  it("understands python-json-logger style keys", () => {
    expect(
      parseLine('{"levelname": "WARNING", "message": "slow query", "asctime": "2026-12-05 11:00:00"}'),
    ).toMatchObject({ level: "warn", message: "slow query" });
  });

  it("falls back to raw for broken JSON", () => {
    expect(parseLine('{"level":"info", oops}')).toMatchObject({ type: "raw" });
  });

  it("parses logfmt", () => {
    const p = parseLine('time=2026-12-05T11:00:00Z level=warn msg="disk almost full" pct=91');
    expect(p).toMatchObject({
      type: "app",
      level: "warn",
      message: "disk almost full",
      fields: { pct: "91" },
    });
  });
});

describe("level detection", () => {
  it.each([
    ["INFO:     Uvicorn running on http://0.0.0.0:8000", "info"],
    ["2026-12-05 11:00:01,123 WARNING [worker] slow job", "warn"],
    ["[2026-12-05 11:00:01] ERROR: boom", "error"],
    ["2026/12/05 11:10:32 [error] 29#29: *1 connect() failed", "error"],
    ["DEBUG app.db query took 3ms", "debug"],
    ["CRITICAL: out of disk", "fatal"],
    ["2026-12-05 11:00:00.000 UTC [1] LOG:  database system is ready", "info"],
    ["LOGGING is great", null],
    ["ConnectionError: could not connect to postgres:5432", "error"],
    ["panic: runtime error: index out of range", "fatal"],
    ["Warning: deprecated option --foo", "warn"],
    ["Server listening on :3000", null],
    ["Processed 0 errors today", null],
  ])("%s → %s", (line, level) => {
    expect(detectLevel(line)).toBe(level);
  });

  it("strips the timestamp and level prefix from the message", () => {
    expect(parseLine("2026-12-05 11:00:01,123 WARNING slow job").message).toBe("slow job");
    expect(parseLine("[ERROR] payment failed").message).toBe("payment failed");
    expect(parseLine("INFO:     Started server process [1]").message).toBe("Started server process [1]");
    expect(parseLine("2026-12-05 11:57:33.959 UTC [27] LOG:  checkpoint complete").message).toBe(
      "checkpoint complete",
    );
    expect(parseLine("2026/12/05 00:07:47 [error] 41#41: *251 payments could not be resolved").message).toBe(
      "payments could not be resolved",
    );
  });

  it("keeps unparseable lines as raw, unchanged", () => {
    expect(parseLine("   ")).toMatchObject({ type: "raw", raw: "   " });
    expect(parseLine("hello world")).toMatchObject({ type: "raw", message: "hello world", level: null });
  });
});

function run(lines: (string | [string, "out" | "err", string?])[]) {
  let id = 0;
  const p = new ContainerLogParser("payments", "abc", () => ++id);
  const entries: LogEntry[] = [];
  const appends: { id: number; lines: string[] }[] = [];
  const apply = (ops: ReturnType<ContainerLogParser["push"]>) => {
    for (const op of ops) {
      if (op.kind === "entry") entries.push(op.entry);
      else appends.push({ id: op.id, lines: op.lines });
    }
  };
  for (const l of lines) {
    const [text, stream, t] =
      typeof l === "string"
        ? [l, "out" as const, "2026-12-05T11:00:00.000000001Z"]
        : [l[0], l[1], l[2] ?? "2026-12-05T11:00:00.5Z"];
    apply(p.push({ text, stream, t } as RawLine));
  }
  const last = p.flush();
  if (last) apply([last]);
  return { entries, appends, parser: p, apply };
}

describe("multi-line merging", () => {
  it("merges a Python traceback into the preceding line, across stdout/stderr", () => {
    const { entries } = run([
      ["ERROR:payments.worker:invoice 42 failed", "out"],
      ["Traceback (most recent call last):", "err"],
      ['  File "/app/payments/worker.py", line 88, in process_invoice', "err"],
      ["    conn = pool.acquire(timeout=5)", "err"],
      ["psycopg.OperationalError: connection refused", "err"],
      ["INFO:payments.worker:retrying in 5s", "out"],
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.level).toBe("error");
    expect(entries[0]!.stack).toHaveLength(4);
    expect(errorSummary(entries[0]!)).toBe("psycopg.OperationalError: connection refused");
    expect(entries[1]!.message).toBe("payments.worker:retrying in 5s");
  });

  it("keeps chained Python exceptions together", () => {
    const { entries } = run([
      "Traceback (most recent call last):",
      '  File "a.py", line 1, in <module>',
      "KeyError: 'x'",
      "",
      "During handling of the above exception, another exception occurred:",
      "",
      "Traceback (most recent call last):",
      '  File "a.py", line 3, in <module>',
      "ValueError: bad",
      "next line",
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.level).toBe("error");
    expect(errorSummary(entries[0]!)).toBe("ValueError: bad");
    expect(entries[1]!.raw).toBe("next line");
  });

  it("merges JS and Java frames", () => {
    const js = run([
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "    at handler (/app/src/routes.js:12:5)",
      "    at process (node:internal/x:1:1)",
      "GET done",
    ]);
    expect(js.entries).toHaveLength(2);
    expect(js.entries[0]!.stack).toHaveLength(2);
    const java = run([
      'Exception in thread "main" java.lang.IllegalStateException: nope',
      "\tat com.x.Main.run(Main.java:10)",
      "\t... 3 more",
      "Caused by: java.io.IOException: disk",
      "\tat com.x.Io.read(Io.java:5)",
    ]);
    expect(java.entries).toHaveLength(1);
    expect(java.entries[0]!.stack).toHaveLength(4);
  });

  it("keeps a Node crash dump in one entry and uses the error line as its message", () => {
    const t = "2026-12-04T22:10:52.708Z";
    const lines: [string, "err", string][] = [
      "node:events:505",
      "    throw er; // Unhandled 'error' event",
      "    ^",
      "",
      "error: terminating connection due to administrator command",
      "    at parseErrorMessage (/app/node_modules/pg-protocol/dist/parser.js:306:11)",
      "Emitted 'error' event on BoundPool instance at:",
      "    at Client.idleListener (/app/node_modules/pg-pool/index.js:62:10) {",
      "  length: 116,",
      "}",
      "",
      "Node.js v20.11.1",
    ].map((l) => [l, "err", t]);
    const { entries } = run([...lines, ["Server listening on :3000", "out", "2026-12-04T22:10:55Z"]]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      level: "error",
      message: "error: terminating connection due to administrator command",
    });
    expect(entries[0]!.stack).toHaveLength(11);
  });

  it("attaches Postgres DETAIL/STATEMENT and SQL continuation lines to the ERROR", () => {
    const t = "2026-12-04T18:27:59.236Z";
    const { entries } = run([
      [
        '2026-12-04 18:27:59.235 UTC [1961] ERROR:  duplicate key value violates unique constraint "videos_source_id_uq"',
        "err",
        t,
      ],
      [
        "2026-12-04 18:27:59.235 UTC [1961] DETAIL:  Key (source, source_id)=(reddit, t3_abc) already exists.",
        "err",
        t,
      ],
      ["2026-12-04 18:27:59.235 UTC [1961] STATEMENT:  INSERT INTO videos (id, status)", "err", t],
      ["\t        VALUES ($1, 'uploading')", "err", t],
      ["2026-12-04 18:28:10.000 UTC [1962] LOG:  checkpoint starting: time", "err", "2026-12-04T18:28:10Z"],
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      level: "error",
      message: 'duplicate key value violates unique constraint "videos_source_id_uq"',
    });
    expect(entries[0]!.stack).toHaveLength(3);
  });

  it("merges an indented multi-line info message without turning it into an error", () => {
    const { entries } = run(["INFO config loaded:", "  port: 8000", "  workers: 4"]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: "info", stack: ["  port: 8000", "  workers: 4"] });
  });

  it("sends late continuation lines as an append to an emitted entry", () => {
    let id = 0;
    const p = new ContainerLogParser("api", "c1", () => ++id);
    p.push({ text: "Error: boom", stream: "err", t: "2026-12-05T11:00:00Z" });
    const flushed = p.flush();
    expect(flushed?.kind).toBe("entry");
    const ops = p.push({
      text: "    at main (/app/index.js:1:1)",
      stream: "err",
      t: "2026-12-05T11:00:00.2Z",
    });
    expect(ops).toEqual([{ kind: "append", id: 1, lines: ["    at main (/app/index.js:1:1)"] }]);
  });

  it("does not merge into an entry that is too old, and never drops lines", () => {
    const { entries } = run([
      ["Error: boom", "err", "2026-12-05T11:00:00Z"],
      ["    at x (a.js:1:1)", "err", "2026-12-05T11:05:00Z"],
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[1]!.raw).toBe("    at x (a.js:1:1)");
  });

  it("uses the Docker timestamp and keeps nanosecond order with tsKey", () => {
    const { entries } = run([["hello", "out", "2026-12-05T11:00:00.123456789Z"]]);
    expect(entries[0]!.ts).toBe("2026-12-05T11:00:00.123Z");
    expect(tsKey("2026-12-05T11:00:00.1Z") < tsKey("2026-12-05T11:00:00.09Z")).toBe(false);
    expect(tsKey("2026-12-05T11:00:00Z") < tsKey("2026-12-05T11:00:00.000000001Z")).toBe(true);
  });
});

function access(
  id: number,
  ts: string,
  over: Partial<{ path: string; status: number; bytes: number; ip: string; method: string }> = {},
): LogEntry {
  const line = ACCESS.replace("GET", over.method ?? "GET")
    .replace(
      "/api/admin/videos/4b4d2317-9c1e-4f7a-8b2d-1a2b3c4d36c8",
      over.path ?? "/api/admin/videos/4b4d2317-9c1e-4f7a-8b2d-1a2b3c4d36c8",
    )
    .replace('" 200 4874', `" ${over.status ?? 200} ${over.bytes ?? 4874}`)
    .replace("91.123.155.133", over.ip ?? "91.123.155.133");
  const p = parseLine(line);
  return {
    id,
    ts,
    service: "admin",
    containerId: "c",
    stream: "out",
    type: p.type,
    level: p.level,
    message: p.message,
    raw: p.raw,
    access: p.access,
  };
}

describe("repeat collapsing", () => {
  const fmt = (iso: string) => iso.slice(11, 19);

  it("collapses consecutive identical requests and detects polling", () => {
    const entries = Array.from({ length: 11 }, (_, i) =>
      access(i + 1, new Date(Date.parse("2026-12-05T13:10:32Z") + i * 2000 + (i % 2) * 100).toISOString()),
    );
    const rows = buildRows(entries, { collapse: true, fmtTime: fmt });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.count).toBe(11);
    expect(rows[0]!.polling).toBe(true);
    expect(rows[0]!.entry.id).toBe(11);
    expect(rows[0]!.memberIds).toHaveLength(11);
    expect(rows[0]!.note).toEqual({
      kind: "repeat",
      text: "×11 identical requests every ~2s (13:10:32 → 13:10:52) — looks like page polling",
    });
  });

  it("does not collapse when off, or across a different status/client/path", () => {
    const e = [
      access(1, "2026-12-05T13:00:00Z"),
      access(2, "2026-12-05T13:00:01Z"),
      access(3, "2026-12-05T13:00:02Z", { status: 304, bytes: 0 }),
      access(4, "2026-12-05T13:00:03Z", { ip: "8.8.8.8" }),
      access(5, "2026-12-05T13:00:04Z", { ip: "8.8.8.8" }),
    ];
    expect(buildRows(e, { collapse: false, fmtTime: fmt })).toHaveLength(5);
    const rows = buildRows(e, { collapse: true, fmtTime: fmt });
    expect(rows.map((r) => r.count)).toEqual([2, 1, 2]);
    expect(rows[0]!.polling).toBe(false);
    expect(rows[0]!.note?.text).toBe("×2 identical requests (13:00:00 → 13:00:01)");
  });

  it("notes response size changes for the same endpoint", () => {
    const rows = buildRows(
      [
        access(1, "2026-12-05T13:00:00Z", { bytes: 4900 }),
        access(2, "2026-12-05T13:00:05Z", { bytes: 5200, ip: "1.1.1.1" }),
      ],
      { collapse: true, fmtTime: fmt },
    );
    expect(rows[1]!.note).toEqual({ kind: "size", text: "Response size changed: 4.8 → 5.1 KB" });
  });

  it("shows the related error under a 5xx", () => {
    const rows = buildRows([access(1, "2026-12-05T13:00:00Z", { status: 500, method: "POST" })], {
      collapse: true,
      fmtTime: fmt,
      errorFor: () => "IntegrityError: duplicate key",
    });
    expect(rows[0]!.note).toEqual({ kind: "error", text: "IntegrityError: duplicate key" });
  });

  it("isPolling needs a steady rhythm", () => {
    expect(isPolling([0, 2000, 4000, 6000]).polling).toBe(true);
    expect(isPolling([0, 100, 9000, 9100, 30000]).polling).toBe(false);
  });
});

describe("search query", () => {
  const e200 = access(1, "2026-12-05T13:00:00Z");
  const e500 = access(2, "2026-12-05T13:00:01Z", {
    status: 502,
    method: "POST",
    path: "/videos/1/approve",
    ip: "10.1.2.3",
  });
  const app: LogEntry = {
    id: 3,
    ts: null,
    service: "worker",
    containerId: "w",
    stream: "err",
    type: "app",
    level: "warn",
    message: "slow query",
    raw: "WARNING slow query",
  };

  it.each([
    ["status:>=400", [false, true, false]],
    ["status:5xx", [false, true, false]],
    ["status:200", [true, false, false]],
    ["path:/videos", [false, true, false]],
    ["path:*approve", [false, true, false]],
    ["path:=/videos", [false, false, false]],
    ["path:=/videos/1/approve", [false, true, false]],
    ["ip:91.123.*", [true, false, false]],
    ["method:post", [false, true, false]],
    ["level:warn", [false, false, true]],
    ["level:>=warn", [false, true, true]],
    ["slow", [false, false, true]],
    ["-status:2xx", [false, true, true]],
    ['"slow query" service:work*', [false, false, true]],
  ])("%s", (q, expected) => {
    const { test } = parseQuery(q);
    expect([e200, e500, app].map(test)).toEqual(expected);
  });

  it("reports invalid filters and keeps free text for highlighting", () => {
    const q = parseQuery("status:abc boom");
    expect(q.invalid).toEqual(["status:abc"]);
    expect(q.text).toEqual(["boom"]);
    expect(parseQuery("  ").empty).toBe(true);
  });
});

describe("display helpers", () => {
  it.each([
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:161.0) Gecko/20100101 Firefox/161.0",
      "Firefox 161 · macOS",
    ],
    ["curl/8.5.0", "curl 8.5"],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      "Edge 131 · Windows",
    ],
    [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      "Safari 18 · iOS",
    ],
    [
      "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36",
      "Chrome 131 · Android",
    ],
    ["python-requests/2.32.3", "python-requests 2.32"],
    [null, "—"],
  ])("%s → %s", (ua, label) => {
    expect(shortUserAgent(ua)).toBe(label);
  });

  it("shortens UUIDs and splits paths", () => {
    expect(shortenIds("/api/admin/videos/4b4d2317-9c1e-4f7a-8b2d-1a2b3c4d36c8")).toBe(
      "/api/admin/videos/4b4d2317…36c8",
    );
    expect(splitPath("/api/admin/videos/4b4d2317-9c1e-4f7a-8b2d-1a2b3c4d36c8")).toEqual({
      head: "/api/admin/videos/",
      tail: "4b4d2317…36c8",
    });
    expect(splitPath("/api/me/?x=1")).toEqual({ head: "/api/", tail: "me/?x=1" });
    expect(splitPath("/")).toEqual({ head: "", tail: "/" });
  });

  it("explains status codes", () => {
    expect(explainStatus(304)).toEqual({
      text: "Not Modified: nothing changed, the browser used its cache. This is normal.",
      tone: "info",
    });
    expect(explainStatus(418).tone).toBe("warn");
  });
});
