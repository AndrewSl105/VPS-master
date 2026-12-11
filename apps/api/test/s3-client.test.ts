import crypto from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { S3Client, S3Error, type S3Config } from "../src/lib/s3/client";
import { startFakeS3, type FakeS3 } from "./helpers/fake-s3";

const creds = { accessKeyId: "AKTEST", secretAccessKey: "secret/with+chars" };
let s3: FakeS3;
let cfg: S3Config;

beforeAll(async () => {
  s3 = await startFakeS3({ bucket: "backups", ...creds });
  cfg = { endpoint: s3.url, region: "eu-central-1", bucket: "backups", pathStyle: true, ...creds };
});
afterAll(() => s3.close());

/** n bytes of deterministic data in small chunks, recording how much was produced. */
function source(n: number, chunk = 7 * 1024) {
  const seen = { produced: 0 };
  const hash = crypto.createHash("sha256");
  async function* gen() {
    for (let off = 0; off < n; off += chunk) {
      const b = crypto.createHash("sha256").update(String(off)).digest();
      const piece = Buffer.alloc(Math.min(chunk, n - off), b);
      hash.update(piece);
      seen.produced += piece.length;
      yield piece;
    }
  }
  return { stream: Readable.from(gen()), seen, digest: () => hash.digest("hex") };
}

describe("S3 client (against an in-process S3 that checks SigV4)", () => {
  it("puts, reads, lists (paginated), heads and deletes; keys with spaces and unicode", async () => {
    const c = new S3Client(cfg);
    for (const k of ["panel/a b.txt", "panel/b+c.txt", "panel/день.txt", "other/x"]) await c.putObject(k, `data of ${k}`);
    expect((await c.getObjectBuffer("panel/день.txt")).toString()).toBe("data of panel/день.txt");
    const list = await c.listObjects("panel/");
    expect(list.map((o) => o.key)).toEqual(["panel/a b.txt", "panel/b+c.txt", "panel/день.txt"]); // 2 pages
    expect((await c.headObject("panel/a b.txt"))?.size).toBe("data of panel/a b.txt".length);
    await c.deleteObject("panel/a b.txt");
    expect(await c.headObject("panel/a b.txt")).toBeNull();
  });

  it("does not retry a bad signature", async () => {
    const c = new S3Client({ ...cfg, secretAccessKey: "wrong" }, { backoffMs: 1 });
    const before = s3.requests.length;
    await expect(c.putObject("x", "y")).rejects.toMatchObject({ status: 403, code: "SignatureDoesNotMatch" });
    expect(s3.requests.length - before).toBe(1);
  });

  it("retries throttling and 5xx with backoff, then gives up", async () => {
    const c = new S3Client(cfg, { backoffMs: 1, attempts: 4 });
    s3.failNext(3);
    await c.putObject("retry/ok", "fine");
    expect(s3.objects.get("retry/ok")?.data.toString()).toBe("fine");
    s3.failNext(10);
    await expect(c.putObject("retry/never", "x")).rejects.toBeInstanceOf(S3Error);
    s3.failNext(0);
  });

  it("uploads a stream as multipart, one part in memory at a time", async () => {
    const partSize = 64 * 1024;
    const c = new S3Client(cfg, { partSize, backoffMs: 1 });
    const src = source(1024 * 1024 + 123);
    let maxAhead = 0;
    let uploaded = 0;
    s3.onPart = (_n, bytes) => {
      // When a part arrives, the source has been read at most one part (+ one chunk) beyond it.
      maxAhead = Math.max(maxAhead, src.seen.produced - uploaded - bytes);
      uploaded += bytes;
    };
    const r = await c.upload("big/archive.bin", src.stream);
    s3.onPart = undefined;
    expect(r.parts).toBe(Math.ceil((1024 * 1024 + 123) / partSize));
    expect(r.bytes).toBe(1024 * 1024 + 123);
    expect(maxAhead).toBeLessThanOrEqual(partSize + 7 * 1024);
    expect(crypto.createHash("sha256").update(s3.objects.get("big/archive.bin")!.data).digest("hex")).toBe(src.digest());
    const maxBody = Math.max(...s3.requests.filter((q) => q.path.endsWith("archive.bin")).map((q) => q.bytes));
    expect(maxBody).toBeLessThanOrEqual(partSize);
  });

  it("retries a failed part, and aborts the upload when it keeps failing", async () => {
    const c = new S3Client(cfg, { partSize: 16 * 1024, backoffMs: 1, attempts: 3 });
    let failedOnce = false;
    s3.onPart = (n) => {
      if (n === 2 && !failedOnce) {
        failedOnce = true;
        s3.failNext(1); // the next request (part 3) gets a 503 and is retried
      }
    };
    await c.upload("parts/retry", source(80 * 1024).stream);
    expect(s3.objects.get("parts/retry")?.data.length).toBe(80 * 1024);
    s3.onPart = (n) => n === 2 && s3.failNext(3); // all 3 attempts of part 3 fail; the abort then goes through
    await expect(c.upload("parts/fail", source(80 * 1024).stream)).rejects.toBeInstanceOf(S3Error);
    s3.onPart = undefined;
    s3.failNext(0);
    expect(s3.aborted.length).toBe(1);
    expect(s3.objects.has("parts/fail")).toBe(false);
  });

  it("small streams are a single PUT; probe writes, reads back and deletes", async () => {
    const c = new S3Client(cfg, { partSize: 1024 * 1024 });
    const r = await c.upload("small/x", source(10_000).stream);
    expect(r.parts).toBe(1);
    await c.probe("panel");
    expect([...s3.objects.keys()].some((k) => k.includes(".panel-probe-"))).toBe(false);
  });

  it("builds virtual-hosted and path-style URLs", () => {
    const target = (c: S3Client, k: string) => (c as unknown as { target(k: string): { host: string; path: string } }).target(k);
    expect(target(new S3Client({ ...cfg, endpoint: "https://s3.eu-central-1.amazonaws.com", pathStyle: false }), "panel/a b")).toEqual({
      host: "backups.s3.eu-central-1.amazonaws.com",
      path: "/panel/a%20b",
    });
    expect(target(new S3Client({ ...cfg, endpoint: "http://minio:9000", pathStyle: true }), "panel/x")).toEqual({ host: "minio:9000", path: "/backups/panel/x" });
  });
});
