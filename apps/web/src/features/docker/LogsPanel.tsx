import { useEffect, useMemo, useRef, useState } from "react";
import type { ContainerLogLine } from "@panel/shared";
import { useServerId, withServer } from "../../api/server-scope";
import { wsUrl } from "../../api/ws";
import { cn } from "../../lib/cn";
import { Icon } from "../../ui/Icon";
import { downloadText } from "../projects/DeployLogView";

const MAX_LINES = 5000;

function highlight(text: string, q: string) {
  if (!q) return text;
  const parts = text.split(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "ig"));
  return parts.map((p, i) => (i % 2 ? <mark key={i} className="bg-[#FDE68A] text-[#0A0A0A]">{p}</mark> : p));
}

/** Streams a container's logs over WebSocket with tail size, follow, search filter and download. */
export function LogsPanel({ containerId, name }: { containerId: string; name: string }) {
  const [tail, setTail] = useState(500);
  const [lines, setLines] = useState<ContainerLogLine[]>([]);
  const [state, setState] = useState<"connecting" | "live" | "ended" | "error">("connecting");
  const [follow, setFollow] = useState(true);
  const [query, setQuery] = useState("");
  const [onlyMatches, setOnlyMatches] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const serverId = useServerId();

  useEffect(() => {
    setLines([]);
    setState("connecting");
    const ws = new WebSocket(wsUrl(withServer(`/ws/containers/${containerId}/logs?tail=${tail}`, serverId)));
    ws.onopen = () => setState("live");
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as { lines?: ContainerLogLine[]; ended?: boolean };
      if (msg.lines) setLines((xs) => [...xs, ...msg.lines!].slice(-MAX_LINES));
      if (msg.ended) setState("ended");
    };
    ws.onerror = () => setState("error");
    ws.onclose = () => setState((s) => (s === "live" ? "ended" : s));
    return () => ws.close();
  }, [containerId, tail, serverId]);

  const visible = useMemo(() => {
    if (!query || !onlyMatches) return lines;
    const q = query.toLowerCase();
    return lines.filter((l) => l.text.toLowerCase().includes(q));
  }, [lines, query, onlyMatches]);

  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [visible, follow]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-line-soft px-5 py-3 text-[13px]">
        <div className="flex h-8 min-w-[200px] flex-1 items-center gap-2 border-[1.5px] border-line-soft px-2.5 focus-within:border-accent">
          <Icon name="search" size={14} className="text-muted" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search logs"
            aria-label="Search logs"
            className="min-w-0 flex-1 bg-transparent outline-none"
          />
          {query && <span className="font-mono text-xs text-muted">{lines.filter((l) => l.text.toLowerCase().includes(query.toLowerCase())).length}</span>}
        </div>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" className="accent-[var(--fg)]" checked={onlyMatches} onChange={(e) => setOnlyMatches(e.target.checked)} />
          Only matches
        </label>
        <label className="flex items-center gap-1.5">
          Tail
          <select
            value={tail}
            onChange={(e) => setTail(Number(e.target.value))}
            className="h-8 border-[1.5px] border-line-soft bg-bg px-1.5 font-mono text-xs"
            aria-label="Lines to load"
          >
            {[100, 500, 2000].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" className="accent-[var(--fg)]" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          Follow
        </label>
        <button
          type="button"
          className="flex cursor-pointer items-center gap-1 hover:text-accent"
          onClick={() => downloadText(lines.map((l) => `${l.t ?? ""} ${l.stream === "err" ? "!" : " "} ${l.text}`).join("\n"), `${name}.log`)}
        >
          <Icon name="download" size={14} /> Download
        </button>
        <span className={cn("ml-auto font-mono text-xs", state === "live" ? "text-live-fg" : state === "error" ? "text-danger" : "text-muted")}>
          {state === "live" ? "● live" : state}
        </span>
      </div>
      <div
        ref={box}
        onWheel={(e) => e.deltaY < 0 && setFollow(false)}
        className="min-h-0 flex-1 overflow-auto bg-[#0A0A0A] py-3 font-mono text-[12.5px] leading-[1.6] text-[#E5E5E5]"
        role="log"
        tabIndex={0}
      >
        {visible.length === 0 && <div className="px-4 text-[#A3A3A3]">{state === "connecting" ? "Connecting…" : query ? "No matching lines." : "No output."}</div>}
        {visible.map((l, i) => (
          <div key={i} className={cn("flex gap-3 px-4 hover:bg-[#171717]", l.stream === "err" && "text-[#FCA5A5]")}>
            <span className="w-[64px] shrink-0 text-[#8a8a8a] select-none">{l.t ? new Date(l.t).toLocaleTimeString([], { hour12: false }) : ""}</span>
            <span className="min-w-0 break-all whitespace-pre-wrap">{highlight(l.text, query)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
