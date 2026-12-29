import { useEffect, useRef, useState } from "react";
import { usePanelUpdate, useStartPanelUpdate } from "../../api/hooks";
import { formatRelative } from "../../lib/format";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Section } from "../../ui/Controls";
import { Callout, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { useToast } from "../../ui/Toast";
import { useSudoRetry } from "../../ui/useSudoRetry";

/** Settings → Updates: pull the panel's latest code from GitHub and redeploy it (install.sh --update). */
export function UpdatePage() {
  const [watching, setWatching] = useState(false);
  const status = usePanelUpdate(watching);
  const start = useStartPanelUpdate();
  const sudo = useSudoRetry(
    "Updating the panel: it pulls the latest code from GitHub, rebuilds and restarts.",
  );
  const { toast } = useToast();
  const s = status.data;
  const running = !!s?.running || (watching && !s?.last?.finishedAt);
  const startedVersion = useRef<string | null>(null);

  // Keep polling while the update runs; the panel restarts midway (requests fail for a minute).
  useEffect(() => {
    if (s?.running) setWatching(true);
    if (watching && s && !s.running && s.last?.finishedAt) {
      setWatching(false);
      if (s.last.exitCode === 0) {
        toast(
          startedVersion.current && startedVersion.current !== s.version
            ? `Updated to ${s.version}`
            : "Panel updated",
        );
        // New web assets: reload once the update is done.
        window.setTimeout(() => window.location.reload(), 1500);
      } else {
        toast("The update failed: see the log", "error");
      }
    }
  }, [s, watching, toast]);

  const update = () => {
    startedVersion.current = s?.version ?? null;
    sudo.run(
      (onError) => start.mutate(undefined, { onSuccess: () => setWatching(true), onError }),
      (e) => toast(e.message, "error"),
    );
  };

  return (
    <div className="max-w-[760px]">
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">Updates</h1>
      <Section
        title="Panel version"
        className="mt-8"
        description="Pulls the newest code of the panel's branch from GitHub, rebuilds the panel and restarts it, the same as running sudo ./install.sh --update on the server. Projects keep running; the panel is unavailable for a minute or two."
      >
        {!s ? (
          <Skeleton className="h-20" />
        ) : (
          <div className="flex flex-col gap-4">
            <div className="border-strong flex flex-wrap items-center justify-between gap-4 px-4 py-4">
              <div className="text-sm">
                <div className="font-medium">VPS master {s.version}</div>
                <div className="font-mono text-[13px] text-muted">
                  {s.branch ?? "?"} · {s.commit ?? "unknown commit"}
                  {s.repoDir ? ` · ${s.repoDir}` : ""}
                </div>
              </div>
              <Button
                variant="primary"
                loading={running || start.isPending}
                disabled={!s.available || running}
                onClick={update}
              >
                <Icon name="download" /> {running ? "Updating…" : "Update from GitHub"}
              </Button>
            </div>
            {!s.available && !running && s.unavailableReason && (
              <Callout tone="warn">
                <Icon name="alert" className="mt-0.5 shrink-0" /> {s.unavailableReason}
              </Callout>
            )}
            {running && (
              <Callout>
                <Icon name="refresh" className="mt-0.5 shrink-0" /> Updating: pulling, building and restarting
                the panel. The page reconnects by itself and reloads when it’s done.
              </Callout>
            )}
          </div>
        )}
      </Section>
      {s?.last && (
        <Section title="Last update">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-[13px] text-muted">
            {s.last.finishedAt === null ? (
              <Badge tone="building">running</Badge>
            ) : s.last.exitCode === 0 ? (
              <Badge tone="live">done</Badge>
            ) : (
              <Badge tone="failed">failed (exit {s.last.exitCode ?? "?"})</Badge>
            )}
            started {formatRelative(s.last.startedAt)}
            {s.last.fromCommit && ` · from ${s.last.fromCommit}`}
          </div>
          <pre className="max-h-[420px] overflow-auto border-strong bg-subtle p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap">
            {s.last.log || "Waiting for output…"}
          </pre>
        </Section>
      )}
      {sudo.dialog}
    </div>
  );
}
