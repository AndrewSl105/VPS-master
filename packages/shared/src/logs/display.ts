/** Small formatting helpers for log display, shared so they can be unit-tested without a DOM. */

const major = (v: string | undefined) => v?.split(".")[0] ?? "";
const majorMinor = (v: string | undefined) => v?.split(".").slice(0, 2).join(".") ?? "";

function osLabel(ua: string): string | null {
  if (/iPhone|iPad|iPod/.test(ua)) return "iOS";
  if (/Android/.test(ua)) return "Android";
  if (/Mac OS X|Macintosh/.test(ua)) return "macOS";
  if (/Windows/.test(ua)) return "Windows";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Linux/.test(ua)) return "Linux";
  return null;
}

const TOOLS: [RegExp, string][] = [
  [/^curl\/([\d.]+)/, "curl"],
  [/^Wget\/([\d.]+)/, "Wget"],
  [/^python-requests\/([\d.]+)/, "python-requests"],
  [/^python-httpx\/([\d.]+)/, "httpx"],
  [/^aiohttp\/([\d.]+)|Python\/[\d.]+ aiohttp\/([\d.]+)/, "aiohttp"],
  [/^Python-urllib\/([\d.]+)/, "urllib"],
  [/^Go-http-client\/([\d.]+)/, "Go http"],
  [/^okhttp\/([\d.]+)/, "OkHttp"],
  [/^axios\/([\d.]+)/, "axios"],
  [/^node-fetch\/([\d.]+)|^node\/([\d.]+)|^undici/, "Node"],
  [/^PostmanRuntime\/([\d.]+)/, "Postman"],
  [/^insomnia\/([\d.]+)/, "Insomnia"],
  [/^Wget/, "Wget"],
  [/kube-probe\/([\d.]+)/, "kube-probe"],
  [/Uptime-Kuma\/([\d.]+)/, "Uptime Kuma"],
  [/Googlebot\/([\d.]+)/, "Googlebot"],
  [/bingbot\/([\d.]+)/, "Bingbot"],
  [/TelegramBot/, "TelegramBot"],
  [/facebookexternalhit\/([\d.]+)/, "Facebook"],
];

/** "Mozilla/5.0 (Macintosh; …) Firefox/161.0" → "Firefox 161 · macOS"; "curl/8.5.0" → "curl 8.5". */
export function shortUserAgent(ua: string | null | undefined): string {
  if (!ua) return "—";
  for (const [re, name] of TOOLS) {
    const m = re.exec(ua);
    if (m) {
      const v = m.slice(1).find(Boolean);
      return v ? `${name} ${majorMinor(v)}` : name;
    }
  }
  const os = osLabel(ua);
  const withOs = (b: string) => (os ? `${b} · ${os}` : b);
  let m: RegExpExecArray | null;
  if ((m = /Edg(?:e|A|iOS)?\/([\d.]+)/.exec(ua))) return withOs(`Edge ${major(m[1])}`);
  if ((m = /OPR\/([\d.]+)/.exec(ua))) return withOs(`Opera ${major(m[1])}`);
  if ((m = /YaBrowser\/([\d.]+)/.exec(ua))) return withOs(`Yandex ${major(m[1])}`);
  if ((m = /SamsungBrowser\/([\d.]+)/.exec(ua))) return withOs(`Samsung ${major(m[1])}`);
  if ((m = /(?:Firefox|FxiOS)\/([\d.]+)/.exec(ua))) return withOs(`Firefox ${major(m[1])}`);
  if ((m = /(?:Chrome|CriOS)\/([\d.]+)/.exec(ua))) return withOs(`Chrome ${major(m[1])}`);
  if ((m = /Version\/([\d.]+).*Safari\//.exec(ua))) return withOs(`Safari ${major(m[1])}`);
  if (/bot|crawler|spider/i.test(ua)) return ua.split(/[/ ;]/)[0] ?? "Bot";
  const first = /^([\w.-]+)\/([\d.]+)/.exec(ua);
  if (first) return `${first[1]} ${majorMinor(first[2])}`;
  return ua.length > 32 ? `${ua.slice(0, 31)}…` : ua;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_HEX = /\b[0-9a-f]{24,}\b/gi;

/** Shortens UUIDs and long hex ids for display: 4b4d2317-…-…36c8 → "4b4d2317…36c8". */
export function shortenIds(s: string): string {
  return s
    .replace(UUID, (u) => `${u.slice(0, 8)}…${u.slice(-4)}`)
    .replace(LONG_HEX, (u) => `${u.slice(0, 8)}…${u.slice(-4)}`);
}

/** Splits a path for display: muted prefix + highlighted last segment (query string kept with the tail). */
export function splitPath(path: string): { head: string; tail: string } {
  const short = shortenIds(path);
  const q = short.indexOf("?");
  const base = q >= 0 ? short.slice(0, q) : short;
  const trimmed = base.endsWith("/") && base.length > 1 ? base.slice(0, -1) : base;
  const i = trimmed.lastIndexOf("/");
  if (i < 0 || (i === 0 && trimmed.length <= 1)) return { head: "", tail: short };
  return { head: short.slice(0, i + 1), tail: short.slice(i + 1) };
}

export function formatSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1) return "<1 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

export function statusClass(status: number): "2xx" | "3xx" | "4xx" | "5xx" | "1xx" {
  if (status >= 500) return "5xx";
  if (status >= 400) return "4xx";
  if (status >= 300) return "3xx";
  if (status >= 200) return "2xx";
  return "1xx";
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
