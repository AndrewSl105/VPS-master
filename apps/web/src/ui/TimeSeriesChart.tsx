import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { cn } from "../lib/cn";

export interface ChartSeries {
  label: string;
  values: (number | null)[];
  /** CSS color or var(--…) — resolved at render time. */
  color: string;
  fill?: boolean;
}

const cssColor = (c: string) =>
  c.startsWith("var(") ? getComputedStyle(document.documentElement).getPropertyValue(c.slice(4, -1)).trim() || "#0a0a0a" : c;

function withAlpha(hex: string, a: number) {
  const h = hex.replace("#", "");
  if (h.length !== 6) return hex;
  return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${a})`;
}

const MONO = '11px "JetBrains Mono Variable", ui-monospace, monospace';

/**
 * Time series on one y-axis (never dual-axis). 2px lines, ~10% area wash, recessive hairline grid,
 * crosshair with a live value readout (uPlot legend) under the plot. Gaps (null) are not bridged.
 */
export function TimeSeriesChart({
  ts,
  series,
  format,
  height = 200,
  yMin,
  yMax,
  ariaLabel,
}: {
  ts: number[]; // ms
  series: ChartSeries[];
  format: (v: number) => string;
  height?: number;
  yMin?: number;
  yMax?: number;
  ariaLabel: string;
}) {
  const el = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const shape = series.map((s) => `${s.label}|${s.color}|${!!s.fill}`).join(",");
  const data = useMemo(() => [ts.map((t) => t / 1000), ...series.map((s) => s.values)] as uPlot.AlignedData, [ts, series]);

  // (Re)create when the set of series changes.
  useEffect(() => {
    if (!el.current) return;
    const grid = cssColor("var(--grid)");
    const muted = cssColor("var(--fg-muted)");
    const opts: uPlot.Options = {
      width: el.current.clientWidth || 600,
      height,
      padding: [8, 8, 0, 0],
      cursor: { points: { size: 8, width: 2, stroke: cssColor("var(--bg)") }, drag: { x: false, y: false } },
      legend: { show: true, live: true },
      scales: {
        x: { time: true },
        y: { range: (_u, lo, hi) => [yMin ?? Math.min(0, lo), yMax ?? (hi > 0 ? hi * 1.1 : 1)] },
      },
      axes: [
        {
          stroke: muted,
          font: MONO,
          space: 72,
          grid: { stroke: grid, width: 1 },
          ticks: { stroke: grid, width: 1, size: 4 },
          // One line per tick; time of day for short spans, date for long ones.
          values: (u, splits) => {
            const span = (u.scales.x!.max ?? 0) - (u.scales.x!.min ?? 0);
            return splits.map((s) =>
              new Date(s * 1000).toLocaleString(
                [],
                span <= 36 * 3600 ? { hour: "2-digit", minute: "2-digit", hour12: false } : { month: "short", day: "numeric" },
              ),
            );
          },
        },
        {
          stroke: muted,
          font: MONO,
          size: 64,
          grid: { stroke: grid, width: 1 },
          ticks: { show: false },
          values: (_u, vals) => vals.map((v) => format(v)),
        },
      ],
      series: [
        { value: (_u, v) => (v == null ? "—" : new Date(v * 1000).toLocaleString([], { hour12: false, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" })) },
        ...series.map((s) => {
          const c = cssColor(s.color);
          return {
            label: s.label,
            stroke: c,
            width: 1.5,
            fill: s.fill ? withAlpha(c, 0.1) : undefined,
            points: { show: false },
            spanGaps: false,
            value: (_u: uPlot, v: number | null) => (v == null ? "—" : format(v)),
          };
        }),
      ],
    };
    plot.current = new uPlot(opts, data, el.current);
    const ro = new ResizeObserver(() => el.current && plot.current?.setSize({ width: el.current.clientWidth, height }));
    ro.observe(el.current);
    return () => {
      ro.disconnect();
      plot.current?.destroy();
      plot.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- data is pushed via setData below
  }, [shape, height, yMin, yMax]);

  useEffect(() => {
    plot.current?.setData(data);
  }, [data]);

  return <div ref={el} role="img" aria-label={ariaLabel} className="panel-chart w-full" />;
}

/** Card with title, current value, chart ⇄ table toggle (table view is the accessible alternative). */
export function ChartCard({
  title,
  value,
  children,
  table,
  className,
}: {
  title: string;
  value?: ReactNode;
  children: ReactNode;
  table: { columns: string[]; rows: (string | number)[][] };
  className?: string;
}) {
  const [view, setView] = useState<"chart" | "table">("chart");
  return (
    <section className={cn("border-strong bg-bg", className)} aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-4 py-3">
        <div className="flex items-baseline gap-3">
          <h3 className="text-sm font-semibold">{title}</h3>
          {value && <span className="font-mono text-xs text-muted tnum">{value}</span>}
        </div>
        <div className="inline-flex border border-line-soft text-xs" role="tablist" aria-label={`${title} view`}>
          {(["chart", "table"] as const).map((v) => (
            <button
              key={v}
              role="tab"
              aria-selected={view === v}
              onClick={() => setView(v)}
              className={cn("h-6 cursor-pointer px-2 capitalize", view === v ? "bg-fg text-bg" : "hover:bg-hover")}
            >
              {v}
            </button>
          ))}
        </div>
      </div>
      <div className="px-2 pt-2 pb-1">
        {view === "chart" ? (
          children
        ) : (
          <div className="max-h-[260px] overflow-auto">
            <table className="w-full font-mono text-xs tnum">
              <thead className="sticky top-0 bg-bg">
                <tr>
                  {table.columns.map((c, i) => (
                    <th key={c} className={cn("px-2 py-1.5 font-medium label-mono", i ? "text-right" : "text-left")}>
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((r, i) => (
                  <tr key={i} className="border-t border-line-soft">
                    {r.map((cell, j) => (
                      <td key={j} className={cn("px-2 py-1", j ? "text-right" : "text-left")}>
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

/** Evenly sample up to `max` rows (newest last) for the table view. */
export function sampleRows<T>(items: T[], max = 48): T[] {
  if (items.length <= max) return items;
  const step = items.length / max;
  return Array.from({ length: max }, (_, i) => items[Math.min(items.length - 1, Math.round((i + 1) * step) - 1)]!);
}
