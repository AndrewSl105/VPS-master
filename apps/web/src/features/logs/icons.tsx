import type { ReactNode } from "react";
import type { LogEntry } from "@panel/shared";

type P = { size?: number; color: string; label?: string };

const svg = (path: ReactNode) =>
  function LevelIcon({ size = 16, color, label }: P) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke={color}
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="shrink-0"
        {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      >
        {path}
      </svg>
    );
  };

export const ErrorIcon = svg(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v6M12 16.5v.5" />
  </>,
);
export const WarnIcon = svg(
  <>
    <path d="M12 3l10 18H2z" />
    <path d="M12 10v4M12 17.5v.5" />
  </>,
);
export const InfoIcon = svg(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v6M12 7.5v.5" />
  </>,
);
export const DebugIcon = svg(<circle cx="12" cy="12" r="3" />);
export const CheckIcon = svg(<path d="M5 12l5 5 9-10" />);
export const PlayIcon = svg(<path d="M8 5l11 7-11 7z" />);
export const StopIcon = svg(<rect x="6" y="6" width="12" height="12" rx="2" />);
export const DeployIcon = svg(<path d="M12 2v14M6 10l6 6 6-6M4 21h16" />);
export const ChevronIcon = svg(<path d="M9 6l6 6-6 6" />);
export const HeartIcon = svg(<path d="M3 12h4l2-5 4 10 2-5h6" />);

/** Icon for an entry in the all-services stream. */
export function EntryIcon({ e }: { e: LogEntry }) {
  if (e.type === "event") {
    const a = e.event?.action;
    if (a === "start") return <PlayIcon color="#4ade80" label="Container started" />;
    if (a === "health")
      return <HeartIcon color={e.level === "error" ? "#f87171" : "#8a8a8a"} label="Health check" />;
    return <StopIcon color={e.level === "error" ? "#f87171" : "#8a8a8a"} label="Container stopped" />;
  }
  if (e.access) {
    const s = e.access.status;
    if (s >= 500) return <ErrorIcon color="#f87171" label={`HTTP ${s}, server error`} />;
    if (s >= 400) return <WarnIcon color="#fbbf24" label={`HTTP ${s}, client error`} />;
    return <CheckIcon color={s >= 300 ? "#93c5fd" : "#4ade80"} label={`HTTP ${s}`} />;
  }
  switch (e.level) {
    case "fatal":
    case "error":
      return <ErrorIcon color="#f87171" label="Error" />;
    case "warn":
      return <WarnIcon color="#fbbf24" label="Warning" />;
    case "debug":
    case "trace":
      return <DebugIcon color="#8a8a8a" label="Debug" />;
    case "info":
      return <InfoIcon color="#a3a3a3" label="Info" />;
    default:
      return <DebugIcon color="#525252" label="Output" />;
  }
}
