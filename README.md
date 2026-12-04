# panel

Self-hosted deploy panel for a single VPS — a lightweight Coolify + Portainer replacement:
GitHub → `docker compose` deploys with live logs and one-click rollback, a simple env editor,
server and container metrics, Docker management, scheduled cleanup, and domains with automatic HTTPS.

## Install

```bash
git clone <this repo> /root/panel && cd /root/panel
sudo ./install.sh --domain panel.example.com --email you@example.com
```

Point the domain's A record at the server first; ports 80 and 443 must be free (the installer checks).
Open the URL and create the admin account. Then turn on two-factor auth in Settings → Security.

| Task | Command |
|---|---|
| Update | `sudo ./install.sh --update` |
| Change panel domain | `sudo ./install.sh --domain new.example.com` |
| Locked out of 2FA | `sudo ./install.sh --reset-2fa` |
| Forgot password | `sudo ./install.sh --reset-password` |
| Logs | `docker logs -f panel` · `docker logs -f panel-caddy` |

Runtime data lives in `/var/lib/panel` (`panel.db`, `.env.panel` with the master key, cached repos and deploy logs).
**Back up `panel.db` and `.env.panel` together** — secrets in the DB can't be decrypted without the key.

## How deploys work

`git fetch` (cached clone) → `.env` (env groups + project vars, mode 600) → `docker compose build --pull` →
tag images `<slug>-<service>:<sha7>` → `docker compose up -d` pinned to those tags → health check.
Rollback reuses the snapshot images and the exact env of that deploy, without rebuilding.
Push-to-deploy: Project → Settings → Auto-deploy (GitHub webhook, `X-Hub-Signature-256` verified).

## Terminal

Sidebar → **Terminal** opens shells in tabs or separate windows: inside any running container, or a **root shell on the
server** (enable it in Settings → Security; each session asks for your password and 2FA code, valid for 15 minutes).
Turn on two-factor auth before enabling the server shell.

## MCP (AI assistants)

The panel is an MCP server at `https://<panel-domain>/mcp`. Create a token in **Settings → API & MCP**
(scope `read`, `deploy` or `admin`), then e.g. in Claude Code:

```bash
claude mcp add --transport http panel https://<panel-domain>/mcp --header "Authorization: Bearer pnl_…"
```

Tools cover projects, deploys and rollbacks, deploy/container logs, server status, env variable names
(values of secrets are never returned), and cleanup. All writes are audited with the token's name.

## Develop

```bash
pnpm install
cp apps/api/.env.example apps/api/.env.dev   # fill in keys
pnpm db:generate                              # after editing apps/api/src/db/schema.ts
pnpm dev:api & pnpm dev:web                   # http://localhost:5173
pnpm check                                    # eslint + tsc
```

Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · Changes: [CHANGELOG.md](CHANGELOG.md)
