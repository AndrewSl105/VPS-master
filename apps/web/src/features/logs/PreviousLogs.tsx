import { useMemo, useState } from "react";
import type { PreviousLogMetaDto } from "@panel/shared";
import { usePreviousLog, usePreviousLogs } from "../../api/hooks";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Section } from "../../ui/Controls";
import { Skeleton } from "../../ui/Feedback";
import { downloadText } from "../projects/DeployLogView";

const PROBLEM = /\b(error|err|fatal|panic|exception|failed|traceback)\b/i;
const when = (iso: string) => new Date(iso).toLocaleString([], { hour12: false });
const ended = (m: PreviousLogMetaDto) =>
  m.state === "running" ? "replaced while running" : `${m.state}${m.exitCode !== null ? ` (${m.exitCode})` : ""}`;

/**
 * Logs of containers that deploys replaced. Docker deletes a container's log with the container, so the
 * live view above only reaches back to the current one; the deploy saves the tail of the old ones.
 */
export function PreviousLogs({ projectId, service }: { projectId: string; service: string | null }) {
  const [open, setOpen] = useState(false);
  const list = usePreviousLogs(projectId, open);
  const shown = useMemo(() => (list.data ?? []).filter((m) => !service || m.service === service), [list.data, service]);
  const [picked, setPicked] = useState<string | undefined>();
  const current = shown.find((m) => m.id === picked) ?? shown[0];
  const log = usePreviousLog(projectId, open ? current?.id : undefined);

  return (
    <Section
      title="Previous containers"
      description="The last lines of containers that deploys replaced (up to 3 per service). Docker deletes a container's log together with the container; the deploy keeps a copy. Secrets were masked when saved."
      aside={
        <Button icon={open ? "chevronLeft" : "chevronDown"} onClick={() => setOpen((o) => !o)}>
          {open ? "Hide" : "Show"}
        </Button>
      }
    >
      {open && (
        <div className="flex flex-col gap-3">
          {list.isLoading && <Skeleton className="h-[200px]" />}
          {list.data && !shown.length && (
            <p className="text-sm text-muted">
              No saved logs{service ? ` for ${service}` : ""}. They are saved from this panel version on, each time a deploy replaces a container.
            </p>
          )}
          {current && (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <select
                  className="h-9 border-[1.5px] border-line-soft bg-bg px-2 text-sm focus:border-accent focus:outline-none"
                  value={current.id}
                  onChange={(e) => setPicked(e.target.value)}
                  aria-label="Saved log"
                >
                  {shown.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.service} · replaced {when(m.replacedAt)} · {m.lineCount} lines
                    </option>
                  ))}
                </select>
                <Badge tone={current.state === "running" || current.exitCode === 0 ? "stopped" : "failed"}>{ended(current)}</Badge>
                <span className="font-mono text-xs text-muted">
                  {current.containerName} · {current.image}
                </span>
                {log.data && (
                  <Button
                    icon="download"
                    onClick={() =>
                      downloadText(
                        log.data.lines.map((l) => `${l.t ?? ""} ${l.text}`.trim()).join("\n"),
                        `${current.containerName}-${current.replacedAt.slice(0, 19)}.log`,
                      )
                    }
                  >
                    Download
                  </Button>
                )}
              </div>
              {log.isLoading && <Skeleton className="h-[300px]" />}
              {log.data && (
                <pre className="max-h-[480px] overflow-auto border border-line-soft bg-bg p-3 font-mono text-xs leading-5">
                  {log.data.lines.map((l, i) => (
                    <div key={i} className={l.stream === "err" || PROBLEM.test(l.text) ? "text-failed-fg" : undefined}>
                      <span className="select-none text-muted">{l.t ? `${when(l.t)}  ` : ""}</span>
                      {l.text}
                    </div>
                  ))}
                </pre>
              )}
            </>
          )}
        </div>
      )}
    </Section>
  );
}
