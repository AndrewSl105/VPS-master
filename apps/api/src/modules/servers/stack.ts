import fs from "node:fs";
import path from "node:path";

/** Data root on every non-local node. */
export const NODE_DATA_DIR = "/var/lib/panel-node";
export const NODE_STACK_PROJECT = "panel-node";
export const NODE_CADDY_CONTAINER = "panel-node-caddy";

/**
 * Host directory of the node Caddy's admin socket (bind-mounted to /run/caddy-admin in the container).
 * Same path for the ssh and agent transports, so switching transports never recreates Caddy.
 * /run is a tmpfs: Docker recreates the bind source after a reboot.
 */
export const NODE_CADDY_ADMIN_DIR = "/run/panel-node/caddy";

/** Directories onboarding creates under the node root (all 0700). */
export const nodeDirs = (root: string) => ({
  root,
  projects: `${root}/projects`,
  stack: `${root}/stack`,
});

/** Bootstrap Caddyfile: only the admin socket. The panel pushes the real (JSON) config; --resume keeps it across restarts. */
export const NODE_CADDYFILE = "{\n\tadmin unix//run/caddy-admin/admin.sock\n}\n";

/**
 * docker-compose.yml of the node stack (JSON is valid YAML). Caddy publishes 80/443 unless they were
 * taken by something else at onboarding and the user chose to continue without domains.
 */
export function nodeStackCompose(opts: { publishPorts: boolean }): string {
  const caddy: Record<string, unknown> = {
    image: "caddy:2.10-alpine",
    container_name: NODE_CADDY_CONTAINER,
    restart: "unless-stopped",
    command: ["caddy", "run", "--resume", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"],
    volumes: [
      "./Caddyfile:/etc/caddy/Caddyfile:ro",
      "caddy_data:/data",
      "caddy_config:/config",
      // Admin API socket on the host (root-only dir), reached by the panel over SSH; never on a network.
      `${NODE_CADDY_ADMIN_DIR}:/run/caddy-admin`,
    ],
    labels: { "panel.managed": "system" },
    networks: ["panel_proxy"],
    logging: { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } },
  };
  if (opts.publishPorts) caddy.ports = ["80:80", "443:443", "443:443/udp"];
  return JSON.stringify(
    {
      name: NODE_STACK_PROJECT,
      services: { caddy },
      volumes: { caddy_data: {}, caddy_config: {} },
      networks: { panel_proxy: { external: true, name: "panel_proxy" } },
    },
    null,
    2,
  );
}

/** Contents of scripts/node-bootstrap.sh (shipped in the image at SCRIPTS_DIR). */
export function nodeBootstrapScript(): string {
  const candidates = [
    process.env.SCRIPTS_DIR,
    "/app/scripts",
    path.resolve(process.cwd(), "scripts"),
    path.resolve(process.cwd(), "../../scripts"),
  ].filter((d): d is string => !!d);
  for (const dir of candidates) {
    const file = path.join(dir, "node-bootstrap.sh");
    if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
  }
  throw new Error("scripts/node-bootstrap.sh not found (set SCRIPTS_DIR)");
}
