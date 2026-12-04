import { useState } from "react";
import { useAuditLog } from "../../api/hooks";
import { Badge, type BadgeTone } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { EmptyState, Skeleton } from "../../ui/Feedback";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/Table";

const FILTERS = [
  { value: "", label: "All actions" },
  { value: "deploy", label: "Deploys" },
  { value: "rollback", label: "Rollbacks" },
  { value: "env", label: "Environment" },
  { value: "secret", label: "Secret reveals" },
  { value: "container", label: "Containers" },
  { value: "image", label: "Images" },
  { value: "volume", label: "Volumes" },
  { value: "cleanup", label: "Cleanup" },
  { value: "domain", label: "Domains" },
  { value: "project", label: "Projects" },
  { value: "auth", label: "Sign-in & security" },
  { value: "settings", label: "Settings" },
];

function tone(action: string): BadgeTone {
  if (/failed|remove|delete|kill|reveal|disabled/.test(action)) return "failed";
  if (/deploy|rollback|exec/.test(action)) return "building";
  if (/login|setup|enabled|create|add/.test(action)) return "live";
  return "neutral";
}

/** Compact one-line rendering of meta (keys only for env changes; values are never logged). */
function metaText(meta: Record<string, unknown> | null): string {
  if (!meta) return "";
  return Object.entries(meta)
    .filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join("  ");
}

export function AuditPage() {
  const [action, setAction] = useState("");
  const q = useAuditLog(action);
  const entries = q.data?.pages.flatMap((p) => p.entries) ?? [];

  return (
    <>
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">Audit log</h1>
      <p className="mt-2 text-muted">Who did what and when. Secret values never appear here.</p>
      <div className="mt-6">
        <select
          value={action}
          onChange={(e) => setAction(e.target.value)}
          aria-label="Filter by action"
          className="h-9 border-[1.5px] border-line-soft bg-bg px-2 text-sm focus:border-accent focus:outline-none"
        >
          {FILTERS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
      </div>
      <div className="mt-4">
        {q.isPending ? (
          <Skeleton className="h-64" />
        ) : !entries.length ? (
          <EmptyState title="No entries for this filter yet." />
        ) : (
          <Table className="min-w-[900px]">
            <THead>
              <tr>
                <TH>Time</TH>
                <TH>Action</TH>
                <TH>Target</TH>
                <TH>Who</TH>
                <TH>Details</TH>
              </tr>
            </THead>
            <TBody>
              {entries.map((e) => (
                <TR key={e.id}>
                  <TD className="font-mono text-xs text-muted">{new Date(e.at).toLocaleString([], { hour12: false })}</TD>
                  <TD>
                    <Badge tone={tone(e.action)} icon={null}>
                      {e.action}
                    </Badge>
                  </TD>
                  <TD className="max-w-[200px] truncate">{e.targetName ?? (e.targetId ? <span className="font-mono text-xs">{e.targetId}</span> : "—")}</TD>
                  <TD className="font-mono text-xs">
                    {e.actor ?? "—"}
                    {e.ip && <span className="text-muted"> · {e.ip}</span>}
                  </TD>
                  <TD className="max-w-[360px] truncate font-mono text-xs text-muted" title={metaText(e.meta)}>
                    {metaText(e.meta) || "—"}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
        {q.hasNextPage && (
          <div className="mt-4 flex justify-center">
            <Button loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
              Load more
            </Button>
          </div>
        )}
      </div>
    </>
  );
}
