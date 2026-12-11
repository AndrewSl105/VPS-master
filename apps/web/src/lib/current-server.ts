import { useEffect, useSyncExternalStore } from "react";
import { useLocation } from "react-router";
import type { ServerDto } from "@panel/shared";
import { useServers } from "../api/servers";

const KEY = "panel.server";

function stored(): string {
  try {
    return localStorage.getItem(KEY) || "local";
  } catch {
    return "local";
  }
}

// One shared value for every component (sidebar links, switcher, terminal page).
let current = stored();
const listeners = new Set<() => void>();
function store(id: string) {
  if (id === current) return;
  current = id;
  try {
    localStorage.setItem(KEY, id);
  } catch {
    /* private mode etc. */
  }
  for (const fn of listeners) fn();
}
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** /servers/:id/… in the URL wins; otherwise the last server picked (localStorage), else local. */
export function serverIdFromPath(pathname: string): string | null {
  const m = /^\/servers\/([^/]+)/.exec(pathname);
  return m && m[1] !== "new" ? decodeURIComponent(m[1]!) : null;
}

/** The server the sidebar's Docker / Server sections act on. */
export function useCurrentServer(): { id: string; server: ServerDto | undefined; servers: ServerDto[]; select: (id: string) => void } {
  const { pathname } = useLocation();
  const { data } = useServers();
  const picked = useSyncExternalStore(subscribe, () => current);
  const fromPath = serverIdFromPath(pathname);
  useEffect(() => {
    if (fromPath) store(fromPath);
  }, [fromPath]);
  const servers = data ?? [];
  let id = fromPath ?? picked;
  if (data && !servers.some((s) => s.id === id)) id = "local"; // removed server
  return {
    id,
    server: servers.find((s) => s.id === id),
    servers,
    select: store,
  };
}
