import { useEffect, useRef, useState } from "react";
import { isStackLine, type LogEntry, type ProjectLogMessage } from "@panel/shared";
import { wsUrl } from "../../api/ws";

export type StreamState = "connecting" | "live" | "reconnecting" | "error";

export interface ProjectLogs {
  /** Sorted by time, oldest first. A new array whenever anything changes. */
  entries: LogEntry[];
  state: StreamState;
  /** True once the initial backlog has arrived. */
  loaded: boolean;
  viewerIp: string | null;
  /** Increments on every (re)connection. */
  generation: number;
}

const key = (e: LogEntry) => e.ts ?? "";

/** Inserts keeping time order; almost always an append, so search from the end. */
function insertSorted(arr: LogEntry[], e: LogEntry) {
  const k = key(e);
  let i = arr.length;
  while (i > 0 && key(arr[i - 1]!) > k && k !== "") i--;
  if (i === arr.length) arr.push(e);
  else arr.splice(i, 0, e);
}

/** Drops the oldest entries of any service holding more than `cap` (the Tail setting, per service). */
function prune(arr: LogEntry[], cap: number): LogEntry[] {
  const count = new Map<string, number>();
  for (const e of arr) count.set(e.service, (count.get(e.service) ?? 0) + 1);
  const excess = new Map<string, number>();
  for (const [s, n] of count) if (n > cap) excess.set(s, n - cap);
  if (!excess.size) return arr;
  return arr.filter((e) => {
    const x = excess.get(e.service);
    if (!x) return true;
    excess.set(e.service, x - 1);
    return false;
  });
}

/**
 * Parsed, merged log stream for every container of a project (`/ws/projects/:slug/logs`).
 * Batches incoming messages into one state update per animation frame and reconnects when dropped.
 */
export function useProjectLogs(slug: string, tail: number): ProjectLogs {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [state, setState] = useState<StreamState>("connecting");
  const [loaded, setLoaded] = useState(false);
  const [viewerIp, setViewerIp] = useState<string | null>(null);
  const buf = useRef<LogEntry[]>([]);
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let frame = 0;
    let cancelled = false;
    let attempt = 0;

    const commit = () => {
      frame = 0;
      buf.current = prune(buf.current, tail);
      setEntries(buf.current.slice());
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(commit);
    };

    const connect = () => {
      setGeneration((g) => g + 1);
      buf.current = [];
      setEntries([]);
      setLoaded(false);
      ws = new WebSocket(wsUrl(`/ws/projects/${encodeURIComponent(slug)}/logs?tail=${tail}`));
      ws.onmessage = (m) => {
        const msg = JSON.parse(String(m.data)) as ProjectLogMessage;
        if (msg.type === "hello") {
          setViewerIp(msg.viewerIp);
          setState("live");
          attempt = 0;
        } else if (msg.type === "entries") {
          for (const e of msg.entries) insertSorted(buf.current, e);
          if (msg.backlog) setLoaded(true);
          schedule();
        } else if (msg.type === "append") {
          const arr = buf.current;
          for (let i = arr.length - 1; i >= 0; i--) {
            const e = arr[i]!;
            if (e.id !== msg.id) continue;
            const failed = e.type !== "access" && msg.stack.some(isStackLine);
            arr[i] = {
              ...e,
              stack: [...(e.stack ?? []), ...msg.stack],
              type: e.type === "raw" ? "app" : e.type,
              level: failed && e.level !== "fatal" ? "error" : e.level,
            };
            break;
          }
          schedule();
        } else if (msg.type === "error") {
          setState("error");
        }
      };
      ws.onclose = (ev) => {
        if (cancelled) return;
        if (ev.code === 4404) {
          setState("error");
          return;
        }
        setState("reconnecting");
        attempt++;
        retry = setTimeout(connect, Math.min(10_000, 1000 * 2 ** Math.min(attempt, 4)));
      };
    };
    setState("connecting");
    connect();
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
      if (frame) cancelAnimationFrame(frame);
      ws?.close();
    };
  }, [slug, tail]);

  return { entries, state, loaded, viewerIp, generation };
}
