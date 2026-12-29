<div align="center">

<img src="apps/web/public/favicon.svg" width="96" height="96" alt="VPS master logo">

# VPS master

**Self-hosted deploy panel: GitHub → `docker compose` on your own servers, with domains, HTTPS and backups.**

[![Version](https://img.shields.io/badge/version-0.12.0-111?style=flat-square)](CHANGELOG.md)
[![Fastify](https://img.shields.io/badge/Fastify-5-000?style=flat-square&logo=fastify&logoColor=white)](https://fastify.dev)
[![React](https://img.shields.io/badge/React-19-20232a?style=flat-square&logo=react&logoColor=61DAFB)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![SQLite](https://img.shields.io/badge/SQLite-Drizzle-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://orm.drizzle.team)
[![Go agent](https://img.shields.io/badge/agent-Go-00ADD8?style=flat-square&logo=go&logoColor=white)](agent)
[![Docker](https://img.shields.io/badge/Docker-compose-2496ED?style=flat-square&logo=docker&logoColor=white)](https://docs.docker.com/compose/)
[![Caddy](https://img.shields.io/badge/Caddy-auto%20HTTPS-1F88C0?style=flat-square&logo=caddy&logoColor=white)](https://caddyserver.com)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)](LICENSE)

`Ubuntu 24.04` · `one VPS or many` · `SSH or agent` · `MCP for AI assistants`

[Install](#install) · [How deploys work](#how-deploys-work) · [Servers](#servers) · [Backups](#backups) · [Terminal](#terminal) · [MCP](#mcp-ai-assistants) · [Domains](#domains) · [Develop](#develop)

[![Install](https://img.shields.io/badge/install-one%20command-E5383B?style=for-the-badge&logo=gnubash&logoColor=white)](#install)
[![Architecture](https://img.shields.io/badge/docs-architecture-111?style=for-the-badge&logo=readthedocs&logoColor=white)](docs/ARCHITECTURE.md)
[![Multi-server](https://img.shields.io/badge/docs-multi--server-2B2D42?style=for-the-badge&logo=serverless&logoColor=white)](docs/MULTI_SERVER.md)

</div>

---

A lightweight Coolify + Portainer replacement: GitHub → `docker compose` deploys with live logs and one-click
rollback, a simple env editor, server and container metrics, Docker management, scheduled cleanup, domains with
automatic HTTPS, and encrypted backups. Runs on one VPS, and deploys to as many more servers as you add (by IP and
root password, or with a small Go agent).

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

`git fetch` (cached clone) → `.env` (env groups + project vars, mode 600) → `docker compose build` (layer cache:
only services whose files changed actually rebuild) → tag images `<slug>-<service>:<sha7>` → `docker compose up -d`
pinned to those tags → health check.
A service whose built image is identical to the running one keeps its current tag, so `up` doesn't restart it — only
changed services (new image, env or compose config) are recreated. Base images (`FROM …`) are re-pulled only on
**Redeploy**; a regular deploy uses the cached ones.
Rollback reuses the snapshot images and the exact env of that deploy, without rebuilding.

Other env files the compose file names (`env_file: ./server/.env`) can be imported on the project's Environment tab.
From then on the panel writes them on each deploy, mode 600. Files that were not imported are never touched. If an
imported file was edited on the server, the deploy stops until you import it again or keep the panel's version.
Push-to-deploy: Project → Settings → Auto-deploy (GitHub webhook, `X-Hub-Signature-256` verified).

## Servers

The server the panel runs on is **local**. Add more in **Servers → Add server**: enter the IP (or hostname) and the
root password, or a private key. The panel:

1. reads the server's SSH host key and shows its fingerprint. Nothing, not even the password, is sent until you confirm it
   (compare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` in your provider's console);
2. checks the OS (Ubuntu 22.04/24.04, Debian 12) and that ports 80/443 are free;
3. installs its own SSH key, then **forgets the password**: it is never stored;
4. installs Docker + compose if missing, and starts the node stack (Caddy for the server's domains) in `/var/lib/panel-node`;
5. detects the public IP and verifies Docker and Caddy through the tunnel.

This takes 1–3 minutes. Users other than root need passwordless sudo. You can choose to connect **through the agent**
instead of SSH, or use **Add server → Agent command** for servers the panel can't reach over SSH (behind NAT):

```bash
curl -fsSL https://<panel-domain>/node/install.sh | sudo bash -s -- --join <one-time token>
```

The agent ([agent/README.md](agent/README.md)) is a small Go service that connects *out* to the panel; it opens no
ports. Servers can be switched between SSH and the agent at any time without restarting projects. Afterwards:

- **New project → Server** picks where a project runs. Git still runs on the panel (deploy keys and tokens never reach
  servers); the commit's files are copied to the server, and files git doesn't track (`./data`, uploads) are kept.
- The **server button in the header** (or a card on Home) sets which server the Containers, Images, Volumes, Networks, Disk, Metrics, Cleanup and
  Terminal pages show. Old URLs such as `/containers` open the local server's pages.
- Each server has Overview, Docker pages, Metrics, Cleanup, an SSH Terminal and Settings: rename, public IPs, rotate the
  panel's key, accept a new host key after a reinstall, remove the server.
- A changed host key stops all connections until you accept it (sudo mode). A server offline for 2 minutes raises an alert;
  its projects keep running and show "Server unreachable".

Backups stay the same: `panel.db` + `.env.panel` hold everything needed, including the servers' SSH keys (encrypted).
Details and design decisions: [docs/MULTI_SERVER.md](docs/MULTI_SERVER.md).

## Backups

**Settings → Backups**: connect S3-compatible storage and create the **backup key** (shown once: without it the panel
backups can't be restored). The panel backs up its own state (panel.db + .env.panel, age-encrypted) on a schedule.
Project data is backed up per project (**Project → Backups**: volumes, ./data, PostgreSQL dumps) **on its server** with
restic, straight to S3; it never passes through the panel. Restore the panel with `sudo ./install.sh --restore <file>`
(or `--restore-latest`).

## Terminal

Pick a server, then sidebar → **Terminal** opens shells in tabs or separate windows: inside any running container, or a **root shell on the
server** (enable it in Settings → Security; each session asks for your password and 2FA code, valid for 15 minutes).
Turn on two-factor auth before enabling the server shell.

## MCP (AI assistants)

The panel is an MCP server at `https://<panel-domain>/mcp`. Create a token in **Settings → API & MCP**
(scope `read`, `deploy` or `admin`), then e.g. in Claude Code:

```bash
claude mcp add --transport http vpsmaster https://<panel-domain>/mcp --header "Authorization: Bearer pnl_…"
```

| Scope | Tools |
|---|---|
| read | `list_servers`, `get_server`, `list_projects`, `get_project`, `list_deployments`, `get_deployment_log`, `list_containers`, `get_container_logs`, `get_server_status`, `list_env_vars`, `cleanup_dry_run`, `list_domains`, `list_compose_services`, `check_domain_dns`, `get_backup_status`, `list_backup_runs`, `get_backup_run`, `get_project_backup`, `list_backup_snapshots` |
| deploy | read + `deploy_project`, `rollback_project`, `cancel_deployment`, `project_action`, `container_action`, `run_backup` |
| admin | deploy + `set_env_vars`, `run_cleanup`, `add_domain`, `update_domain`, `remove_domain`, `sync_proxy`, `server_action` (`check` / `sync_proxy` / `rekey` / `restart_docker` / `update_agent`), `create_server_join_token`, `set_project_backup` |

Tools about containers and the host (`list_containers`, `get_container_logs`, `container_action`, `get_server_status`,
`cleanup_dry_run`, `run_cleanup`) take an optional `server` (name or id); with more than one server it is required, and
the error lists the choices. Servers are added only in the UI: passwords never go through MCP.
Backup storage, the backup key and restores stay in the UI: a restore overwrites data.

Secret values are never returned. All writes are audited with the token's name. Example prompt:
*"Add s3.example.com for red-cube → minio:9000 with the S3 preset and tell me which DNS record to create."*

## Domains

Project → **Domains** (or the MCP tools): pick a service and port, enter a hostname. The domain waits in
`pending_dns` until its A record (and AAAA, if any) points to this server — checked every minute via public
resolvers — then gets a route and a Let's Encrypt certificate automatically. Options: body size limit,
proxy timeouts (S3 preset for large uploads), `www` redirect, basic auth. Domains are probed every 5 minutes;
downtime, expiring certificates and DNS drift raise alerts.

## Develop

Agent (Go 1.23+): `pnpm agent:check` (vet, golangci-lint, race tests), `pnpm agent:build` (binaries the panel serves).
Protocol types: edit `proto/agent-protocol.schema.json`, run `pnpm proto:gen`.


```bash
pnpm install
cp apps/api/.env.example apps/api/.env.dev   # fill in keys
pnpm db:generate                              # after editing apps/api/src/db/schema.ts
pnpm dev:api & pnpm dev:web                   # http://localhost:5173
pnpm check                                    # eslint + tsc
pnpm test                                     # vitest (API)
```

Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · Changes: [CHANGELOG.md](CHANGELOG.md)
