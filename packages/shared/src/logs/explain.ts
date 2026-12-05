import type { LogEntry } from "./types";

export type ExplainTone = "ok" | "info" | "warn" | "bad" | "neutral";

/** Plain-language meaning of common HTTP status codes. */
export const STATUS_EXPLAIN: Record<number, [string, ExplainTone]> = {
  100: ["Continue: the server is ready for the request body.", "neutral"],
  101: ["Switching protocols: usually a WebSocket connection being opened. Normal.", "info"],
  200: ["Success: the server returned the data.", "ok"],
  201: ["Created: a new record was saved.", "ok"],
  202: ["Accepted: the request was queued and will be processed later.", "ok"],
  204: ["Success, no content: the action worked and there was nothing to send back.", "ok"],
  206: ["Partial content: part of a file was sent (video seeking or resumed download). Normal.", "ok"],
  301: ["Moved permanently: the client was redirected to a new address.", "info"],
  302: ["Found: temporary redirect, often to a login page or after a form.", "info"],
  303: ["See other: redirect after a form submit. Normal.", "info"],
  304: ["Not Modified: nothing changed, the browser used its cache. This is normal.", "info"],
  307: ["Temporary redirect, keeping the method (POST stays POST).", "info"],
  308: ["Permanent redirect, keeping the method.", "info"],
  400: [
    "Bad request: the client sent something the server couldn't understand. Check the request body or parameters.",
    "warn",
  ],
  401: ["No authorization: request without a session or token. Check who does this.", "warn"],
  403: ["Forbidden: the client is known but not allowed to do this.", "warn"],
  404: ["Not found. Usually not critical: a wrong link, a deleted record or a bot probing.", "warn"],
  405: ["Method not allowed: e.g. a POST to an address that only accepts GET.", "warn"],
  408: ["Request timeout: the client was too slow sending the request.", "warn"],
  409: ["Conflict: the change clashes with the current state (duplicate, edited by someone else).", "warn"],
  410: ["Gone: this resource was removed on purpose.", "warn"],
  413: [
    "Payload too large: the upload is bigger than the server allows. Check the proxy's body size limit.",
    "warn",
  ],
  415: ["Unsupported media type: wrong Content-Type for this endpoint.", "warn"],
  422: ["Validation failed: the data was understood but is invalid (missing or wrong fields).", "warn"],
  429: ["Too many requests: rate limit hit. Something is calling too often.", "warn"],
  499: [
    "Client closed the connection before the server answered (nginx). Often a slow response or a user navigating away.",
    "warn",
  ],
  500: ["Server error: code crashed while handling the request. Worth fixing.", "bad"],
  501: ["Not implemented: the server doesn't support this action.", "bad"],
  502: ["Bad gateway: the proxy couldn't reach the app. Is the container running or restarting?", "bad"],
  503: ["Service unavailable: the app is overloaded, starting up or in maintenance.", "bad"],
  504: ["Gateway timeout: the app took too long to answer and the proxy gave up.", "bad"],
};

export function explainStatus(status: number): { text: string; tone: ExplainTone } {
  const hit = STATUS_EXPLAIN[status];
  if (hit) return { text: hit[0], tone: hit[1] };
  if (status >= 500)
    return { text: `Server error (${status}): the app failed while handling the request.`, tone: "bad" };
  if (status >= 400) return { text: `Client error (${status}): the request was rejected.`, tone: "warn" };
  if (status >= 300) return { text: `Redirect (${status}).`, tone: "info" };
  if (status >= 200) return { text: `Success (${status}).`, tone: "ok" };
  return { text: `Informational (${status}).`, tone: "neutral" };
}

/** Plain-language summary for any entry (used by the details panel). */
export function explainEntry(e: LogEntry): { text: string; tone: ExplainTone } {
  if (e.access) return explainStatus(e.access.status);
  if (e.type === "event") {
    const ev = e.event;
    if (ev?.action === "die" && ev.exitCode === 0)
      return {
        text: "The container finished its work and exited normally (code 0). Expected for init/migration steps.",
        tone: "neutral",
      };
    if (ev?.action === "die" && (ev.exitCode === 137 || ev.exitCode === 143))
      return {
        text: "The container was stopped by a signal: a deploy, restart or manual stop. Code 137 can also mean it ran out of memory.",
        tone: "info",
      };
    if (ev?.action === "die")
      return {
        text: "The container crashed (non-zero exit code). Look at the lines right before this.",
        tone: "bad",
      };
    if (ev?.action === "oom")
      return {
        text: "The kernel killed the process for using too much memory. Raise the memory limit or look for a leak.",
        tone: "bad",
      };
    if (ev?.action === "start") return { text: "The container started.", tone: "ok" };
    if (ev?.action === "health")
      return {
        text: `Docker health check now reports ${ev.detail ?? "a change"}.`,
        tone: ev.detail === "unhealthy" ? "bad" : "ok",
      };
    return { text: e.message, tone: "neutral" };
  }
  switch (e.level) {
    case "fatal":
      return {
        text: "Fatal: the service hit an error it can't recover from. It may have stopped.",
        tone: "bad",
      };
    case "error":
      return {
        text: e.stack?.length
          ? "Error with a stack trace: the code failed here. The last line of the trace names the cause."
          : "Error reported by the service.",
        tone: "bad",
      };
    case "warn":
      return {
        text: "Warning: not a failure, but something is slower or odder than it should be.",
        tone: "warn",
      };
    case "debug":
    case "trace":
      return { text: "Debug output for developers.", tone: "neutral" };
    case "info":
      return { text: "Informational message from the service.", tone: "neutral" };
    default:
      return { text: "Unstructured output: shown as the service wrote it.", tone: "neutral" };
  }
}
