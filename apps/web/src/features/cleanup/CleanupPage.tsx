import { useEmbeddedInServer } from "../../api/server-scope";
import { useEffect, useState } from "react";
import { describeCron, isValidCron, type CleanupItem, type CleanupPlan, type CleanupPolicyDto, type CleanupPolicyInput } from "@panel/shared";
import { useCleanupDryRun, useCleanupHistory, useCleanupPolicy, useCleanupRun, useSaveCleanupPolicy } from "../../api/hooks";
import { cn } from "../../lib/cn";
import { formatBytes, formatRelative } from "../../lib/format";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Section, Switch } from "../../ui/Controls";
import { EmptyState, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Input } from "../../ui/Input";
import { ConfirmDialog } from "../../ui/Modal";
import { useToast } from "../../ui/Toast";

const PRESETS = [
  { label: "Daily 04:00", cron: "0 4 * * *" },
  { label: "Weekly (Sun 04:00)", cron: "0 4 * * 0" },
  { label: "Every 6 hours", cron: "0 */6 * * *" },
];

const KIND_LABEL: Record<CleanupItem["kind"], string> = {
  image: "Image",
  snapshot: "Rollback snapshot",
  container: "Container",
  build_cache: "Build cache",
};

function toInput(p: CleanupPolicyDto): CleanupPolicyInput {
  const { scheduleText: _a, nextRunAt: _b, timezone: _c, ...rest } = p;
  return rest;
}

/** Number input that toggles a nullable rule on/off. */
function Rule({
  title,
  description,
  value,
  onChange,
  unit,
  defaultValue,
  step = 1,
}: {
  title: string;
  description: string;
  value: number | null;
  onChange: (v: number | null) => void;
  unit: string;
  defaultValue: number;
  step?: number;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{title}</div>
        <div className="text-[13px] text-muted">{description}</div>
      </div>
      <div className="flex items-center gap-3">
        {value !== null && (
          <label className="flex items-center gap-2 text-[13px]">
            <Input
              type="number"
              min={step < 1 ? 0.1 : 1}
              step={step}
              value={value}
              onChange={(e) => onChange(e.target.value === "" ? defaultValue : Number(e.target.value))}
              className="h-8 w-20 text-right font-mono"
              aria-label={`${title} (${unit})`}
            />
            <span className="text-muted">{unit}</span>
          </label>
        )}
        <Switch label={title} checked={value !== null} onChange={(on) => onChange(on ? defaultValue : null)} />
      </div>
    </div>
  );
}

export function CleanupPage() {
  const embedded = useEmbeddedInServer();
  const { data, isPending } = useCleanupPolicy();
  const save = useSaveCleanupPolicy();
  const dry = useCleanupDryRun();
  const runNow = useCleanupRun();
  const history = useCleanupHistory();
  const { toast } = useToast();
  const [draft, setDraft] = useState<CleanupPolicyInput | null>(null);
  const [plan, setPlan] = useState<CleanupPlan | null>(null);
  const [confirmRun, setConfirmRun] = useState(false);

  useEffect(() => {
    if (data && !draft) setDraft(toInput(data));
  }, [data, draft]);

  if (isPending || !draft || !data) return <Skeleton className="h-96" />;

  const set = <K extends keyof CleanupPolicyInput>(k: K, v: CleanupPolicyInput[K]) => {
    setDraft({ ...draft, [k]: v });
    setPlan(null);
  };
  const dirty = JSON.stringify(draft) !== JSON.stringify(toInput(data));
  const cronOk = draft.schedule === null || isValidCron(draft.schedule);

  return (
    <div className="max-w-[920px]">
      {embedded ? (
        <h2 className="text-[22px] font-semibold">Cleanup</h2>
      ) : (
        <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">Cleanup</h1>
      )}
      <p className="mt-2 text-muted">Automatic removal of images, containers and build cache. Volumes are never removed automatically.</p>

      <Section title="Schedule" className="mt-8" aside={<Switch label="Run on a schedule" checked={draft.schedule !== null} onChange={(on) => set("schedule", on ? "0 4 * * *" : null)} />}>
        {draft.schedule === null ? (
          <p className="text-[13px] text-muted">Scheduled cleanup is off. You can still run it manually below.</p>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={draft.schedule}
                onChange={(e) => set("schedule", e.target.value)}
                className="h-9 w-48 font-mono"
                aria-label="Cron expression"
                aria-invalid={!cronOk}
                spellCheck={false}
              />
              {PRESETS.map((p) => (
                <button
                  key={p.cron}
                  type="button"
                  onClick={() => set("schedule", p.cron)}
                  className={cn("h-8 cursor-pointer border px-2.5 text-[13px]", draft.schedule === p.cron ? "border-line bg-fg text-bg" : "border-line-soft hover:border-line-strong")}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className={cn("flex items-center gap-2 font-mono text-[13px]", cronOk ? "text-fg" : "text-danger")}>
              <Icon name={cronOk ? "clock" : "alert"} size={14} />
              {describeCron(draft.schedule)} · {data.timezone}
              {!dirty && data.nextRunAt && <span className="text-muted">· next {new Date(data.nextRunAt).toLocaleString([], { hour12: false })}</span>}
            </div>
            <p className="text-xs text-muted">minute hour day month weekday — time zone is set in Settings → Security.</p>
          </div>
        )}
      </Section>

      <Section title="Rules">
        <div className="divide-y divide-line-soft border-strong">
          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
            <div>
              <div className="text-sm font-medium">Delete dangling images</div>
              <div className="text-[13px] text-muted">Untagged layers left behind by rebuilds.</div>
            </div>
            <Switch label="Delete dangling images" checked={draft.danglingImages} onChange={(v) => set("danglingImages", v)} />
          </div>
          <Rule
            title="Keep rollback snapshots per project"
            description="Older snapshot images are removed (also right after each successful deploy). The live one is always kept. Projects can override this."
            value={draft.keepSnapshots}
            onChange={(v) => set("keepSnapshots", v)}
            unit="newest"
            defaultValue={5}
          />
          <Rule
            title="Remove stopped containers"
            description="Only containers outside panel projects and outside running compose projects."
            value={draft.stoppedContainersOlderThanDays}
            onChange={(v) => set("stoppedContainersOlderThanDays", v)}
            unit="days old"
            defaultValue={14}
          />
          <Rule
            title="Clear build cache by age"
            description="Build cache not used for this long."
            value={draft.buildCacheOlderThanDays}
            onChange={(v) => set("buildCacheOlderThanDays", v)}
            unit="days"
            defaultValue={7}
          />
          <Rule
            title="Cap build cache size"
            description="Trims the least recently used cache above this size."
            value={draft.buildCacheMaxGb}
            onChange={(v) => set("buildCacheMaxGb", v)}
            unit="GB"
            defaultValue={10}
            step={0.5}
          />
          <Rule
            title="Remove unused images"
            description="Tagged images no container uses, older than this. Panel and project images are excluded."
            value={draft.unusedImagesOlderThanDays}
            onChange={(v) => set("unusedImagesOlderThanDays", v)}
            unit="days old"
            defaultValue={30}
          />
          <div className="flex items-center gap-2 bg-subtle px-4 py-3 text-[13px] text-muted">
            <Icon name="shield" size={14} /> Never touched: volumes, the panel and Caddy, images used by any container.
          </div>
        </div>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          {dirty && (
            <Button variant="ghost" onClick={() => (setDraft(toInput(data)), setPlan(null))}>
              Discard
            </Button>
          )}
          <Button
            icon="search"
            loading={dry.isPending}
            disabled={!cronOk}
            onClick={() => dry.mutate(draft, { onSuccess: setPlan, onError: (e) => toast(e.message, "error") })}
          >
            Dry run
          </Button>
          <Button
            variant="primary"
            disabled={!dirty || !cronOk}
            loading={save.isPending}
            onClick={() => save.mutate(draft, { onSuccess: (d) => (setDraft(toInput(d)), toast("Cleanup policy saved")), onError: (e) => toast(e.message, "error") })}
          >
            Save policy
          </Button>
        </div>
      </Section>

      {plan && (
        <Section
          title="Dry run"
          description={`${plan.items.length} item(s) · ${formatBytes(plan.totalBytes)} would be freed${dirty ? " (with your unsaved changes)" : ""}`}
          aside={
            !dirty &&
            plan.items.length > 0 && (
              <Button variant="danger" icon="broom" onClick={() => setConfirmRun(true)}>
                Run now
              </Button>
            )
          }
        >
          {plan.items.length === 0 ? (
            <EmptyState title="Nothing to clean up right now." />
          ) : (
            <div className="overflow-x-auto border-strong">
              <table className="w-full min-w-[640px] border-collapse text-[13px]">
                <thead>
                  <tr className="bg-subtle">
                    {["Type", "Item", "Why", "Frees"].map((h, i) => (
                      <th key={h} className={cn("h-9 px-3 font-medium label-mono", i === 3 ? "text-right" : "text-left")}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {plan.items.map((it, i) => (
                    <tr key={`${it.ref}-${i}`}>
                      <td className="h-10 border-t border-line-soft px-3 whitespace-nowrap">{KIND_LABEL[it.kind]}</td>
                      <td className="h-10 max-w-[320px] truncate border-t border-line-soft px-3 font-mono">{it.label}</td>
                      <td className="h-10 border-t border-line-soft px-3 text-muted">{it.reason}</td>
                      <td className="h-10 border-t border-line-soft px-3 text-right font-mono tnum">{it.bytes ? formatBytes(it.bytes) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {dirty && <p className="mt-2 text-[13px] text-muted">Save the policy to run it.</p>}
        </Section>
      )}

      <Section title="History">
        {history.isPending ? (
          <Skeleton className="h-32" />
        ) : !history.data?.length ? (
          <p className="text-[13px] text-muted">No cleanup has run yet.</p>
        ) : (
          <ul className="divide-y divide-line-soft border-strong">
            {history.data.map((r) => (
              <li key={r.id} className="px-4 py-3">
                <details>
                  <summary className="flex cursor-pointer flex-wrap items-center gap-3 text-[13px]">
                    <span className="font-mono text-muted">{new Date(r.startedAt).toLocaleString([], { hour12: false })}</span>
                    <Badge tone={r.errors.length ? "building" : "live"} icon={r.errors.length ? "alert" : "check"}>
                      {r.errors.length ? `${r.errors.length} error(s)` : "OK"}
                    </Badge>
                    <span className="text-muted">{r.trigger === "post_deploy" ? "after deploy" : r.trigger}</span>
                    <span className="font-mono">
                      {r.removed.length} removed · {formatBytes(r.bytesReclaimed)}
                    </span>
                    <span className="text-muted">{formatRelative(r.startedAt)}</span>
                  </summary>
                  <ul className="mt-2 space-y-0.5 font-mono text-xs">
                    {r.removed.map((x, i) => (
                      <li key={i}>
                        − {x.kind} {x.ref} {x.bytes ? `(${formatBytes(x.bytes)})` : ""}
                      </li>
                    ))}
                    {r.errors.map((x, i) => (
                      <li key={`e${i}`} className="text-danger">
                        ! {x.ref}: {x.message}
                      </li>
                    ))}
                  </ul>
                </details>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <ConfirmDialog
        open={confirmRun}
        onOpenChange={setConfirmRun}
        title="Run cleanup now?"
        description={plan ? `Removes ${plan.items.length} item(s), about ${formatBytes(plan.totalBytes)}. The list is recomputed at run time with the saved policy.` : ""}
        confirmLabel="Run cleanup"
        loading={runNow.isPending}
        onConfirm={() =>
          runNow.mutate(undefined, {
            onSuccess: (r) => {
              setConfirmRun(false);
              setPlan(null);
              toast(`Removed ${r.removed.length} item(s), freed ${formatBytes(r.bytesReclaimed)}${r.errors.length ? `, ${r.errors.length} error(s)` : ""}`);
            },
            onError: (e) => (setConfirmRun(false), toast(e.message, "error")),
          })
        }
      />
    </div>
  );
}
