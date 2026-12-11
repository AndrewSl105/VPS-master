import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import type { HostSeries, LiveHostSample, MetricsRange } from "@panel/shared";
import { useHostMetrics, useOverview, useProjectMetrics, useTopConsumers } from "../../api/hooks";
import { wsUrl } from "../../api/ws";
import { useEmbeddedInServer, useServerId, withServer } from "../../api/server-scope";
import { useServer } from "../../api/servers";
import { cn } from "../../lib/cn";
import { formatBytes, formatRate } from "../../lib/format";
import { EmptyState, Skeleton } from "../../ui/Feedback";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/Table";
import { ChartCard, sampleRows, TimeSeriesChart } from "../../ui/TimeSeriesChart";
import { Kpis } from "../overview/OverviewPage";
import { useProjectContext } from "../projects/ProjectLayout";

const RANGES: MetricsRange[] = ["1h", "24h", "7d", "30d"];
const SERIES = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)", "var(--series-5)", "var(--series-6)", "var(--series-7)", "var(--series-8)"];

const pct = (v: number) => `${Math.round(v)}%`;
const bytes = (v: number) => formatBytes(v, 1);
const rate = (v: number) => formatRate(v);
const timeLabel = (t: number, range: MetricsRange) =>
  new Date(t).toLocaleString([], range === "1h" || range === "24h" ? { hour: "2-digit", minute: "2-digit", hour12: false } : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

export function RangeTabs({ value, onChange }: { value: MetricsRange; onChange: (r: MetricsRange) => void }) {
  return (
    <div className="inline-flex border-strong" role="tablist" aria-label="Time range">
      {RANGES.map((r) => (
        <button
          key={r}
          role="tab"
          aria-selected={value === r}
          onClick={() => onChange(r)}
          className={cn("h-8 cursor-pointer px-3.5 font-mono text-xs", value === r ? "bg-fg text-bg" : "bg-bg hover:bg-hover")}
        >
          {r}
        </button>
      ))}
    </div>
  );
}

/** Live host samples over WebSocket (5s). */
function useLiveHost(enabled: boolean) {
  const [samples, setSamples] = useState<LiveHostSample[]>([]);
  const serverId = useServerId();
  useEffect(() => {
    if (!enabled) return;
    setSamples([]);
    const ws = new WebSocket(wsUrl(withServer("/ws/metrics/live", serverId)));
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as { type: string; sample?: LiveHostSample };
      if (msg.type === "host" && msg.sample) setSamples((xs) => [...xs.slice(-720), msg.sample!]);
    };
    return () => ws.close();
  }, [enabled, serverId]);
  return samples;
}

/** Fetched series + live samples appended (1h view), trimmed to the window. */
function mergeLive(s: HostSeries | undefined, live: LiveHostSample[]): HostSeries | undefined {
  if (!s || !live.length) return s;
  const lastTs = s.ts.at(-1) ?? 0;
  const add = live.filter((x) => x.t > lastTs);
  if (!add.length) return s;
  const cutoff = Date.now() - 3600_000;
  const out: HostSeries = {
    ...s,
    ts: [...s.ts, ...add.map((x) => x.t)],
    cpuPct: [...s.cpuPct, ...add.map((x) => x.cpuPct)],
    load1: [...s.load1, ...add.map((x) => x.load[0])],
    memUsed: [...s.memUsed, ...add.map((x) => x.memUsed)],
    memCached: [...s.memCached, ...add.map((x) => x.memCached)],
    memTotal: add.at(-1)!.memTotal,
    diskUsed: [...s.diskUsed, ...add.map((x) => x.diskRootUsed)],
    diskTotal: add.at(-1)!.diskRootTotal,
    netRx: [...s.netRx, ...add.map((x) => x.netRxBps)],
    netTx: [...s.netTx, ...add.map((x) => x.netTxBps)],
  };
  const start = out.ts.findIndex((t) => t >= cutoff);
  if (start <= 0) return out;
  const cut = <T,>(a: T[]) => a.slice(start);
  return { ...out, ts: cut(out.ts), cpuPct: cut(out.cpuPct), load1: cut(out.load1), memUsed: cut(out.memUsed), memCached: cut(out.memCached), diskUsed: cut(out.diskUsed), netRx: cut(out.netRx), netTx: cut(out.netTx) };
}

const fmtCell = (v: number | null | undefined, f: (n: number) => string) => (v == null ? "—" : f(v));

export function MetricsPage() {
  const [range, setRange] = useState<MetricsRange>("1h");
  const { data: fetched, isPending } = useHostMetrics(range);
  const live = useLiveHost(range === "1h");
  const data = useMemo(() => (range === "1h" ? mergeLive(fetched, live) : fetched), [fetched, live, range]);
  const serverId = useServerId();
  const embedded = useEmbeddedInServer();
  const overview = useOverview();
  const remote = useServer(serverId !== "local" ? serverId : undefined);
  // Local: facts and KPIs from the overview; other servers: from the server itself.
  const head =
    serverId === "local"
      ? overview.data && { name: overview.data.server.hostname, cores: overview.data.server.cpuCores, mem: overview.data.server.memTotal, kpi: overview.data.kpi }
      : remote.data && { name: remote.data.name, cores: remote.data.cpuCount ?? 1, mem: remote.data.memTotal ?? 0, kpi: remote.data.kpi };
  const top = useTopConsumers();
  const diskPct = data ? data.diskUsed.map((v) => (v == null || !data.diskTotal ? null : (v / data.diskTotal) * 100)) : [];
  const rows = data ? sampleRows(data.ts.map((t, i) => i)) : [];

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          {embedded ? (
            <h2 className="text-[22px] font-semibold">Metrics</h2>
          ) : (
            <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">Server</h1>
          )}
          <p className="mt-2 font-mono text-xs text-muted">
            {head ? `${head.name} · ${head.cores} vCPU · ${formatBytes(head.mem)} RAM` : " "}
            {range === "1h" && live.length > 0 && <span className="text-live-fg"> · ● live</span>}
          </p>
        </div>
        <RangeTabs value={range} onChange={setRange} />
      </div>

      <div className="mt-8">{head?.kpi ? <Kpis kpi={head.kpi} cores={head.cores} /> : <Skeleton className="h-[188px]" />}</div>

      {isPending || !data ? (
        <div className="mt-8 grid gap-6 lg:grid-cols-2">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-[300px]" />
          ))}
        </div>
      ) : data.ts.length < 2 ? (
        <div className="mt-8">
          <EmptyState title="Collecting data. Charts fill in after the first minute (1h) or after the first rollups (24h and longer)." />
        </div>
      ) : (
        <div className="mt-8 grid gap-6 lg:grid-cols-2">
          <ChartCard
            title="CPU"
            value={fmtCell(data.cpuPct.at(-1), pct)}
            table={{ columns: ["Time", "CPU", "Load 1m"], rows: rows.map((i) => [timeLabel(data.ts[i]!, range), fmtCell(data.cpuPct[i], pct), fmtCell(data.load1[i], (v) => v.toFixed(2))]) }}
          >
            <TimeSeriesChart ariaLabel="CPU usage over time" ts={data.ts} series={[{ label: "CPU", values: data.cpuPct, color: "var(--fg)", fill: true }]} format={pct} yMin={0} yMax={100} />
          </ChartCard>
          <ChartCard
            title="Memory"
            value={`${fmtCell(data.memUsed.at(-1), bytes)} / ${bytes(data.memTotal)}`}
            table={{ columns: ["Time", "Used", "Cached"], rows: rows.map((i) => [timeLabel(data.ts[i]!, range), fmtCell(data.memUsed[i], bytes), fmtCell(data.memCached[i], bytes)]) }}
          >
            <TimeSeriesChart ariaLabel="Memory used over time" ts={data.ts} series={[{ label: "Used", values: data.memUsed, color: "var(--fg)", fill: true }]} format={bytes} yMin={0} yMax={data.memTotal || undefined} />
          </ChartCard>
          <ChartCard
            title="Disk /"
            value={`${fmtCell(diskPct.at(-1), pct)} of ${bytes(data.diskTotal)}`}
            table={{ columns: ["Time", "Used", "%"], rows: rows.map((i) => [timeLabel(data.ts[i]!, range), fmtCell(data.diskUsed[i], bytes), fmtCell(diskPct[i], pct)]) }}
          >
            <TimeSeriesChart ariaLabel="Disk usage over time" ts={data.ts} series={[{ label: "Used", values: diskPct, color: "var(--fg)", fill: true }]} format={pct} yMin={0} yMax={100} />
          </ChartCard>
          <ChartCard
            title="Network"
            value={`↓ ${fmtCell(data.netRx.at(-1), rate)} · ↑ ${fmtCell(data.netTx.at(-1), rate)}`}
            table={{ columns: ["Time", "Received", "Sent"], rows: rows.map((i) => [timeLabel(data.ts[i]!, range), fmtCell(data.netRx[i], rate), fmtCell(data.netTx[i], rate)]) }}
          >
            <TimeSeriesChart
              ariaLabel="Network throughput over time"
              ts={data.ts}
              series={[
                { label: "↓ received", values: data.netRx, color: SERIES[0]! },
                { label: "↑ sent", values: data.netTx, color: SERIES[1]! },
              ]}
              format={rate}
              yMin={0}
            />
          </ChartCard>
        </div>
      )}

      <div className="mt-12 grid gap-6 lg:grid-cols-2">
        {(["cpu", "mem"] as const).map((k) => (
          <section key={k}>
            <h2 className="border-b border-line-soft pb-3 text-[22px] font-semibold">Top {k === "cpu" ? "CPU" : "memory"} consumers</h2>
            <div className="mt-4">
              {!top.data ? (
                <Skeleton className="h-40" />
              ) : !top.data[k].length ? (
                <EmptyState title="No running containers." />
              ) : (
                <Table>
                  <THead>
                    <tr>
                      <TH>Container</TH>
                      <TH className="text-right">{k === "cpu" ? "CPU" : "RAM"}</TH>
                    </tr>
                  </THead>
                  <TBody>
                    {top.data[k].map((c) => (
                      <TR key={c.id}>
                        <TD className="max-w-[320px] truncate">
                          {c.composeProject ? (
                            <Link to={`/projects/${c.composeProject}/containers`} className="font-medium text-fg">
                              {c.composeProject}
                            </Link>
                          ) : null}
                          {c.composeProject && " / "}
                          <span className="font-mono">{c.service ?? c.name}</span>
                        </TD>
                        <TD className="text-right font-mono tnum">{k === "cpu" ? `${c.cpuPct.toFixed(1)}%` : formatBytes(c.memUsage)}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              )}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}

export function ProjectMetricsTab() {
  const { project } = useProjectContext();
  const [range, setRange] = useState<MetricsRange>("1h");
  const { data, isPending } = useProjectMetrics(project.id, range);

  const view = useMemo(() => {
    if (!data) return null;
    // Colors follow the service name (alphabetical, fixed), never its rank. More than 7 services fold into "other".
    const named = data.services.slice(0, 7);
    const rest = data.services.slice(7);
    const sum = (key: "cpu" | "mem" | "rx" | "tx", names: string[]) =>
      data.ts.map((_, i) => {
        let acc: number | null = null;
        for (const s of names) {
          const v = data.series[s]![key][i];
          if (v != null) acc = (acc ?? 0) + v;
        }
        return acc;
      });
    const per = (key: "cpu" | "mem") => [
      ...named.map((s, i) => ({ label: s, values: data.series[s]![key], color: SERIES[i]! })),
      ...(rest.length ? [{ label: `other (${rest.length})`, values: sum(key, rest), color: SERIES[7]! }] : []),
    ];
    const stats = data.services.map((s) => {
      const vals = (k: "cpu" | "mem") => data.series[s]![k].filter((v): v is number => v != null);
      const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
      return { service: s, cpuAvg: avg(vals("cpu")), cpuMax: vals("cpu").length ? Math.max(...vals("cpu")) : null, memAvg: avg(vals("mem")), memMax: vals("mem").length ? Math.max(...vals("mem")) : null };
    });
    return { cpu: per("cpu"), mem: per("mem"), cpuTotal: sum("cpu", data.services), memTotal: sum("mem", data.services), rx: sum("rx", data.services), tx: sum("tx", data.services), stats };
  }, [data]);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[13px] text-muted">Sum across this project’s containers, split by service.</p>
        <RangeTabs value={range} onChange={setRange} />
      </div>
      {isPending || !data || !view ? (
        <Skeleton className="mt-6 h-[300px]" />
      ) : data.ts.length < 2 ? (
        <div className="mt-6">
          <EmptyState title="No samples yet for this range. Running containers are sampled every 10 seconds." />
        </div>
      ) : (
        <>
          <div className="mt-6 grid gap-6 lg:grid-cols-2">
            <ChartCard
              title="CPU by service"
              value={`total ${fmtCell(view.cpuTotal.at(-1), (v) => `${v.toFixed(1)}%`)}`}
              table={{
                columns: ["Time", "Total", ...view.cpu.map((s) => s.label)],
                rows: sampleRows(data.ts.map((_, i) => i)).map((i) => [timeLabel(data.ts[i]!, range), fmtCell(view.cpuTotal[i], (v) => `${v.toFixed(1)}%`), ...view.cpu.map((s) => fmtCell(s.values[i], (v) => `${v.toFixed(1)}%`))]),
              }}
            >
              <TimeSeriesChart ariaLabel="CPU by service" ts={data.ts} series={view.cpu} format={(v) => `${v.toFixed(v < 10 ? 1 : 0)}%`} yMin={0} />
            </ChartCard>
            <ChartCard
              title="Memory by service"
              value={`total ${fmtCell(view.memTotal.at(-1), bytes)}`}
              table={{
                columns: ["Time", "Total", ...view.mem.map((s) => s.label)],
                rows: sampleRows(data.ts.map((_, i) => i)).map((i) => [timeLabel(data.ts[i]!, range), fmtCell(view.memTotal[i], bytes), ...view.mem.map((s) => fmtCell(s.values[i], bytes))]),
              }}
            >
              <TimeSeriesChart ariaLabel="Memory by service" ts={data.ts} series={view.mem} format={bytes} yMin={0} />
            </ChartCard>
            <ChartCard
              title="Network (all services)"
              value={`↓ ${fmtCell(view.rx.at(-1), rate)} · ↑ ${fmtCell(view.tx.at(-1), rate)}`}
              table={{
                columns: ["Time", "Received", "Sent"],
                rows: sampleRows(data.ts.map((_, i) => i)).map((i) => [timeLabel(data.ts[i]!, range), fmtCell(view.rx[i], rate), fmtCell(view.tx[i], rate)]),
              }}
              className="lg:col-span-2"
            >
              <TimeSeriesChart
                ariaLabel="Project network throughput"
                ts={data.ts}
                series={[
                  { label: "↓ received", values: view.rx, color: SERIES[0]! },
                  { label: "↑ sent", values: view.tx, color: SERIES[1]! },
                ]}
                format={rate}
                yMin={0}
                height={180}
              />
            </ChartCard>
          </div>
          <h2 className="mt-10 border-b border-line-soft pb-3 text-lg font-semibold">Per service ({range})</h2>
          <div className="mt-4">
            <Table>
              <THead>
                <tr>
                  <TH>Service</TH>
                  <TH className="text-right">CPU avg</TH>
                  <TH className="text-right">CPU max</TH>
                  <TH className="text-right">RAM avg</TH>
                  <TH className="text-right">RAM max</TH>
                </tr>
              </THead>
              <TBody>
                {view.stats.map((s, i) => (
                  <TR key={s.service}>
                    <TD className="font-medium">
                      <span className="mr-2 inline-block h-[3px] w-2.5 align-middle" style={{ background: i < 7 ? SERIES[i] : SERIES[7] }} aria-hidden />
                      {s.service}
                    </TD>
                    <TD className="text-right font-mono tnum">{fmtCell(s.cpuAvg, (v) => `${v.toFixed(1)}%`)}</TD>
                    <TD className="text-right font-mono tnum">{fmtCell(s.cpuMax, (v) => `${v.toFixed(1)}%`)}</TD>
                    <TD className="text-right font-mono tnum">{fmtCell(s.memAvg, bytes)}</TD>
                    <TD className="text-right font-mono tnum">{fmtCell(s.memMax, bytes)}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        </>
      )}
    </>
  );
}
