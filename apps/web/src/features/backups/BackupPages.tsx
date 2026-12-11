import { Fragment, useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import type { BackupRunDto, BackupStorageInput, ProjectBackupPolicy, SnapshotDto } from "@panel/shared";
import type { ApiError } from "../../api/client";
import { useBackupMutations, useBackupProjects, useBackupRuns, useBackupSettings, usePanelBackups, useProjectBackup, useProjectBackupMutations, useSnapshots } from "../../api/backups";
import { cn } from "../../lib/cn";
import { formatBytes, formatRelative } from "../../lib/format";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { CopyField, Section, Switch } from "../../ui/Controls";
import { Callout, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Field, Input } from "../../ui/Input";
import { Modal } from "../../ui/Modal";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/Table";
import { useToast } from "../../ui/Toast";
import { useSudoRetry } from "../../ui/useSudoRetry";
import { useProjectContext } from "../projects/ProjectLayout";

const H1 = "text-[40px] leading-tight font-semibold tracking-[-0.02em]";

function RunStatus({ run }: { run: BackupRunDto }) {
  if (run.status === "running") return <Badge tone="building">Running</Badge>;
  if (run.status === "ok") return <Badge tone="live">OK</Badge>;
  return <Badge tone="failed">Failed</Badge>;
}

function RunsTable({ runs, showProject, projectNames }: { runs: BackupRunDto[]; showProject?: boolean; projectNames?: Map<string, string> }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!runs.length) return <p className="text-sm text-muted">No runs yet.</p>;
  return (
    <Table>
      <THead>
        <TR>
          <TH>Started</TH>
          <TH>What</TH>
          <TH>Status</TH>
          <TH>Size</TH>
          <TH />
        </TR>
      </THead>
      <TBody>
        {runs.map((r) => (
          <Fragment key={r.id}>
            <TR>
              <TD className="font-mono text-xs">{formatRelative(r.startedAt)}</TD>
              <TD>
                {r.kind === "panel" ? "Panel (panel.db + .env.panel)" : r.kind === "restore" ? "Restore" : "Backup"}
                {showProject && r.projectId && <span className="text-muted"> · {projectNames?.get(r.projectId) ?? r.projectId}</span>}
                {r.results.length > 0 && <span className="text-muted"> · {r.results.map((x) => x.target).join(", ")}</span>}
              </TD>
              <TD>
                <RunStatus run={r} />
                {r.error && <div className="mt-1 max-w-[420px] text-xs text-failed-fg">{r.error}</div>}
              </TD>
              <TD className="font-mono text-xs">{r.bytes != null ? formatBytes(r.bytes) : ""}</TD>
              <TD>
                {r.log && (
                  <button type="button" className="cursor-pointer text-xs text-accent" onClick={() => setOpen(open === r.id ? null : r.id)}>
                    {open === r.id ? "Hide log" : "Log"}
                  </button>
                )}
              </TD>
            </TR>
            {open === r.id && (
              <TR>
                <TD colSpan={5}>
                  <pre className="max-h-[320px] overflow-auto bg-[#0A0A0A] p-3 font-mono text-[12px] whitespace-pre-wrap text-[#E5E5E5]">{r.log}</pre>
                </TD>
              </TR>
            )}
          </Fragment>
        ))}
      </TBody>
    </Table>
  );
}

// ───────────── Settings → Backups ─────────────

export function BackupsSettingsPage() {
  const settings = useBackupSettings();
  const s = settings.data;
  const ready = !!s?.storage && !!s?.recipient;
  const runs = useBackupRuns();
  const projects = useBackupProjects();
  const names = new Map((projects.data ?? []).map((p) => [p.id, p.name]));

  return (
    <>
      <h1 className={H1}>Backups</h1>
      <div className="mt-4 max-w-[760px]">
        <Callout>
          <Icon name="shield" className="mt-0.5 shrink-0" />
          <span>
            Project data (volumes, databases, ./data) is backed up <strong>on each server</strong> by restic, straight to your S3 storage: incremental and
            encrypted. It never passes through the panel and is never stored on it. The panel backs up only its own state (panel.db + .env.panel), encrypted with
            your backup key.
          </span>
        </Callout>
      </div>
      {settings.isPending ? (
        <Skeleton className="mt-8 h-64" />
      ) : (
        <>
          <StorageSection />
          <KeySection />
          <PanelBackupSection enabled={ready} />
          <Section title="Projects" description="What each project backs up is set on its Backups tab.">
            {projects.data?.length ? (
              <Table>
                <THead>
                  <TR>
                    <TH>Project</TH>
                    <TH>Schedule</TH>
                    <TH>What</TH>
                    <TH>Last run</TH>
                  </TR>
                </THead>
                <TBody>
                  {projects.data.map((p) => (
                    <TR key={p.id}>
                      <TD>
                        <Link to={`/projects/${p.slug}/backups`}>{p.name}</Link>
                      </TD>
                      <TD className="font-mono text-xs">{p.policy.enabled ? (p.policy.schedule ?? "manual") : <span className="text-muted">off</span>}</TD>
                      <TD className="text-xs text-muted">{p.policy.targets.join(", ")}</TD>
                      <TD>{p.lastRun ? <RunStatus run={p.lastRun} /> : <span className="text-xs text-muted">never</span>}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            ) : (
              <p className="text-sm text-muted">No projects.</p>
            )}
          </Section>
          <Section title="Recent runs">{runs.data ? <RunsTable runs={runs.data} showProject projectNames={names} /> : <Skeleton className="h-32" />}</Section>
        </>
      )}
    </>
  );
}

function StorageSection() {
  const { data } = useBackupSettings();
  const m = useBackupMutations();
  const { toast } = useToast();
  const sudo = useSudoRetry("Changing where backups are stored.");
  const st = data?.storage;
  const [f, setF] = useState({ endpoint: "", region: "us-east-1", bucket: "", prefix: "panel", accessKeyId: "", secretAccessKey: "" });
  const [pathStyle, setPathStyle] = useState(true);
  useEffect(() => {
    if (st) {
      setF({ endpoint: st.endpoint, region: st.region, bucket: st.bucket, prefix: st.prefix, accessKeyId: st.accessKeyId, secretAccessKey: "" });
      setPathStyle(st.pathStyle);
    }
  }, [st]);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const body = (): BackupStorageInput => ({ ...f, pathStyle, secretAccessKey: f.secretAccessKey || undefined });

  const save = (e: FormEvent) => {
    e.preventDefault();
    sudo.run((onError) => m.saveStorage.mutate(body(), { onSuccess: () => toast("Storage saved"), onError }), (err) => toast(err.message, "error"));
  };
  const test = () =>
    m.testStorage.mutate(body(), {
      onSuccess: (r) => toast(r.ok ? "Storage works: wrote, read back and deleted a test object" : `Storage test failed: ${r.error}`, r.ok ? "default" : "error"),
      onError: (err) => toast(err.message, "error"),
    });

  return (
    <Section title="Storage" description="Any S3-compatible storage: AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO…">
      <form onSubmit={save} className="flex max-w-[760px] flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-[1fr_160px]">
          <Field label="Endpoint" hint="e.g. https://s3.eu-central-1.amazonaws.com or https://minio.example.com">
            {(p) => <Input {...p} value={f.endpoint} onChange={set("endpoint")} placeholder="https://" required />}
          </Field>
          <Field label="Region">{(p) => <Input {...p} value={f.region} onChange={set("region")} />}</Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Bucket">{(p) => <Input {...p} value={f.bucket} onChange={set("bucket")} required />}</Field>
          <Field label="Folder in the bucket">{(p) => <Input {...p} value={f.prefix} onChange={set("prefix")} />}</Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Access key ID">{(p) => <Input {...p} value={f.accessKeyId} onChange={set("accessKeyId")} autoComplete="off" required />}</Field>
          <Field label="Secret access key" hint={st?.hasSecret ? "Stored (encrypted). Leave empty to keep it." : undefined}>
            {(p) => <Input {...p} type="password" value={f.secretAccessKey} onChange={set("secretAccessKey")} autoComplete="new-password" placeholder={st?.hasSecret ? "unchanged" : ""} />}
          </Field>
        </div>
        <label className="flex items-center gap-3 text-sm">
          <Switch checked={pathStyle} onChange={setPathStyle} label="Path-style addressing" /> Path-style URLs (https://host/bucket/…; needed by MinIO and most self-hosted stores)
        </label>
        <div className="flex gap-2">
          <Button type="submit" variant="primary" loading={m.saveStorage.isPending}>
            Save
          </Button>
          <Button type="button" loading={m.testStorage.isPending} onClick={test}>
            Test
          </Button>
        </div>
      </form>
      {sudo.dialog}
    </Section>
  );
}

function KeySection() {
  const { data } = useBackupSettings();
  const m = useBackupMutations();
  const { toast } = useToast();
  const sudo = useSudoRetry("Creating the backup key.");
  const [shown, setShown] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const create = (replace: boolean) =>
    sudo.run(
      (onError) =>
        m.createKey.mutate(
          { replace },
          {
            onSuccess: (r) => {
              setConfirmReplace(false);
              setSaved(false);
              setShown(r.identity);
            },
            onError,
          },
        ),
      (e) => toast(e.message, "error"),
    );

  return (
    <Section title="Backup key" description="Encrypts the panel's own backups (age). The panel keeps only the public part.">
      <div className="flex max-w-[760px] flex-col gap-3 text-sm">
        {data?.recipient ? (
          <>
            <p>
              Public key: <span className="font-mono text-xs break-all">{data.recipient}</span>
            </p>
            <div>
              <Button size="sm" onClick={() => setConfirmReplace(true)}>
                Replace key…
              </Button>
            </div>
          </>
        ) : (
          <div>
            <Button variant="primary" onClick={() => create(false)}>
              <Icon name="key" /> Create backup key
            </Button>
          </div>
        )}
      </div>
      <Modal
        open={confirmReplace}
        onOpenChange={setConfirmReplace}
        title="Replace the backup key?"
        description="New panel backups will use the new key. Backups made so far can still only be restored with the old key: keep it as long as you keep those backups."
        footer={
          <>
            <Button onClick={() => setConfirmReplace(false)}>Cancel</Button>
            <Button variant="danger" loading={m.createKey.isPending} onClick={() => create(true)}>
              Replace
            </Button>
          </>
        }
      />
      <Modal
        open={!!shown}
        onOpenChange={(o) => !o && saved && setShown(null)}
        title="Save your backup key now"
        footer={
          <Button variant="primary" disabled={!saved} onClick={() => setShown(null)}>
            Done
          </Button>
        }
      >
        <div className="flex flex-col gap-4 text-sm">
          <Callout tone="warn">
            <Icon name="alert" className="mt-0.5 shrink-0" />
            <span>
              <strong>This is shown only once.</strong> The panel does not keep it. Without this key the panel backups <strong>cannot be restored</strong>: not
              by you, not by anyone. Store it in a password manager, away from this server.
            </span>
          </Callout>
          {shown && <CopyField label="Backup key (secret)" value={shown} />}
          <label className="flex cursor-pointer items-center gap-2">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="accent-[var(--fg)]" />I saved the key somewhere safe
          </label>
        </div>
      </Modal>
      {sudo.dialog}
    </Section>
  );
}

function PanelBackupSection({ enabled }: { enabled: boolean }) {
  const { data } = useBackupSettings();
  const m = useBackupMutations();
  const list = usePanelBackups(enabled);
  const { toast } = useToast();
  const [schedule, setSchedule] = useState("");
  const [keep, setKeep] = useState("14");
  useEffect(() => {
    if (data) {
      setSchedule(data.panel.schedule ?? "");
      setKeep(String(data.panel.keep));
    }
  }, [data]);

  return (
    <Section
      title="Panel backups"
      description="panel.db (projects, env, servers, keys — all encrypted) + .env.panel, as one age-encrypted archive."
      aside={
        <Button
          size="sm"
          disabled={!enabled}
          loading={m.runPanel.isPending}
          onClick={() => m.runPanel.mutate(undefined, { onSuccess: () => toast("Panel backup started"), onError: (e) => toast(e.message, "error") })}
        >
          <Icon name="upload" /> Back up now
        </Button>
      }
    >
      {!enabled && <p className="mb-4 text-sm text-muted">Set up the storage and the backup key first.</p>}
      <form
        className="flex flex-wrap items-end gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          m.savePanelPolicy.mutate({ schedule: schedule.trim() || null, keep: Number(keep) || 14 }, { onSuccess: () => toast("Saved"), onError: (err) => toast(err.message, "error") });
        }}
      >
        <Field label="Schedule (cron)" hint="Empty = only manual. e.g. 30 3 * * * (daily 03:30)">
          {(p) => <Input {...p} className="w-[220px] font-mono" value={schedule} onChange={(e) => setSchedule(e.target.value)} />}
        </Field>
        <Field label="Keep last">{(p) => <Input {...p} className="w-[100px]" inputMode="numeric" value={keep} onChange={(e) => setKeep(e.target.value)} />}</Field>
        <Button type="submit" loading={m.savePanelPolicy.isPending}>
          Save
        </Button>
      </form>
      {enabled && (
        <div className="mt-6">
          {list.isPending ? (
            <Skeleton className="h-24" />
          ) : list.error ? (
            <p className="text-sm text-failed-fg">{(list.error as ApiError).message}</p>
          ) : list.data?.length ? (
            <Table>
              <THead>
                <TR>
                  <TH>Backup</TH>
                  <TH>Size</TH>
                  <TH />
                </TR>
              </THead>
              <TBody>
                {list.data.map((b) => (
                  <TR key={b.key}>
                    <TD className="font-mono text-xs">{b.key.split("/").pop()}</TD>
                    <TD className="font-mono text-xs">{formatBytes(b.size)}</TD>
                    <TD>
                      <a href={`/api/backups/panel/download?key=${encodeURIComponent(b.key)}`} className="text-xs">
                        Download (encrypted)
                      </a>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          ) : (
            <p className="text-sm text-muted">No panel backups yet.</p>
          )}
        </div>
      )}
      <details className="mt-6 max-w-[760px] text-sm">
        <summary className="cursor-pointer font-medium">How to restore the panel</summary>
        <div className="mt-3 flex flex-col gap-3 text-muted">
          <p>On a server with this repository (the same one, or a new one after a disaster), with the panel installed:</p>
          <CopyField label="From a downloaded backup file" value="sudo ./install.sh --restore ./panel-…tar.gz.age" />
          <CopyField
            label="Or the newest backup straight from S3"
            value="sudo S3_ENDPOINT=https://… S3_BUCKET=… S3_PREFIX=panel AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… ./install.sh --restore-latest"
          />
          <p>
            It stops the panel, asks for the <strong>backup key</strong>, restores panel.db and .env.panel (the current files are kept as *.pre-restore-…), and
            starts the panel again. Servers, projects and their settings come back; project data is restored per project from its Backups tab.
          </p>
        </div>
      </details>
    </Section>
  );
}

// ───────────── Project → Backups ─────────────

export function ProjectBackupsTab() {
  const { project } = useProjectContext();
  const q = useProjectBackup(project.id);
  const settings = useBackupSettings();
  const m = useProjectBackupMutations(project.id);
  const { toast } = useToast();
  const [policy, setPolicy] = useState<ProjectBackupPolicy | null>(null);
  const [showSnapshots, setShowSnapshots] = useState(false);
  const snapshots = useSnapshots(project.id, showSnapshots);
  const [restoring, setRestoring] = useState<SnapshotDto | null>(null);
  useEffect(() => {
    if (q.data && !policy) setPolicy(q.data.policy);
  }, [q.data, policy]);

  if (q.isPending || !policy) return <Skeleton className="h-64" />;
  const hasStorage = !!settings.data?.storage;
  const toggle = (t: string) => setPolicy({ ...policy, targets: policy.targets.includes(t) ? policy.targets.filter((x) => x !== t) : [...policy.targets, t] });
  const num = (k: "keepDaily" | "keepWeekly" | "keepMonthly") => (e: { target: { value: string } }) => setPolicy({ ...policy, [k]: Number(e.target.value) || 0 });

  return (
    <>
      {!hasStorage && (
        <Callout tone="warn">
          <Icon name="alert" className="mt-0.5 shrink-0" /> Set up backup storage first in <Link to="/settings/backups">Settings → Backups</Link>.
        </Callout>
      )}
      <Section
        title="What to back up"
        description="Runs on the project's server: restic sends the data straight to your S3 storage, incremental and encrypted. Nothing goes through the panel."
        aside={
          <Button
            size="sm"
            disabled={!hasStorage || !q.data?.policy.targets.length}
            loading={m.run.isPending}
            onClick={() => m.run.mutate(undefined, { onSuccess: () => toast("Backup started"), onError: (e) => toast(e.message, "error") })}
          >
            <Icon name="upload" /> Back up now
          </Button>
        }
      >
        <div className="flex max-w-[760px] flex-col gap-5">
          {q.data?.targets === null ? (
            <p className="text-sm text-muted">The server is unreachable, so the list of volumes can't be read right now.</p>
          ) : (
            <div className="flex flex-col gap-2 text-sm">
              {q.data?.targets?.map((t) => (
                <label key={t.target} className="flex cursor-pointer items-start gap-2.5">
                  <input type="checkbox" checked={policy.targets.includes(t.target)} onChange={() => toggle(t.target)} className="mt-1 accent-[var(--fg)]" />
                  <span>
                    {t.label}
                    {t.note && <span className={cn("block text-[13px]", t.kind === "volume" ? "text-building-fg" : "text-muted")}>{t.note}</span>}
                  </span>
                </label>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-end gap-4">
            <label className="flex items-center gap-3 text-sm">
              <Switch checked={policy.enabled} onChange={(v) => setPolicy({ ...policy, enabled: v })} label="On schedule" /> On a schedule
            </label>
            <Field label="Schedule (cron)">
              {(p) => <Input {...p} className="w-[180px] font-mono" value={policy.schedule ?? ""} onChange={(e) => setPolicy({ ...policy, schedule: e.target.value || null })} />}
            </Field>
            <Field label="Keep daily">{(p) => <Input {...p} className="w-[90px]" value={policy.keepDaily} onChange={num("keepDaily")} />}</Field>
            <Field label="weekly">{(p) => <Input {...p} className="w-[90px]" value={policy.keepWeekly} onChange={num("keepWeekly")} />}</Field>
            <Field label="monthly">{(p) => <Input {...p} className="w-[90px]" value={policy.keepMonthly} onChange={num("keepMonthly")} />}</Field>
          </div>
          <div>
            <Button variant="primary" loading={m.save.isPending} onClick={() => m.save.mutate(policy, { onSuccess: () => toast("Backup settings saved"), onError: (e) => toast(e.message, "error") })}>
              Save
            </Button>
          </div>
        </div>
      </Section>

      <Section
        title="Snapshots"
        description="Restore runs on the server too."
        aside={
          <Button size="sm" disabled={!hasStorage} onClick={() => (showSnapshots ? void snapshots.refetch() : setShowSnapshots(true))}>
            <Icon name="refresh" /> {showSnapshots ? "Refresh" : "Load snapshots"}
          </Button>
        }
      >
        {!showSnapshots ? (
          <p className="text-sm text-muted">Loaded from the storage on demand.</p>
        ) : snapshots.isPending ? (
          <Skeleton className="h-24" />
        ) : snapshots.error ? (
          <p className="text-sm text-failed-fg">{(snapshots.error as ApiError).message}</p>
        ) : snapshots.data?.length ? (
          <Table>
            <THead>
              <TR>
                <TH>Time</TH>
                <TH>What</TH>
                <TH>Snapshot</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {snapshots.data.map((s) => (
                <TR key={s.id}>
                  <TD className="font-mono text-xs">{new Date(s.time).toLocaleString()}</TD>
                  <TD>{s.target}</TD>
                  <TD className="font-mono text-xs">{s.shortId}</TD>
                  <TD>
                    <Button size="sm" onClick={() => setRestoring(s)}>
                      Restore…
                    </Button>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        ) : (
          <p className="text-sm text-muted">No snapshots yet.</p>
        )}
      </Section>

      <Section title="Runs">{q.data && <RunsTable runs={q.data.runs} />}</Section>
      {restoring && <RestoreModal snapshot={restoring} projectName={project.name} onClose={() => setRestoring(null)} restore={m.restore} />}
    </>
  );
}

function RestoreModal({
  snapshot,
  projectName,
  onClose,
  restore,
}: {
  snapshot: SnapshotDto;
  projectName: string;
  onClose: () => void;
  restore: ReturnType<typeof useProjectBackupMutations>["restore"];
}) {
  const [typed, setTyped] = useState("");
  const { toast } = useToast();
  const sudo = useSudoRetry(`Restoring ${snapshot.target} of ${projectName}.`);
  const what = snapshot.target.startsWith("volume:")
    ? "The containers using this volume are stopped, the volume is replaced with the snapshot (files added since are removed), then the containers start again."
    : snapshot.target.startsWith("postgres:")
      ? "The dump is loaded with psql into the running database server. Restore into an empty database: objects that already exist produce errors and are skipped."
      : "The project's files from the snapshot are written over the current ones. Redeploy afterwards to put the code back to the current commit.";
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Restore ${snapshot.target}?`}
      description={`Snapshot ${snapshot.shortId} from ${new Date(snapshot.time).toLocaleString()}.`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="danger"
            disabled={typed !== projectName}
            loading={restore.isPending}
            onClick={() =>
              sudo.run(
                (onError) =>
                  restore.mutate(
                    { snapshotId: snapshot.id, target: snapshot.target, confirmName: typed },
                    {
                      onSuccess: () => {
                        toast("Restore started: follow it under Runs");
                        onClose();
                      },
                      onError,
                    },
                  ),
                (e) => toast(e.message, "error"),
              )
            }
          >
            Restore
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-sm">
        <p>{what}</p>
        <label className="flex flex-col gap-1.5 text-[13px]">
          <span>
            Type <span className="font-mono font-medium">{projectName}</span> to confirm
          </span>
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </label>
      </div>
      {sudo.dialog}
    </Modal>
  );
}
