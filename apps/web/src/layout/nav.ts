import type { IconName } from "../ui/Icon";

export interface NavItem {
  to: string;
  label: string;
  icon: IconName;
  /** Phase in which the page becomes functional (placeholder until then). */
  phase?: number;
}

export interface NavSection {
  section?: string;
  items: NavItem[];
}

/** Sidebar sections. Docker and Server pages act on `serverId` (the server switcher). */
export function navFor(serverId: string): NavSection[] {
  const sv = `/servers/${encodeURIComponent(serverId)}`;
  return [
    {
      items: [
        { to: "/", label: "Projects", icon: "folder" },
        { to: "/env-groups", label: "Environment Groups", icon: "layers" },
      ],
    },
    {
      section: "Servers",
      items: [{ to: "/servers", label: "All servers", icon: "server" }],
    },
    {
      section: "Docker",
      items: [
        { to: `${sv}/containers`, label: "Containers", icon: "box" },
        { to: `${sv}/images`, label: "Images", icon: "image" },
        { to: `${sv}/volumes`, label: "Volumes", icon: "database" },
        { to: `${sv}/networks`, label: "Networks", icon: "network" },
        { to: `${sv}/disk`, label: "Disk usage", icon: "pie" },
      ],
    },
    {
      section: "Server",
      items: [
        { to: `${sv}/metrics`, label: "Metrics", icon: "activity" },
        { to: `${sv}/cleanup`, label: "Cleanup", icon: "broom" },
        { to: "/terminal", label: "Terminal", icon: "terminal" },
      ],
    },
    {
      section: "Settings",
      items: [
        { to: "/settings/github", label: "GitHub", icon: "git" },
        { to: "/settings/domains", label: "Domains", icon: "globe" },
        { to: "/settings/backups", label: "Backups", icon: "database" },
        { to: "/settings/security", label: "Security", icon: "shield" },
        { to: "/settings/api", label: "API & MCP", icon: "key" },
        { to: "/settings/audit", label: "Audit log", icon: "list" },
        { to: "/settings/updates", label: "Updates", icon: "download" },
      ],
    },
  ];
}

/** For lookups that don't depend on the server (titles, command palette): the local server's paths. */
export const NAV = navFor("local");
export const ALL_NAV_ITEMS = NAV.flatMap((s) => s.items);

/** The active item is the one with the longest matching path (so /servers/x/containers is "Containers", not "All servers"). */
export function activeNavItem(items: NavItem[], pathname: string): NavItem | undefined {
  let best: NavItem | undefined;
  for (const item of items) {
    const hit = item.to === "/" ? pathname === "/" || pathname.startsWith("/projects") : pathname === item.to || pathname.startsWith(`${item.to}/`);
    if (hit && (!best || item.to.length > best.to.length)) best = item;
  }
  return best;
}

export function isNavActive(item: NavItem, pathname: string): boolean {
  return activeNavItem(ALL_NAV_ITEMS, pathname) === item;
}
