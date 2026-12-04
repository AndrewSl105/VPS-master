import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import type { ContainerDto, DiskUsageCategory, ImageDto, PruneCategory } from "@panel/shared";
import {
  useContainers,
  useDiskUsage,
  useDockerDelete,
  useGeneralSettings,
  useImageMutations,
  useImages,
  useNetworks,
  useSaveGeneralSettings,
  useVolumes,
} from "../../api/hooks";
import { cn } from "../../lib/cn";
import { formatBytes, formatRelative } from "../../lib/format";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Section, Switch } from "../../ui/Controls";
import { EmptyState, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Input } from "../../ui/Input";
import { KpiGrid, KpiTile } from "../../ui/KpiTile";
import { ConfirmDialog } from "../../ui/Modal";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/Table";
import { useToast } from "../../ui/Toast";
import { useProjectContext } from "../projects/ProjectLayout";
import { usePrune } from "../../api/hooks";
import { ContainerTable } from "./ContainerTable";
import { LogsPanel } from "./LogsPanel";

const H1 = ({ children }: { children: ReactNode }) => <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">{children}</h1>;

const selectClass = "h-9 border-[1.5px] border-line-soft bg-bg px-2 text-sm focus:border-accent focus:outline-none";

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="flex h-9 w-[320px] max-w-full items-center gap-2 border-[1.5px] border-line-soft px-2.5 focus-within:border-accent">
      <Icon name="search" size={14} className="text-muted" />
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} className="min-w-0 flex-1 bg-transparent text-sm outline-none" />
    </div>
  );
}

// ───────────── Project tabs ─────────────

export function ProjectContainersTab() {
  const { project } = useProjectContext();
  const { data, isPending } = useContainers(project.slug);
  if (isPending) return <Skeleton className="h-48" />;
  if (!data?.length) return <EmptyState title="No containers for this project. Deploy it to start the services." />;
  const running = data.filter((c) => c.state === "running").length;
  return (
    <>
      <p className="mb-4 font-mono text-xs text-muted">
        {data.length} containers · {running} running · label com.docker.compose.project={project.slug}
      </p>
      <ContainerTable containers={data} />
    </>
  );
}

export function ProjectLogsTab() {
  const { project } = useProjectContext();
  const { data, isPending } = useContainers(project.slug);
  const [picked, setPicked] = useState<string | null>(null);
  if (isPending) return <Skeleton className="h-96" />;
  if (!data?.length) return <EmptyState title="No containers yet. Logs appear once the project is deployed." />;
  const current = data.find((c) => c.id === picked) ?? data.find((c) => c.state === "running") ?? data[0]!;
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2" role="tablist" aria-label="Service">
        {data.map((c) => (
          <button
            key={c.id}
            role="tab"
            aria-selected={c.id === current.id}
            onClick={() => setPicked(c.id)}
            className={cn("h-8 cursor-pointer border-[1.5px] px-3 text-[13px] font-medium", c.id === current.id ? "border-line bg-fg text-bg" : "border-line-soft hover:border-line")}
          >
            {c.service ?? c.name}
            {c.state !== "running" && <span className="ml-1.5 font-mono text-[11px] opacity-70">({c.state})</span>}
          </button>
        ))}
      </div>
      <div className="h-[min(640px,70vh)] border-strong">
        <LogsPanel key={current.id} containerId={current.id} name={current.name} />
      </div>
    </div>
  );
}

// ───────────── Global: Containers ─────────────

export function ContainersPage() {
  const { data, isPending } = useContainers();
  const [params] = useSearchParams();
  const [q, setQ] = useState(params.get("q") ?? "");
  const [status, setStatus] = useState<"all" | "running" | "stopped">("all");
  const [project, setProject] = useState("all");

  const filtered = useMemo(
    () =>
      (data ?? []).filter(
        (c) =>
          (status === "all" || (status === "running" ? c.state === "running" : c.state !== "running")) &&
          (project === "all" || (project === "__unmanaged" ? c.group === "unmanaged" : project === "__system" ? c.group === "system" : c.project?.slug === project)) &&
          (!q || `${c.name} ${c.image} ${c.service ?? ""} ${c.composeProject ?? ""}`.toLowerCase().includes(q.toLowerCase())),
      ),
    [data, q, status, project],
  );

  const groups = useMemo(() => {
    const m = new Map<string, { title: ReactNode; items: ContainerDto[] }>();
    for (const c of filtered) {
      const key = c.group === "project" ? `p:${c.project!.slug}` : c.group;
      if (!m.has(key)) {
        m.set(key, {
          title:
            c.group === "project" ? (
              <Link to={`/projects/${c.project!.slug}`} className="text-fg">
                {c.project!.name}
              </Link>
            ) : c.group === "system" ? (
              "System (panel)"
            ) : (
              "Unmanaged"
            ),
          items: [],
        });
      }
      m.get(key)!.items.push(c);
    }
    return [...m.entries()].sort(([a], [b]) => (a.startsWith("p:") ? 0 : a === "unmanaged" ? 1 : 2) - (b.startsWith("p:") ? 0 : b === "unmanaged" ? 1 : 2) || a.localeCompare(b));
  }, [filtered]);

  const projects = [...new Map((data ?? []).filter((c) => c.project).map((c) => [c.project!.slug, c.project!.name])).entries()];

  return (
    <>
      <H1>Containers</H1>
      <p className="mt-2 font-mono text-xs text-muted">
        {data ? `${data.length} containers · ${data.filter((c) => c.state === "running").length} running` : " "}
      </p>
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <SearchBox value={q} onChange={setQ} placeholder="Search name, image, service" />
        <select className={selectClass} value={status} onChange={(e) => setStatus(e.target.value as typeof status)} aria-label="Status filter">
          <option value="all">All statuses</option>
          <option value="running">Running</option>
          <option value="stopped">Not running</option>
        </select>
        <select className={selectClass} value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project filter">
          <option value="all">All projects</option>
          {projects.map(([slug, name]) => (
            <option key={slug} value={slug}>
              {name}
            </option>
          ))}
          <option value="__unmanaged">Unmanaged</option>
          <option value="__system">System</option>
        </select>
      </div>
      {isPending ? (
        <Skeleton className="mt-6 h-64" />
      ) : !groups.length ? (
        <div className="mt-6">
          <EmptyState title={data?.length ? "No containers match the filters." : "No containers on this server."} />
        </div>
      ) : (
        groups.map(([key, g]) => (
          <Section key={key} title={g.title} aside={<span className="font-mono text-xs text-muted">{g.items.length}</span>} className="mt-8">
            <ContainerTable containers={g.items} />
          </Section>
        ))
      )}
    </>
  );
}

// ───────────── Images ─────────────

export function ImagesPage() {
  const { data, isPending } = useImages();
  const { remove, pull } = useImageMutations();
  const { toast } = useToast();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<"all" | "unused" | "dangling" | "snapshots">("all");
  const [ref, setRef] = useState("");
  const [toRemove, setToRemove] = useState<ImageDto | null>(null);

  const list = (data?.images ?? []).filter(
    (i) =>
      (filter === "all" || (filter === "unused" ? i.unused : filter === "dangling" ? i.dangling : !!i.snapshotOf)) &&
      (!q || `${i.tags.join(" ")} ${i.id}`.toLowerCase().includes(q.toLowerCase())),
  );

  const doPull = (e: FormEvent) => {
    e.preventDefault();
    if (!ref.trim()) return;
    pull.mutate(ref.trim(), {
      onSuccess: () => {
        toast(`Pulled ${ref}`);
        setRef("");
      },
      onError: (err) => toast(err.message, "error"),
    });
  };

  return (
    <>
      <H1>Images</H1>
      <p className="mt-2 font-mono text-sm tnum">
        {data ? (
          <>
            Total <span className="font-medium">{formatBytes(data.totalSize)}</span> · Reclaimable{" "}
            <span className="font-medium text-building-fg">{formatBytes(data.reclaimable)}</span> · {data.images.length} images
          </>
        ) : (
          " "
        )}
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <SearchBox value={q} onChange={setQ} placeholder="Search tags or id" />
          <select className={selectClass} value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} aria-label="Filter images">
            <option value="all">All</option>
            <option value="unused">Unused</option>
            <option value="dangling">Dangling</option>
            <option value="snapshots">Rollback snapshots</option>
          </select>
        </div>
        <form onSubmit={doPull} className="flex gap-2">
          <Input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="nginx:1.27-alpine" className="h-9 w-56 font-mono" aria-label="Image to pull" />
          <Button type="submit" icon="download" loading={pull.isPending}>
            Pull
          </Button>
        </form>
      </div>
      <div className="mt-6">
        {isPending ? (
          <Skeleton className="h-64" />
        ) : !list.length ? (
          <EmptyState title="No images match." />
        ) : (
          <Table className="min-w-[900px]">
            <THead>
              <tr>
                <TH>Repository : tag</TH>
                <TH className="text-right">Size</TH>
                <TH>Created</TH>
                <TH>Used by</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </tr>
            </THead>
            <TBody>
              {list.map((i) => (
                <TR key={i.id}>
                  <TD className="max-w-[420px]">
                    <div className="truncate font-mono">{i.tags[0] ?? <span className="text-muted">&lt;none&gt;</span>}</div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] text-muted">{i.id.replace("sha256:", "").slice(0, 12)}</span>
                      {i.tags.length > 1 && <span className="font-mono text-[11px] text-muted">+{i.tags.length - 1} tags</span>}
                      {i.dangling && <Badge tone="building" icon={null}>dangling</Badge>}
                      {i.unused && !i.dangling && <Badge tone="neutral" icon={null}>unused</Badge>}
                      {i.snapshotOf && (
                        <Badge tone="accent" icon="undo">
                          rollback-snapshot · {i.snapshotOf.projectName}
                        </Badge>
                      )}
                      {i.system && <Badge tone="neutral" icon="shield">system</Badge>}
                    </div>
                  </TD>
                  <TD className="text-right font-mono tnum">{formatBytes(i.size)}</TD>
                  <TD className="font-mono text-muted">{formatRelative(i.createdAt)}</TD>
                  <TD className="max-w-[240px] truncate font-mono text-muted">{i.usedBy.map((u) => u.name).join(", ") || "—"}</TD>
                  <TD className="text-right">
                    <Button size="sm" icon="trash" disabled={i.system} onClick={() => setToRemove(i)}>
                      Remove
                    </Button>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </div>
      <ConfirmDialog
        open={!!toRemove}
        onOpenChange={(o) => !o && setToRemove(null)}
        title={`Remove ${toRemove?.tags[0] ?? toRemove?.id.slice(7, 19)}?`}
        description={
          toRemove?.usedBy.length
            ? `Used by ${toRemove.usedBy.map((u) => u.name).join(", ")}. Removing forces it out from under those containers.`
            : toRemove?.snapshotOf
              ? "This is a rollback snapshot: you won’t be able to roll back to that deploy without rebuilding."
              : "Frees its unique layers."
        }
        confirmLabel={toRemove?.usedBy.length ? "Force remove" : "Remove"}
        loading={remove.isPending}
        onConfirm={() =>
          toRemove &&
          remove.mutate(
            { id: toRemove.id, force: toRemove.usedBy.length > 0 || toRemove.tags.length > 1 },
            { onSuccess: () => (toast("Image removed"), setToRemove(null)), onError: (e) => (toast(e.message, "error"), setToRemove(null)) },
          )
        }
      />
    </>
  );
}

// ───────────── Volumes ─────────────

export function VolumesPage() {
  const { data, isPending } = useVolumes();
  const del = useDockerDelete();
  const { toast } = useToast();
  const [target, setTarget] = useState<string | null>(null);
  const total = (data ?? []).reduce((n, v) => n + (v.size ?? 0), 0);
  return (
    <>
      <H1>Volumes</H1>
      <p className="mt-2 font-mono text-xs text-muted">
        {data ? `${data.length} volumes · ${formatBytes(total)} · never removed automatically` : " "}
      </p>
      <div className="mt-6">
        {isPending ? (
          <Skeleton className="h-64" />
        ) : !data?.length ? (
          <EmptyState title="No volumes." />
        ) : (
          <Table className="min-w-[800px]">
            <THead>
              <tr>
                <TH>Name</TH>
                <TH>Driver</TH>
                <TH className="text-right">Size</TH>
                <TH>Attached to</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </tr>
            </THead>
            <TBody>
              {data.map((v) => (
                <TR key={v.name}>
                  <TD className="max-w-[380px]">
                    <span className="truncate font-mono">{v.name.length > 48 ? `${v.name.slice(0, 12)}…` : v.name}</span>
                    {v.unused && (
                      <Badge tone="neutral" icon={null} className="ml-2">
                        unused
                      </Badge>
                    )}
                    {v.composeProject && <div className="font-mono text-[11px] text-muted">project {v.composeProject}</div>}
                  </TD>
                  <TD className="font-mono text-muted">{v.driver}</TD>
                  <TD className="text-right font-mono tnum">{v.size !== null ? formatBytes(v.size) : "—"}</TD>
                  <TD className="max-w-[260px] truncate font-mono text-muted">{v.usedBy.map((u) => u.name).join(", ") || "—"}</TD>
                  <TD className="text-right">
                    <Button size="sm" icon="trash" disabled={!v.unused || v.name.startsWith("panel_caddy")} onClick={() => setTarget(v.name)}>
                      Delete
                    </Button>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </div>
      <ConfirmDialog
        open={!!target}
        onOpenChange={(o) => !o && setTarget(null)}
        title="Delete volume permanently?"
        description="All data in it is lost. Type the volume name to confirm."
        confirmText={target ?? ""}
        loading={del.isPending}
        onConfirm={() =>
          target &&
          del.mutate({ kind: "volumes", id: target }, { onSuccess: () => (toast("Volume deleted"), setTarget(null)), onError: (e) => (toast(e.message, "error"), setTarget(null)) })
        }
      />
    </>
  );
}

// ───────────── Networks ─────────────

export function NetworksPage() {
  const { data, isPending } = useNetworks();
  const del = useDockerDelete();
  const { toast } = useToast();
  return (
    <>
      <H1>Networks</H1>
      <div className="mt-6">
        {isPending ? (
          <Skeleton className="h-64" />
        ) : (
          <Table className="min-w-[760px]">
            <THead>
              <tr>
                <TH>Name</TH>
                <TH>Driver</TH>
                <TH>Containers</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </tr>
            </THead>
            <TBody>
              {data?.map((n) => (
                <TR key={n.id}>
                  <TD className="font-mono">
                    {n.name}
                    {n.builtin && (
                      <Badge tone="neutral" icon={null} className="ml-2">
                        built-in
                      </Badge>
                    )}
                  </TD>
                  <TD className="font-mono text-muted">
                    {n.driver} · {n.scope}
                  </TD>
                  <TD className="max-w-[420px] truncate font-mono text-xs text-muted">
                    {n.containers.length ? n.containers.map((c) => `${c.name}${c.ipv4 ? ` (${c.ipv4})` : ""}`).join(", ") : "—"}
                  </TD>
                  <TD className="text-right">
                    {!n.builtin && n.containers.length === 0 && (
                      <Button
                        size="sm"
                        icon="trash"
                        loading={del.isPending}
                        onClick={() => del.mutate({ kind: "networks", id: n.id }, { onSuccess: () => toast(`Network ${n.name} removed`), onError: (e) => toast(e.message, "error") })}
                      >
                        Remove
                      </Button>
                    )}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </div>
    </>
  );
}

// ───────────── Disk usage ─────────────

const DISK_ROWS: { key: "images" | "containers" | "volumes" | "buildCache"; label: string; prune: PruneCategory; pruneLabel: string; warn?: string }[] = [
  { key: "images", label: "Images", prune: "dangling-images", pruneLabel: "Remove dangling images" },
  { key: "containers", label: "Containers", prune: "stopped-containers", pruneLabel: "Remove stopped containers", warn: "Containers of panel projects and the panel itself are kept." },
  { key: "volumes", label: "Volumes", prune: "unused-volumes", pruneLabel: "Delete unused volumes", warn: "Permanently deletes data in every volume not attached to a container." },
  { key: "buildCache", label: "Build cache", prune: "build-cache", pruneLabel: "Clear build cache" },
];

export function DiskUsagePage() {
  const { data, isPending } = useDiskUsage();
  const prune = usePrune();
  const { toast } = useToast();
  const [confirm, setConfirm] = useState<(typeof DISK_ROWS)[number] | null>(null);
  const total = data ? Object.values(data).reduce((n: number, c: DiskUsageCategory) => n + c.size, 0) : 0;
  const reclaim = data ? Object.values(data).reduce((n: number, c: DiskUsageCategory) => n + c.reclaimable, 0) : 0;

  return (
    <>
      <H1>Disk usage</H1>
      <p className="mt-2 font-mono text-sm tnum">{data ? `Docker uses ${formatBytes(total)} · up to ${formatBytes(reclaim)} reclaimable` : " "}</p>
      <div className="mt-8">
        {isPending || !data ? (
          <Skeleton className="h-40" />
        ) : (
          <KpiGrid label="Docker disk usage">
            {DISK_ROWS.map((r) => {
              const c = data[r.key];
              return (
                <KpiTile
                  key={r.key}
                  label={r.label}
                  aside={`${c.count} · ${c.active} active`}
                  value={formatBytes(c.size).split(" ")[0]}
                  unit={` ${formatBytes(c.size).split(" ")[1]}`}
                  caption={`${formatBytes(c.reclaimable)} reclaimable`}
                  chart={
                    <div className="h-2 border border-line-soft">
                      <div className="h-full bg-fg" style={{ width: `${c.size ? Math.min(100, ((c.size - c.reclaimable) / c.size) * 100) : 0}%` }} />
                    </div>
                  }
                />
              );
            })}
          </KpiGrid>
        )}
      </div>
      <Section title="Clean up" description="One category at a time. Scheduled cleanup with dry run lives under Cleanup." className="mt-10">
        <div className="divide-y divide-line-soft border-strong">
          {DISK_ROWS.map((r) => (
            <div key={r.key} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div>
                <div className="text-sm font-medium">{r.pruneLabel}</div>
                <div className="text-[13px] text-muted">
                  {data ? `${formatBytes(data[r.key].reclaimable)} reclaimable` : "…"}
                  {r.warn && ` · ${r.warn}`}
                </div>
              </div>
              <Button variant={r.key === "volumes" ? "danger" : "secondary"} icon="broom" onClick={() => setConfirm(r)}>
                Clean
              </Button>
            </div>
          ))}
        </div>
      </Section>
      <ConfirmDialog
        open={!!confirm}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={`${confirm?.pruneLabel}?`}
        description={confirm?.warn ?? "This can’t be undone."}
        confirmLabel="Clean"
        confirmText={confirm?.key === "volumes" ? "delete volumes" : undefined}
        loading={prune.isPending}
        onConfirm={() =>
          confirm &&
          prune.mutate(confirm.prune, {
            onSuccess: (r) => {
              toast(`Removed ${r.removed} item(s), freed ${formatBytes(r.reclaimed)}`);
              setConfirm(null);
            },
            onError: (e) => (toast(e.message, "error"), setConfirm(null)),
          })
        }
      />
    </>
  );
}

// ───────────── Settings → Security (terminal toggle; 2FA in Phase 7) ─────────────

export function TerminalSetting() {
  const { data } = useGeneralSettings();
  const save = useSaveGeneralSettings();
  const { toast } = useToast();
  return (
    <div className={cn("flex items-center justify-between gap-4 border-strong px-4 py-4")}>
      <div>
        <div className="text-sm font-medium">Web terminal</div>
        <div className="text-[13px] text-muted">Allows `docker exec` shells into containers from the browser. Off by default; every session is audited.</div>
      </div>
      <Switch
        label="Enable web terminal"
        checked={!!data?.terminalEnabled}
        disabled={!data || save.isPending}
        onChange={(v) => save.mutate({ terminalEnabled: v }, { onSuccess: () => toast(v ? "Web terminal enabled" : "Web terminal disabled") })}
      />
    </div>
  );
}
