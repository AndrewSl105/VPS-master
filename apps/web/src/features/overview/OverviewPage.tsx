import { Link, useNavigate } from "react-router";
import { useServers } from "../../api/servers";
import { ServerCard } from "../servers/ServerPages";
import type { OverviewResponse, ProjectSummary, ServerDto } from "@panel/shared";
import { useOverview } from "../../api/hooks";
import { ServerScope } from "../../api/server-scope";
import { newProjectPath } from "../../lib/current-server";
import { StatusDot } from "../../ui/StatusDot";
import { formatBytes, formatRate, formatRelative, splitBytes } from "../../lib/format";
import { CreateCard, LinkCard } from "../../ui/Card";
import { Callout, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { KpiGrid, KpiTile } from "../../ui/KpiTile";
import { Sparkline } from "../../ui/Sparkline";
import { HealthBadge } from "../projects/status";
import { ExposureWarnings } from "../docker/Exposure";

/** Home: every server and every project. Picking a server opens its own pages and menu. */
export function OverviewPage() {
  const { data, isPending, isError } = useOverview();
  const { data: servers, isPending: serversPending, isError: serversError } = useServers();
  const navigate = useNavigate();
  const down = (servers ?? []).filter((s) => s.status !== "online" && s.transport !== "local").length;

  return (
    <>
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">Home</h1>
      <p className="mt-2 text-sm text-muted">Everything the panel manages. Pick a server to work with it.</p>

      {servers
        ?.filter((s) => s.status === "online" || s.transport === "local")
        .map((s) => (
          <ServerScope key={s.id} serverId={s.id}>
            <ExposureWarnings className="mt-6" serverName={s.name} />
          </ServerScope>
        ))}

      <div className="mt-8 flex flex-wrap items-baseline justify-between gap-4 border-b border-line-soft pb-3">
        <h2 className="text-[22px] font-semibold">Servers</h2>
        {servers && (
          <span className="font-mono text-xs text-muted tnum">
            {servers.length} {servers.length === 1 ? "server" : "servers"}
            {down ? ` · ${down} need attention` : ""} · <Link to="/servers">manage</Link>
          </span>
        )}
      </div>
      {serversError && !servers ? (
        <LoadError what="servers" />
      ) : (
        <div className="mt-6 grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-6">
          {serversPending
            ? Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-[190px]" />)
            : servers?.map((s) => <ServerCard key={s.id} server={s} />)}
        </div>
      )}

      <div className="mt-12 flex flex-wrap items-baseline justify-between gap-4 border-b border-line-soft pb-3">
        <h2 className="text-[22px] font-semibold">Projects</h2>
        {data && (
          <span className="font-mono text-xs text-muted tnum">
            {data.projects.length} {data.projects.length === 1 ? "project" : "projects"} ·{" "}
            {data.projects.reduce((n, p) => n + p.servicesTotal, 0)} containers
          </span>
        )}
      </div>
      {isError && !data ? (
        <LoadError what="projects" />
      ) : (
        <div className="mt-6 grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-6">
          {isPending
            ? Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-[150px]" />)
            : data?.projects.map((p) => <ProjectCard key={p.id} project={p} server={servers?.find((s) => s.id === p.serverId)} />)}
          <CreateCard title="Create new project" hint="GitHub repo + docker compose" onClick={() => navigate(newProjectPath(null))} />
        </div>
      )}
    </>
  );
}

function LoadError({ what }: { what: string }) {
  return (
    <div className="mt-6">
      <Callout tone="warn">
        <Icon name="alert" className="mt-0.5 shrink-0" /> Could not load {what}.
      </Callout>
    </div>
  );
}

export function Kpis({ kpi, cores }: { kpi: OverviewResponse["kpi"]; cores?: number }) {
  const memPct = Math.round((kpi.mem.used / (kpi.mem.total || 1)) * 100);
  const diskPct = Math.round((kpi.disk.used / (kpi.disk.total || 1)) * 100);
  const diskWarn = diskPct > 85;
  const memWarn = memPct > 90;
  const [memUsed] = splitBytes(kpi.mem.used);
  const [rx, rxUnit] = formatRate(kpi.net.rxBps).split(" ");
  const netMax = Math.max(1, ...kpi.net.rxSpark, ...kpi.net.txSpark);

  return (
    <KpiGrid label="Server metrics">
      <KpiTile
        label="CPU"
        aside={cores ? `${cores} cores` : undefined}
        value={kpi.cpu.pct.toFixed(kpi.cpu.pct < 10 ? 1 : 0)}
        unit="%"
        caption={`load ${kpi.cpu.load.map((l) => l.toFixed(2)).join(" · ")}`}
        chart={<Sparkline values={kpi.cpu.spark} height={40} fluid min={0} max={Math.max(10, ...kpi.cpu.spark)} />}
      />
      <KpiTile
        label="Memory"
        aside={`swap ${formatBytes(kpi.mem.swapUsed)}`}
        warn={memWarn}
        value={memUsed}
        unit={` / ${formatBytes(kpi.mem.total)}`}
        caption={`${memPct}% used · ${formatBytes(kpi.mem.cached)} cached`}
        chart={<Sparkline values={kpi.mem.spark} height={40} fluid min={0} max={100} stroke={memWarn ? "var(--building-fg)" : "var(--ink)"} />}
      />
      <KpiTile
        label="Disk /"
        aside={diskWarn ? "▲ over 85%" : `${formatBytes(kpi.disk.total - kpi.disk.used)} free`}
        warn={diskWarn}
        value={diskPct}
        unit="%"
        caption={`${formatBytes(kpi.disk.used)} / ${formatBytes(kpi.disk.total)}${kpi.disk.dockerUsed !== null ? ` · docker ${formatBytes(kpi.disk.dockerUsed)}` : ""}`}
        chart={<Sparkline values={kpi.disk.spark} height={40} fluid min={0} max={100} stroke={diskWarn ? "var(--building-fg)" : "var(--ink)"} />}
      />
      <KpiTile
        label="Network"
        aside={
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-[3px] w-2.5 bg-[var(--series-1)]" aria-hidden />↓ recv
          </span>
        }
        value={rx}
        unit={` ${rxUnit} ↓`}
        caption={
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-[3px] w-2.5 bg-[var(--series-2)]" aria-hidden />
            {formatRate(kpi.net.txBps)} ↑ sent
          </span>
        }
        chart={
          <div className="relative h-10">
            <Sparkline values={kpi.net.rxSpark} height={40} fluid className="absolute inset-0" stroke="var(--series-1)" min={0} max={netMax} />
            <Sparkline values={kpi.net.txSpark} height={40} fluid className="absolute inset-0" stroke="var(--series-2)" min={0} max={netMax} />
          </div>
        }
      />
    </KpiGrid>
  );
}

/** `server` labels the card where projects of several servers are listed together. */
export function ProjectCard({ project: p, server }: { project: ProjectSummary; server?: ServerDto }) {
  return (
    <LinkCard to={`/projects/${p.slug}`} className="flex flex-col gap-3.5 p-5">
      <div className="flex items-start justify-between gap-3">
        <span className="truncate text-base font-semibold">{p.name}</span>
        <HealthBadge project={p} />
      </div>
      <div className="flex items-center gap-1.5 font-mono text-xs text-muted">
        <Icon name="branch" size={12} />
        {p.branch} · {p.shortSha ?? "—"} · {formatRelative(p.lastDeployAt)}
      </div>
      {server && (
        <div className="-mt-1.5 flex min-w-0 items-center gap-1.5 text-xs text-muted">
          <StatusDot status={server.status} /> <span className="truncate">{server.name}</span>
        </div>
      )}
      <div className="flex min-h-[37px] items-end justify-between border-t border-line-soft pt-3">
        <span className="font-mono text-[11px] text-muted tnum">
          {p.cpuPct !== null && `CPU ${p.cpuPct}% · `}
          {p.servicesTotal} {p.servicesTotal === 1 ? "container" : "containers"}
        </span>
        {p.cpuSpark.length > 1 && <Sparkline values={p.cpuSpark} min={0} />}
      </div>
    </LinkCard>
  );
}
