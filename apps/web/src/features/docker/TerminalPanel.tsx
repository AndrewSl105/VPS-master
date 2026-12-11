import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { withServer } from "../../api/server-scope";
import { wsUrl } from "../../api/ws";
import { cn } from "../../lib/cn";

const CLOSE_REASONS: Record<number, string> = {
  4401: "Password confirmation expired. Confirm it again to open a server shell.",
  4404: "Container not found.",
  4409: "The container is not running.",
  4429: "Too many server shells open (max 5). Close one first.",
  4500: "The shell could not be started.",
};

/** `serverId` omitted = the local server. */
export type TerminalTarget = { kind: "host"; serverId?: string } | { kind: "container"; containerId: string; serverId?: string };

export const terminalWsPath = (t: TerminalTarget) =>
  withServer(t.kind === "host" ? "/ws/host/terminal" : `/ws/containers/${t.containerId}/exec`, t.serverId);

/**
 * xterm.js session over WebSocket (protocol: JSON {type:"input"|"resize"} up, raw output down).
 * `active=false` keeps the session alive while hidden (tabs); it refits when shown again.
 */
export function TerminalPanel({
  target,
  active = true,
  onStatus,
  className,
}: {
  target: TerminalTarget;
  active?: boolean;
  onStatus?: (s: "connecting" | "connected" | "closed") => void;
  className?: string;
}) {
  const el = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const [status, setStatus] = useState("connecting…");
  const path = terminalWsPath(target);
  const statusCb = useRef(onStatus);
  statusCb.current = onStatus;

  useEffect(() => {
    if (!el.current) return;
    const term = new Terminal({
      fontFamily: '"JetBrains Mono Variable", ui-monospace, monospace',
      fontSize: 13,
      cursorBlink: true,
      scrollback: 5000,
      theme: { background: "#0A0A0A", foreground: "#E5E5E5", cursor: "#C4B5FD", selectionBackground: "#4C1D95" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el.current);
    fit.fit();
    fitRef.current = fit;
    termRef.current = term;
    statusCb.current?.("connecting");

    const ws = new WebSocket(wsUrl(path));
    ws.binaryType = "arraybuffer";
    const decoder = new TextDecoder();
    const sendResize = () => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    ws.onopen = () => {
      setStatus("connected");
      statusCb.current?.("connected");
      sendResize();
      term.focus();
    };
    ws.onmessage = (m) => term.write(typeof m.data === "string" ? m.data : decoder.decode(m.data as ArrayBuffer, { stream: true }));
    ws.onclose = (e) => {
      const why =
        e.code === 4403
          ? target.kind === "host"
            ? "The server shell is disabled. Enable it in Settings → Security."
            : "The container terminal is disabled. Enable it in Settings → Security."
          : (CLOSE_REASONS[e.code] ?? (e.code === 1000 ? (e.reason === "idle timeout" ? "Closed after 1 hour without input." : "Session ended.") : "Disconnected."));
      setStatus(why);
      statusCb.current?.("closed");
      term.write(`\r\n\x1b[90m— ${why} —\x1b[0m\r\n`);
    };
    const input = term.onData((data) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: "input", data })));
    const ro = new ResizeObserver(() => {
      if (!el.current?.offsetParent) return; // hidden tab
      fit.fit();
      sendResize();
    });
    ro.observe(el.current);
    const onResize = term.onResize(() => sendResize());

    return () => {
      ro.disconnect();
      input.dispose();
      onResize.dispose();
      ws.close();
      term.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one session per mounted panel
  }, [path]);

  useEffect(() => {
    if (!active) return;
    const id = requestAnimationFrame(() => {
      fitRef.current?.fit();
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [active]);

  return (
    <div className={cn("flex h-full flex-col bg-[#0A0A0A]", className)}>
      <div className="border-b border-[#262626] px-4 py-1.5 font-mono text-xs text-[#A3A3A3]">{status}</div>
      <div ref={el} className="min-h-0 flex-1 p-2" />
    </div>
  );
}
