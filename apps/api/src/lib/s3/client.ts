import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { amzDate, EMPTY_SHA256, encodePath, sha256Hex, signV4 } from "./sigv4";

/** Where backups go. Works with AWS S3 and S3-compatible stores (MinIO, R2, B2, Wasabi…). */
export interface S3Config {
  /** e.g. https://s3.eu-central-1.amazonaws.com, https://<account>.r2.cloudflarestorage.com, http://minio:9000 */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** true: https://host/bucket/key (MinIO, most self-hosted); false: https://bucket.host/key (AWS default). */
  pathStyle: boolean;
}

export interface S3Object {
  key: string;
  size: number;
  lastModified: Date;
}

export class S3Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const xmlDecode = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");
const xmlEncode = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const tag = (xml: string, name: string) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? xmlDecode(m[1]!) : null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retryable: network errors, 5xx, 429 and S3's throttling codes. */
function retryable(err: unknown): boolean {
  if (err instanceof S3Error) return err.status >= 500 || err.status === 429 || ["SlowDown", "RequestTimeout", "InternalError"].includes(err.code);
  const code = (err as { code?: string }).code ?? "";
  return ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND", "UND_ERR_SOCKET"].includes(code) || /socket hang up|timed out/i.test(String(err));
}

interface Req {
  method: string;
  key?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: Buffer;
  /** Stream the response body instead of buffering it (GET object). */
  stream?: boolean;
}

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  stream?: http.IncomingMessage;
}

export interface S3ClientOptions {
  /** Attempts per request (first try included). */
  attempts?: number;
  /** First backoff; doubles each retry, with jitter, capped at 10 s. */
  backoffMs?: number;
  /** Multipart part size (min 5 MiB on AWS, except the last part). */
  partSize?: number;
  /** Request timeout (no bytes for this long). */
  timeoutMs?: number;
}

/**
 * Minimal S3 client: SigV4-signed PUT / GET / HEAD / DELETE / ListObjectsV2 and multipart uploads that
 * stream (one part in memory at a time), with retries and backoff. Only what panel backups need.
 */
export class S3Client {
  private url: URL;
  readonly attempts: number;
  readonly backoffMs: number;
  readonly partSize: number;
  private timeoutMs: number;

  constructor(
    readonly config: S3Config,
    opts: S3ClientOptions = {},
  ) {
    this.url = new URL(config.endpoint);
    this.attempts = opts.attempts ?? 5;
    this.backoffMs = opts.backoffMs ?? 300;
    this.partSize = opts.partSize ?? 16 * 1024 * 1024;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
  }

  /** Host and canonical path for a key, path-style or virtual-hosted. */
  private target(key?: string): { host: string; path: string } {
    const base = this.url.pathname.replace(/\/$/, "");
    const k = key ? `/${encodePath(key)}` : "";
    if (this.config.pathStyle) return { host: this.url.host, path: `${base}/${encodePath(this.config.bucket)}${k}` };
    return { host: `${this.config.bucket}.${this.url.host}`, path: `${base}${k}` || "/" };
  }

  private once(r: Req): Promise<Res> {
    const { host, path } = this.target(r.key);
    const payloadHash = r.body ? sha256Hex(r.body) : EMPTY_SHA256;
    const date = new Date();
    const headers: Record<string, string> = { ...r.headers, host, "x-amz-date": amzDate(date), "x-amz-content-sha256": payloadHash };
    if (r.body) headers["content-length"] = String(r.body.length);
    const signed = signV4({
      method: r.method,
      path,
      query: r.query,
      headers,
      payloadHash,
      region: this.config.region,
      service: "s3",
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      date,
    });
    const qs = Object.entries(r.query ?? {})
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
    const mod = this.url.protocol === "https:" ? https : http;
    return new Promise<Res>((resolve, reject) => {
      const req = mod.request(
        {
          protocol: this.url.protocol,
          hostname: this.config.pathStyle ? this.url.hostname : `${this.config.bucket}.${this.url.hostname}`,
          port: this.url.port || undefined,
          method: r.method,
          path: `${path}${qs ? `?${qs}` : ""}`,
          headers: { ...headers, authorization: signed.authorization },
          timeout: this.timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (r.stream && status < 300) return resolve({ status, headers: res.headers, body: Buffer.alloc(0), stream: res });
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            const body = Buffer.concat(chunks);
            if (status >= 300) {
              const xml = body.toString("utf8");
              const code = tag(xml, "Code") ?? (status === 404 ? "NotFound" : `HTTP${status}`);
              return reject(new S3Error(status, code, `S3 ${r.method} ${r.key ?? this.config.bucket}: ${tag(xml, "Message") ?? code} (${status})`));
            }
            resolve({ status, headers: res.headers, body });
          });
        },
      );
      req.on("timeout", () => req.destroy(Object.assign(new Error("S3 request timed out"), { code: "ETIMEDOUT" })));
      req.on("error", reject);
      req.end(r.body);
    });
  }

  /** One request with retries (bodies are Buffers, so every attempt can resend them). */
  private async send(r: Req): Promise<Res> {
    let last: unknown;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      try {
        return await this.once(r);
      } catch (err) {
        last = err;
        if (attempt === this.attempts || !retryable(err)) break;
        const wait = Math.min(10_000, this.backoffMs * 2 ** (attempt - 1)) * (0.5 + Math.random() / 2);
        await sleep(wait);
      }
    }
    throw last;
  }

  async putObject(key: string, body: Buffer | string, contentType = "application/octet-stream"): Promise<void> {
    await this.send({ method: "PUT", key, body: Buffer.from(body), headers: { "content-type": contentType } });
  }

  async getObject(key: string): Promise<Readable> {
    const r = await this.send({ method: "GET", key, stream: true });
    return r.stream!;
  }

  async getObjectBuffer(key: string): Promise<Buffer> {
    return (await this.send({ method: "GET", key })).body;
  }

  async headObject(key: string): Promise<{ size: number; lastModified: Date } | null> {
    try {
      const r = await this.send({ method: "HEAD", key });
      return { size: Number(r.headers["content-length"] ?? 0), lastModified: new Date(String(r.headers["last-modified"] ?? 0)) };
    } catch (err) {
      if (err instanceof S3Error && err.status === 404) return null;
      throw err;
    }
  }

  async deleteObject(key: string): Promise<void> {
    await this.send({ method: "DELETE", key });
  }

  /** Every object under a prefix (ListObjectsV2, following continuation tokens). */
  async listObjects(prefix: string): Promise<S3Object[]> {
    const out: S3Object[] = [];
    let token: string | null = null;
    do {
      const query: Record<string, string> = { "list-type": "2", prefix };
      if (token) query["continuation-token"] = token;
      const xml = (await this.send({ method: "GET", query })).body.toString("utf8");
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        out.push({ key: tag(m[1]!, "Key")!, size: Number(tag(m[1]!, "Size") ?? 0), lastModified: new Date(tag(m[1]!, "LastModified") ?? 0) });
      }
      token = tag(xml, "IsTruncated") === "true" ? tag(xml, "NextContinuationToken") : null;
    } while (token);
    return out;
  }

  /**
   * Upload a stream of unknown length. Below one part: a single PUT. Otherwise a multipart upload that
   * holds one part in memory at a time (the source is paused while a part uploads), each part retried
   * on its own, and the upload aborted if anything fails.
   */
  async upload(key: string, source: Readable | AsyncIterable<Uint8Array>, opts: { contentType?: string; onPart?: (n: number, bytes: number) => void } = {}): Promise<{ bytes: number; parts: number }> {
    const contentType = opts.contentType ?? "application/octet-stream";
    const size = this.partSize;
    let buf: Buffer[] = [];
    let buffered = 0;
    let uploadId: string | null = null;
    const etags: string[] = [];
    let total = 0;

    const flush = async (part: Buffer) => {
      if (!uploadId) {
        const xml = (await this.send({ method: "POST", key, query: { uploads: "" }, headers: { "content-type": contentType } })).body.toString("utf8");
        uploadId = tag(xml, "UploadId");
        if (!uploadId) throw new S3Error(500, "NoUploadId", "S3 did not return an UploadId");
      }
      const n = etags.length + 1;
      const r = await this.send({ method: "PUT", key, query: { partNumber: String(n), uploadId }, body: part });
      etags.push(String(r.headers.etag ?? ""));
      opts.onPart?.(n, part.length);
    };

    try {
      for await (const chunk of source) {
        let c = Buffer.from(chunk);
        total += c.length;
        while (buffered + c.length >= size) {
          const take = size - buffered;
          buf.push(c.subarray(0, take));
          c = c.subarray(take);
          const part = Buffer.concat(buf);
          buf = [];
          buffered = 0;
          await flush(part);
        }
        if (c.length) {
          buf.push(c);
          buffered += c.length;
        }
      }
      const rest = Buffer.concat(buf);
      if (!uploadId) {
        await this.send({ method: "PUT", key, body: rest, headers: { "content-type": contentType } });
        return { bytes: total, parts: 1 };
      }
      if (rest.length) await flush(rest);
      const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${xmlEncode(e)}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
      const done = await this.send({ method: "POST", key, query: { uploadId }, body: Buffer.from(xml), headers: { "content-type": "application/xml" } });
      // S3 may answer 200 with an <Error> body when completing fails.
      const body = done.body.toString("utf8");
      if (/<Error>/.test(body)) throw new S3Error(500, tag(body, "Code") ?? "CompleteFailed", tag(body, "Message") ?? "Completing the upload failed");
      return { bytes: total, parts: etags.length };
    } catch (err) {
      if (uploadId) await this.send({ method: "DELETE", key, query: { uploadId } }).catch(() => undefined);
      throw err;
    }
  }

  /** Check credentials and permissions: write, read back and delete a small object. */
  async probe(prefix: string): Promise<void> {
    const key = `${prefix.replace(/\/?$/, "/")}.panel-probe-${crypto.randomBytes(4).toString("hex")}`;
    await this.putObject(key, "ok", "text/plain");
    const back = await this.getObjectBuffer(key);
    if (back.toString() !== "ok") throw new Error("The object read back differs from what was written");
    await this.deleteObject(key);
  }
}
