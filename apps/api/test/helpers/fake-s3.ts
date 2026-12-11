import crypto from "node:crypto";
import http from "node:http";
import { encodePath, sha256Hex, signV4 } from "../../src/lib/s3/sigv4";

export interface FakeS3 {
  url: string;
  objects: Map<string, { data: Buffer; lastModified: Date }>;
  requests: { method: string; path: string; bytes: number }[];
  /** Answer the next N requests with 503 SlowDown. */
  failNext(n: number): void;
  /** Called with each uploaded part (to check streaming). */
  onPart?: (n: number, bytes: number) => void;
  aborted: string[];
  close(): Promise<void>;
}

/**
 * In-process S3 (path-style, one bucket) for tests: verifies SigV4 signatures and payload hashes like
 * S3 does, supports PUT/GET/HEAD/DELETE, ListObjectsV2 (2 keys per page, to exercise pagination) and
 * multipart uploads, and can inject 503s.
 */
export async function startFakeS3(opts: { bucket: string; accessKeyId: string; secretAccessKey: string; region?: string }): Promise<FakeS3> {
  const objects = new Map<string, { data: Buffer; lastModified: Date }>();
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  const requests: FakeS3["requests"] = [];
  const aborted: string[] = [];
  let failing = 0;
  const fake = {} as FakeS3;

  const xmlError = (res: http.ServerResponse, status: number, code: string, msg: string) => {
    res.writeHead(status, { "content-type": "application/xml" });
    res.end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${msg}</Message></Error>`);
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url!, "http://x");
      requests.push({ method: req.method!, path: url.pathname, bytes: body.length });
      if (failing > 0) {
        failing--;
        return xmlError(res, 503, "SlowDown", "Please reduce your request rate.");
      }
      // ── authentication ──
      const auth = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)/.exec(String(req.headers.authorization ?? ""));
      if (!auth || auth[1] !== opts.accessKeyId) return xmlError(res, 403, "InvalidAccessKeyId", "Unknown key");
      const payloadHash = String(req.headers["x-amz-content-sha256"] ?? "");
      if (payloadHash !== "UNSIGNED-PAYLOAD" && payloadHash !== sha256Hex(body)) return xmlError(res, 400, "XAmzContentSHA256Mismatch", "Payload hash mismatch");
      const headers = Object.fromEntries(auth[4]!.split(";").map((h) => [h, String(req.headers[h] ?? "")]));
      const stamp = String(req.headers["x-amz-date"]);
      const date = new Date(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`);
      const expected = signV4({
        method: req.method!,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers,
        payloadHash,
        region: auth[3]!,
        service: "s3",
        accessKeyId: opts.accessKeyId,
        secretAccessKey: opts.secretAccessKey,
        date,
      });
      if (expected.signature !== auth[5]) return xmlError(res, 403, "SignatureDoesNotMatch", "The request signature we calculated does not match");

      // ── routing (path-style) ──
      const [, bucket, ...rest] = url.pathname.split("/");
      if (decodeURIComponent(bucket ?? "") !== opts.bucket) return xmlError(res, 404, "NoSuchBucket", "No such bucket");
      const key = rest.map(decodeURIComponent).join("/");
      const q = url.searchParams;
      if (!key && req.method === "GET" && q.get("list-type") === "2") {
        const prefix = q.get("prefix") ?? "";
        const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const start = q.get("continuation-token") ? all.indexOf(q.get("continuation-token")!) : 0;
        const page = all.slice(start, start + 2);
        const next = all[start + 2];
        res.writeHead(200, { "content-type": "application/xml" });
        return res.end(
          `<ListBucketResult>${page.map((k) => `<Contents><Key>${k.replace(/&/g, "&amp;")}</Key><LastModified>${objects.get(k)!.lastModified.toISOString()}</LastModified><Size>${objects.get(k)!.data.length}</Size></Contents>`).join("")}<IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}</ListBucketResult>`,
        );
      }
      if (req.method === "POST" && q.has("uploads")) {
        const id = crypto.randomBytes(8).toString("hex");
        uploads.set(id, { key, parts: new Map() });
        res.writeHead(200);
        return res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      if (req.method === "PUT" && q.has("uploadId")) {
        const up = uploads.get(q.get("uploadId")!);
        if (!up) return xmlError(res, 404, "NoSuchUpload", "No such upload");
        const n = Number(q.get("partNumber"));
        up.parts.set(n, body);
        fake.onPart?.(n, body.length);
        res.writeHead(200, { etag: `"${crypto.createHash("md5").update(body).digest("hex")}"` });
        return res.end();
      }
      if (req.method === "POST" && q.has("uploadId")) {
        const up = uploads.get(q.get("uploadId")!);
        if (!up) return xmlError(res, 404, "NoSuchUpload", "No such upload");
        const nums = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
        objects.set(up.key, { data: Buffer.concat(nums.map((n) => up.parts.get(n)!)), lastModified: new Date() });
        uploads.delete(q.get("uploadId")!);
        res.writeHead(200);
        return res.end(`<CompleteMultipartUploadResult><Key>${up.key}</Key></CompleteMultipartUploadResult>`);
      }
      if (req.method === "DELETE" && q.has("uploadId")) {
        aborted.push(q.get("uploadId")!);
        uploads.delete(q.get("uploadId")!);
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "PUT") {
        objects.set(key, { data: body, lastModified: new Date() });
        res.writeHead(200, { etag: '"x"' });
        return res.end();
      }
      const obj = objects.get(key);
      if (req.method === "DELETE") {
        objects.delete(key);
        res.writeHead(204);
        return res.end();
      }
      if (!obj) return xmlError(res, 404, "NoSuchKey", "The specified key does not exist.");
      res.writeHead(200, { "content-length": obj.data.length, "last-modified": obj.lastModified.toUTCString() });
      res.end(req.method === "HEAD" ? undefined : obj.data);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  Object.assign(fake, {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    objects,
    requests,
    aborted,
    failNext: (n: number) => (failing = n),
    close: () => new Promise<void>((r) => server.close(() => r())),
  });
  return fake;
}

export { encodePath };
