import { useLocation } from "react-router";
import type { ServerDto } from "@panel/shared";
import { useOverview } from "../api/hooks";
import { useServers } from "../api/servers";

/** /servers/:id/… → id (not /servers/new). */
export function serverIdFromPath(pathname: string): string | null {
  const m = /^\/servers\/([^/]+)/.exec(pathname);
  return m && m[1] !== "new" ? decodeURIComponent(m[1]!) : null;
}

/** /projects/:slug/… → slug (not /projects/new). */
export function projectSlugFromPath(pathname: string): string | null {
  const m = /^\/projects\/([^/]+)/.exec(pathname);
  return m && m[1] !== "new" ? decodeURIComponent(m[1]!) : null;
}

/** Docker and metrics pages exist only once the server is set up. */
export const isProvisioned = (s: ServerDto) => s.transport === "local" || (!!s.dockerVersion && s.status !== "onboarding");

/** Where picking a server leads: the same page of that server when on a server page, else its overview. */
export function switchServerPath(pathname: string, id: string): string {
  const base = `/servers/${encodeURIComponent(id)}`;
  const page = /^\/servers\/[^/]+\/([^/]+)/.exec(pathname)?.[1];
  return page && serverIdFromPath(pathname) ? `${base}/${page}` : base;
}

export const newProjectPath = (serverId: string | null) => (serverId ? `/projects/new?server=${encodeURIComponent(serverId)}` : "/projects/new");

export interface ActiveServer {
  /** null: no server is active (home, settings and other panel-wide pages). */
  id: string | null;
  server: ServerDto | undefined;
  servers: ServerDto[];
  /** The URL points at a server or project that is still loading. */
  resolving: boolean;
}

/**
 * The active server. The URL is the only source: a server's own pages, or a project (the server it runs on).
 * Nothing is remembered between pages, so what the header shows is always what the page acts on.
 */
export function useActiveServer(): ActiveServer {
  const { pathname, search } = useLocation();
  const { data, isPending } = useServers();
  const overview = useOverview();
  const servers = data ?? [];
  const slug = projectSlugFromPath(pathname);
  const wanted = slug
    ? (overview.data?.projects.find((p) => p.slug === slug || p.id === slug)?.serverId ?? null)
    : pathname === "/projects/new"
      ? new URLSearchParams(search).get("server")
      : serverIdFromPath(pathname);
  const server = servers.find((s) => s.id === wanted);
  return {
    id: server?.id ?? null,
    server,
    servers,
    resolving: slug ? overview.isPending || (!!wanted && isPending) : !!wanted && isPending,
  };
}
