import type { ProjectSummary } from "@panel/shared";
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

/** Menu while no server is active: panel-wide pages only. */
export const GLOBAL_NAV: NavSection[] = [
  {
    items: [
      { to: "/", label: "Home", icon: "home" },
      { to: "/servers", label: "Servers", icon: "server" },
      { to: "/env-groups", label: "Environment Groups", icon: "layers" },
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
export const GLOBAL_NAV_ITEMS = GLOBAL_NAV.flatMap((s) => s.items);

/** Detailed menu of the active server. `ready` is false until setup finishes: its other pages don't work yet. */
export function serverNav(serverId: string, projects: Pick<ProjectSummary, "slug" | "name">[], ready = true): NavSection[] {
  const sv = `/servers/${encodeURIComponent(serverId)}`;
  const overview: NavSection = { items: [{ to: sv, label: "Overview", icon: "home" }] };
  if (!ready) return [overview];
  return [
    overview,
    ...(projects.length
      ? [{ section: "Projects", items: projects.map((p): NavItem => ({ to: `/projects/${p.slug}`, label: p.name, icon: "folder" })) }]
      : []),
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
        { to: `${sv}/terminal`, label: "Terminal", icon: "terminal" },
        { to: `${sv}/settings`, label: "Server settings", icon: "settings" },
      ],
    },
  ];
}

/** The active item is the one with the longest matching path (so /servers/x/containers is "Containers", not "Overview"). */
export function activeNavItem(items: NavItem[], pathname: string): NavItem | undefined {
  let best: NavItem | undefined;
  for (const item of items) {
    const hit = pathname === item.to || (item.to !== "/" && pathname.startsWith(`${item.to}/`));
    if (hit && (!best || item.to.length > best.to.length)) best = item;
  }
  return best;
}
