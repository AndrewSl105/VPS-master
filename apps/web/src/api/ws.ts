import { useEffect, useRef, useState } from "react";
import type { DeployLogEvent } from "@panel/shared";

export function wsUrl(path: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${path}`;
}

/**
 * Streams a deployment log over WebSocket: the server replays the backlog, then sends live events,
 * and closes once the deployment is final. Reconnects (with a fresh replay) if dropped early.
 */
export function useDeployLog(deploymentId: string | undefined) {
  const [events, setEvents] = useState<DeployLogEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const finished = useRef(false);

  useEffect(() => {
    if (!deploymentId) return;
    finished.current = false;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const connect = () => {
      setEvents([]);
      ws = new WebSocket(wsUrl(`/ws/deployments/${deploymentId}/logs`));
      ws.onopen = () => setConnected(true);
      ws.onmessage = (m) => {
        const ev = JSON.parse(String(m.data)) as DeployLogEvent;
        if (ev.type === "status" && ["live", "failed", "cancelled"].includes(ev.status)) finished.current = true;
        setEvents((xs) => [...xs, ev]);
      };
      ws.onclose = () => {
        setConnected(false);
        if (!cancelled && !finished.current) retry = setTimeout(connect, 2000);
      };
    };
    connect();
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
      ws?.close();
    };
  }, [deploymentId]);

  return { events, connected };
}
