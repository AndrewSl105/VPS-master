import { useExposure } from "../../api/hooks";
import { cn } from "../../lib/cn";
import { Icon } from "../../ui/Icon";

/** Red/amber block listing risky ports published on all interfaces. Renders nothing when all is well. */
export function ExposureWarnings({ project, serverName, className }: { project?: string; serverName?: string; className?: string }) {
  const { data } = useExposure(project);
  if (!data?.warnings.length) return null;
  const critical = data.warnings.some((w) => w.severity === "critical");
  return (
    <section
      aria-label="Ports open to the internet"
      className={cn("border px-4 py-3", critical ? "border-failed-fg/50 bg-failed-bg" : "border-building-fg/40 bg-building-bg", className)}
    >
      <div className={cn("flex items-center gap-2 text-sm font-semibold", critical ? "text-failed-fg" : "text-building-fg")}>
        <Icon name="alert" size={14} />
        {data.warnings.length} port{data.warnings.length === 1 ? "" : "s"} open to the internet{serverName && ` on ${serverName}`}
      </div>
      <ul className="mt-2 flex flex-col gap-2 text-[13px]">
        {data.warnings.map((w) => (
          <li key={`${w.containerId}-${w.publicPort}`} className="flex flex-col gap-0.5">
            <span>
              <span className={cn("font-mono font-medium", w.severity === "critical" ? "text-failed-fg" : "text-building-fg")}>
                {w.hostIp}:{w.publicPort}
              </span>{" "}
              <span className="text-fg">
                {w.what} — {w.project ? `${w.project}/${w.service}` : w.containerName}
              </span>
            </span>
            <span className="text-xs text-muted">{w.advice}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 border-t border-line-soft pt-2 text-xs text-muted">
        {data.ufw.available ? `ufw: ${data.ufw.enabled ? `on (${data.ufw.rules} rules)` : "off"}. ` : ""}
        {data.ufw.note} The panel doesn’t change compose files.
      </p>
    </section>
  );
}
