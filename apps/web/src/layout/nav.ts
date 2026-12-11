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

export const NAV: NavSection[] = [
  {
    items: [
      { to: "/", label: "Projects", icon: "folder" },
      { to: "/env-groups", label: "Environment Groups", icon: "layers" },
    ],
  },
  {
    section: "Servers",
    items: [{ to: "/servers", label: "Servers", icon: "server" }],
  },
  {
    section: "Docker",
    items: [
      { to: "/containers", label: "Containers", icon: "box" },
      { to: "/images", label: "Images", icon: "image" },
      { to: "/volumes", label: "Volumes", icon: "database" },
      { to: "/networks", label: "Networks", icon: "network" },
      { to: "/disk", label: "Disk usage", icon: "pie" },
    ],
  },
  {
    section: "Server",
    items: [
      { to: "/metrics", label: "Metrics", icon: "activity" },
      { to: "/cleanup", label: "Cleanup", icon: "broom" },
      { to: "/terminal", label: "Terminal", icon: "terminal" },
    ],
  },
  {
    section: "Settings",
    items: [
      { to: "/settings/github", label: "GitHub", icon: "git" },
      { to: "/settings/domains", label: "Domains", icon: "globe" },
      { to: "/settings/security", label: "Security", icon: "shield" },
      { to: "/settings/api", label: "API & MCP", icon: "key" },
      { to: "/settings/audit", label: "Audit log", icon: "list" },
    ],
  },
];

export const ALL_NAV_ITEMS = NAV.flatMap((s) => s.items);

export function isNavActive(item: NavItem, pathname: string): boolean {
  if (item.to === "/") return pathname === "/" || pathname.startsWith("/projects");
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}
