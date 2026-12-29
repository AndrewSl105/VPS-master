import { Command } from "cmdk";
import { useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import type { ContainerDto } from "@panel/shared";
import { api } from "../api/client";
import { useDeploy, useOverview, useProjectAction } from "../api/hooks";
import { Icon } from "../ui/Icon";
import { useToast } from "../ui/Toast";
import { useServers } from "../api/servers";
import { isProvisioned, newProjectPath, useActiveServer } from "../lib/current-server";
import { GLOBAL_NAV_ITEMS, serverNav } from "./nav";

const itemClass =
  "flex h-10 cursor-pointer items-center gap-2.5 px-3 text-sm data-[selected=true]:bg-accent-soft data-[selected=true]:text-accent";
const groupClass =
  "[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:font-mono [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:tracking-[0.08em] [&_[cmdk-group-heading]]:text-muted [&_[cmdk-group-heading]]:uppercase";

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const navigate = useNavigate();
  const { data } = useOverview();
  const { toast } = useToast();
  const deploy = useDeploy();
  const action = useProjectAction();
  const projects = data?.projects ?? [];
  const servers = useServers();
  const { id: activeId, server } = useActiveServer();
  const ready = !!server && isProvisioned(server);
  const sv = `/servers/${encodeURIComponent(activeId ?? "")}`;
  const pages = [...(server ? serverNav(server.id, [], ready).flatMap((s) => s.items) : []), ...GLOBAL_NAV_ITEMS];
  // Containers of the active server; none on panel-wide pages.
  const containers = useQuery({
    queryKey: ["containers", activeId, "all"],
    queryFn: () => api<ContainerDto[]>(`${sv}/containers`),
    enabled: open && ready,
    staleTime: 10_000,
  });

  const run = (fn: () => void) => {
    onOpenChange(false);
    fn();
  };

  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Command palette"
      overlayClassName="fixed inset-0 z-40 bg-fg/30"
      contentClassName="fixed top-[12vh] left-1/2 z-50 w-[min(640px,calc(100vw-32px))] -translate-x-1/2 border-strong bg-bg shadow-pop"
    >
      <div className="flex items-center gap-2.5 border-b border-line-soft px-4">
        <Icon name="search" className="text-muted" />
        <Command.Input
          placeholder="Search projects, pages, actions…"
          className="h-12 flex-1 bg-transparent text-[15px] outline-none placeholder:text-muted"
        />
      </div>
      <Command.List className="max-h-[min(420px,60vh)] overflow-y-auto pb-2">
        <Command.Empty className="px-4 py-6 text-center text-sm text-muted">No results.</Command.Empty>
        {projects.length > 0 && (
          <Command.Group heading="Projects" className={groupClass}>
            {projects.map((p) => (
              <Command.Item
                key={p.id}
                value={`project ${p.name}`}
                className={itemClass}
                onSelect={() => run(() => navigate(`/projects/${p.slug}`))}
              >
                <Icon name="folder" /> {p.name}
              </Command.Item>
            ))}
          </Command.Group>
        )}
        {projects.length > 0 && (
          <Command.Group heading="Actions" className={groupClass}>
            {projects.map((p) => (
              <Command.Item
                key={`deploy-${p.id}`}
                value={`deploy ${p.name}`}
                className={itemClass}
                onSelect={() =>
                  run(() =>
                    deploy.mutate(
                      { projectId: p.id, mode: "latest" },
                      {
                        onSuccess: (d) => {
                          toast(`Deploy of ${p.name} queued`);
                          navigate(`/projects/${p.slug}/deploys/${d.id}`);
                        },
                        onError: (e) => toast(e.message, "error"),
                      },
                    ),
                  )
                }
              >
                <Icon name="rocket" /> Deploy {p.name}
              </Command.Item>
            ))}
            {projects.map((p) => (
              <Command.Item
                key={`redeploy-${p.id}`}
                value={`redeploy ${p.name}`}
                className={itemClass}
                onSelect={() =>
                  run(() =>
                    deploy.mutate(
                      { projectId: p.id, mode: "redeploy" },
                      {
                        onSuccess: (d) => (toast(`Redeploy of ${p.name} queued`), navigate(`/projects/${p.slug}/deploys/${d.id}`)),
                        onError: (e) => toast(e.message, "error"),
                      },
                    ),
                  )
                }
              >
                <Icon name="refresh" /> Redeploy {p.name}
              </Command.Item>
            ))}
            {projects
              .filter((p) => p.servicesTotal > 0)
              .map((p) => (
                <Command.Item
                  key={`restart-${p.id}`}
                  value={`restart ${p.name}`}
                  className={itemClass}
                  onSelect={() =>
                    run(() =>
                      action.mutate(
                        { projectId: p.id, action: "restart" },
                        { onSuccess: () => toast(`${p.name} restarted`), onError: (e) => toast(e.message, "error") },
                      ),
                    )
                  }
                >
                  <Icon name="refresh" /> Restart {p.name}
                </Command.Item>
              ))}
          </Command.Group>
        )}
        {ready && !!containers.data?.length && (
          <Command.Group heading="Containers" className={groupClass}>
            {containers.data.map((c) => (
              <Command.Item
                key={c.id}
                value={`container ${c.name} ${c.service ?? ""} ${c.composeProject ?? ""}`}
                className={itemClass}
                onSelect={() => run(() => navigate(c.project ? `/projects/${c.project.slug}/containers` : `${sv}/containers?q=${encodeURIComponent(c.name)}`))}
              >
                <Icon name="box" /> <span className="font-mono">{c.name}</span>
                <span className="ml-auto text-xs text-muted">{c.state}</span>
              </Command.Item>
            ))}
          </Command.Group>
        )}
        {!!servers.data?.length && (
          <Command.Group heading="Servers" className={groupClass}>
            {servers.data.map((s) => (
              <Command.Item key={`go-${s.id}`} value={`server go ${s.name} ${s.publicIpv4 ?? ""}`} className={itemClass} onSelect={() => run(() => navigate(`/servers/${s.id}`))}>
                <Icon name="server" /> Go to server {s.name}
                <span className="ml-auto text-xs text-muted">{s.status}</span>
              </Command.Item>
            ))}
            {servers.data.map((s) => (
              <Command.Item
                key={`sh-${s.id}`}
                value={`server shell terminal ssh ${s.name}`}
                className={itemClass}
                onSelect={() => run(() => navigate(`/servers/${s.id}/terminal?target=host`))}
              >
                <Icon name="terminal" /> Shell on server {s.name}
              </Command.Item>
            ))}
          </Command.Group>
        )}
        {ready && <Command.Group heading="Terminal" className={groupClass}>
          <Command.Item value="terminal server shell root ssh" className={itemClass} onSelect={() => run(() => navigate(`${sv}/terminal?target=host`))}>
            <Icon name="terminal" /> Open shell on {server.name}
          </Command.Item>
          {containers.data
            ?.filter((c) => c.state === "running" && !c.protected)
            .map((c) => (
              <Command.Item
                key={`term-${c.id}`}
                value={`terminal shell exec ${c.name}`}
                className={itemClass}
                onSelect={() => run(() => navigate(`${sv}/terminal?container=${c.id}`))}
              >
                <Icon name="terminal" /> Shell in <span className="font-mono">{c.name}</span>
              </Command.Item>
            ))}
        </Command.Group>}
        <Command.Group heading="Create" className={groupClass}>
          <Command.Item value="new project create" className={itemClass} onSelect={() => run(() => navigate(newProjectPath(activeId)))}>
            <Icon name="plus" /> New project
          </Command.Item>
          <Command.Item value="add server new create ssh" className={itemClass} onSelect={() => run(() => navigate("/servers/new"))}>
            <Icon name="server" /> Add server
          </Command.Item>
        </Command.Group>
        <Command.Group heading="Go to" className={groupClass}>
          {pages.map((i) => (
            <Command.Item
              key={i.to}
              value={`go ${i.label}`}
              className={itemClass}
              onSelect={() => run(() => navigate(i.to))}
            >
              <Icon name={i.icon} /> {i.label}
            </Command.Item>
          ))}
        </Command.Group>
      </Command.List>
    </Command.Dialog>
  );
}
