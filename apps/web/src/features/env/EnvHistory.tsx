import { useState } from "react";
import { useNavigate } from "react-router";
import type { ApiError } from "../../api/client";
import { useEnvVersion, useEnvVersions, useRestoreEnv, type EnvScopeRef } from "../../api/hooks";
import { cn } from "../../lib/cn";
import { formatRelative } from "../../lib/format";
import { Button } from "../../ui/Button";
import { Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Modal } from "../../ui/Modal";
import { useToast } from "../../ui/Toast";
import { DiffList } from "./EnvEditor";

export function EnvHistory({ scope, projectSlug }: { scope: EnvScopeRef; projectSlug?: string }) {
  const { data, isPending } = useEnvVersions(scope);
  const [openId, setOpenId] = useState<string | null>(null);
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const detail = useEnvVersion(scope, openId);
  const restore = useRestoreEnv(scope);
  const { toast } = useToast();
  const navigate = useNavigate();

  if (isPending) return <Skeleton className="h-40" />;
  if (!data?.length) return <p className="text-[13px] text-muted">No saved versions yet. Every save creates one.</p>;

  const latest = data[0]?.id;
  const restoring = data.find((v) => v.id === restoreId);

  const doRestore = (redeploy: boolean) =>
    restoreId &&
    restore.mutate(
      { versionId: restoreId, redeploy },
      {
        onSuccess: (r) => {
          setRestoreId(null);
          toast(r.versionId ? `Restored as a new version${r.deploymentId ? " — redeploy queued" : ""}` : "Already identical to the current env");
          if (r.deploymentId && projectSlug) navigate(`/projects/${projectSlug}/deploys/${r.deploymentId}`);
        },
        onError: (e: ApiError) => toast(e.message, "error"),
      },
    );

  return (
    <>
      <ul className="divide-y divide-line-soft border-strong">
        {data.map((v) => {
          const open = openId === v.id;
          const s = v.summary;
          return (
            <li key={v.id}>
              <div className="flex flex-wrap items-center gap-3 px-4 py-3">
                <button
                  type="button"
                  onClick={() => setOpenId(open ? null : v.id)}
                  aria-expanded={open}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
                >
                  <Icon name={open ? "chevronDown" : "chevronRight"} size={14} className="shrink-0 text-muted" />
                  <span className="font-mono text-[13px] font-medium">v{v.version}</span>
                  {v.id === latest && <span className="rounded-xs bg-fg px-1.5 py-px text-[11px] text-bg">current</span>}
                  <span className="font-mono text-xs text-muted">{formatRelative(v.createdAt)}</span>
                  <span className="truncate font-mono text-xs">
                    {s.added.length > 0 && <span className="text-live-fg">+{s.added.length} </span>}
                    {s.changed.length > 0 && <span className="text-building-fg">~{s.changed.length} </span>}
                    {s.removed.length > 0 && <span className="text-failed-fg">−{s.removed.length} </span>}
                    <span className="text-muted">{[...s.added, ...s.changed, ...s.removed].slice(0, 6).join(", ")}</span>
                  </span>
                </button>
                {v.id !== latest && (
                  <Button size="sm" icon="undo" onClick={() => setRestoreId(v.id)}>
                    Restore
                  </Button>
                )}
              </div>
              {open && (
                <div className={cn("border-t border-line-soft bg-subtle px-4 py-3")}>
                  {detail.isPending ? (
                    <Skeleton className="h-16" />
                  ) : detail.data ? (
                    <>
                      <p className="mb-2 text-xs text-muted">Changes compared to the previous version. Secret values are masked.</p>
                      <DiffList lines={detail.data.diff} />
                      {detail.data.groupsBefore.map((g) => g.id).join() !== detail.data.groupsAfter.map((g) => g.id).join() && (
                        <p className="mt-2 font-mono text-xs">
                          groups: {detail.data.groupsBefore.map((g) => g.name).join(", ") || "none"} →{" "}
                          {detail.data.groupsAfter.map((g) => g.name).join(", ") || "none"}
                        </p>
                      )}
                    </>
                  ) : null}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <Modal
        open={!!restoring}
        onOpenChange={(o) => !o && setRestoreId(null)}
        title={`Restore v${restoring?.version}?`}
        description="Replaces the current variables with this version. The current state stays in history as its own version."
        footer={
          <>
            <Button onClick={() => setRestoreId(null)}>Cancel</Button>
            <Button loading={restore.isPending} onClick={() => doRestore(false)}>
              Restore
            </Button>
            {scope.kind === "project" && (
              <Button variant="primary" icon="rocket" loading={restore.isPending} onClick={() => doRestore(true)}>
                Restore & Redeploy
              </Button>
            )}
          </>
        }
      />
    </>
  );
}
