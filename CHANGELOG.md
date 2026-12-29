# Changelog

## Unreleased — Active server and a lighter look

- **One active server, always visible in the header.** The button next to the logo opens a panel of server cards; everything below then belongs to the picked server. Switching keeps the section you are in. Opening a project makes its server active.
- **Home shows everything**: all servers and all projects, each project labelled with its server. The panel's own metrics moved to its server page; warnings about open ports are now listed for every online server.
- **The detailed menu appears only with an active server** (overview, its projects, Docker, metrics, cleanup, terminal, server settings) and replaces the tabs on server pages. Elsewhere the menu holds panel-wide pages.
- The active server comes from the URL and is no longer remembered in the browser. `/terminal` now opens the local server's terminal; each server has its own at `/servers/:id/terminal`, with container shells.
- **New** on a server page preselects that server for the project.
- Thinner translucent lines, lighter icons, and a soft shadow with a faint tint on card hover instead of the hard offset one.

## Unreleased — Several env files per project

- **The Environment tab shows every env file the compose file names** (`env_file:`), not only the main `.env`: which are on the server, which are missing, and which services use them. Paths built from variables (`./app/.env.${STAGE}`) are resolved.
- **Import a file** to manage it: its values are copied from the server into the panel, encrypted, with their own table and version history. New variables are marked secret. A file that isn't on the server can be created instead. Docker Compose itself reads the values, so the panel stores what containers receive; values Compose expands (`$NAME`) are listed for confirmation first. Lines that can't be kept are refused, never dropped. Comments and line order are not kept.
- **Deploys write managed files, rollbacks and server rebuilds restore them.** Files that were not imported are never touched.
- **An edit made on the server is never overwritten silently.** If a managed file differs from what the panel last read or wrote, the deploy stops at the `env` step before any env file is written. In the Environment tab, choose to import the server's version or keep the panel's.
- Secrets of managed files are masked in deploy and container logs. MCP: `list_env_vars` lists managed files (secrets masked) and `set_env_vars` takes `file`.
- Listing files needs a Docker Compose with `config --no-env-resolution`; the panel says so when the one on the server is too old. The database migration (0009) only adds a table and columns.

## Unreleased — Values with quotes, `$` and backslashes in .env

- **Fix: some values reached containers changed.** A value holding both `'` and `$` (or a line break and `$`) was written in double quotes with the `$` unescaped, so Docker Compose replaced `$word` with nothing. A value ending in `\` made the whole `.env` unreadable and the deploy failed. Both are now written so Compose reads back exactly what was saved; it applies on the next deploy.

## Unreleased — Passkeys: sign in and confirm with a fingerprint

- **Passkeys** (Settings → Security): Touch ID, Face ID, Windows Hello, a phone or a security key. Adding or removing one needs "Confirm it's you" first; each can be renamed and shows when it was last used.
- **Sign in with a passkey**: one button on the sign-in page, no email or password. Passkeys are discoverable and the device must verify the user (fingerprint, face or PIN, `userVerification: required`), so a passkey counts as both factors: no 2FA code is asked.
- **"Confirm it's you" with a passkey**: every admin action that asks for the password (removing a server, restores, the root shell, adding a passkey…) can be unlocked with the fingerprint instead; the password stays available as a fallback.
- Passkeys are bound to the panel's domain (`PANEL_DOMAIN`, HTTPS); localhost works for development. Challenges are single use, expire after 5 min and are tied to their purpose (a sign-in challenge can't unlock sudo mode, and sudo accepts only the signed-in user's passkeys). Sign-ins, sudo, additions and removals are audited with the passkey's name.

## Unreleased — Update the panel from the browser

- **Settings → Updates → "Update from GitHub"** pulls the panel's branch, rebuilds and restarts it, exactly like `sudo ./install.sh --update`, and shows the version, branch and commit. Needs "Confirm it's you" (password or passkey).
- The panel can't rebuild itself from inside its own container, so it starts a one-shot sibling container (`panel-self-update`, `alpine`, privileged, host PID namespace) that runs install.sh on the host with `nsenter`; it survives the panel's restart. The panel already holds the Docker socket, so this grants nothing new. Output goes to `<data>/self-update.log` with the exit code next to it; the page follows the update across the restart, shows the log and reloads when it's done.
- Not available (and says why) when the panel wasn't started by install.sh's docker compose or its folder isn't a git checkout.

## Unreleased — Busy services no longer fail a deploy

- **A container that turns unhealthy for a moment no longer fails the deploy.** The health step failed as soon as Docker reported any service "unhealthy", even one the deploy did not touch that was only busy (for example a browser-based scraper rendering a heavy page on one CPU, whose health probe times out until the job ends). An unhealthy container now counts as pending and fails the deploy only if it has not recovered after 120 s (`UNHEALTHY_GRACE_MS`), within the project's health timeout. The deploy log shows how long it will still wait.

## Unreleased — One machine, one server record

A VPS added twice (once over SSH, once with the agent) shares one node stack: one Caddy, one `/var/lib/panel-node`. Each record pushed its own Caddy config over the other's, so deleting a project or a server on one record dropped every domain of the other, and "Stop and delete" on one removed the Caddy and the project checkouts (with their untracked `.env` files) the other was running on.

- **An SSH server can't be added twice.** Onboarding stops at "Connect" when another record has the same SSH host key, and at the IP step when a public address on the machine's own interface belongs to another record; the message names that server and points to "Switch to the agent…" on it. A shared address alone is not refused (several machines behind one NAT share it; agents are made for that), so agent enrollment is not blocked by its IP.
- **"Stop and delete" is refused when another record has the same address or host key** (`409 shared_node_stack`): the remove dialog names it and disables the option, leaving "Only detach". `ServerDto.sameMachineAs` lists those records.
- **Caddy is not overwritten when it serves another record's domains.** Before a push the panel reads the running config; if it routes hostnames of projects on another record of the same machine, the sync is skipped with an error naming them instead of dropping their routes. A route left behind by a project now on a different machine is still cleaned up as before.

## Unreleased — Environment editor: edit and copy hidden values

- **Clicking a hidden value no longer empties it.** The editor loads the current value first and opens the field with it, so it can be checked and corrected in place; leaving it unchanged changes nothing.
- **Copy button on every variable**, secret or not: copies the real value (loaded on demand when hidden).
- **Spaces, line breaks and quotes at the edges are visible**: shown as `·`, `→`, `↵` on an amber background, with a warning under the value; hovering a value shows its length. A pasted key with a stray space or quotes is spotted at once.

## Unreleased — Logs of replaced containers

- **Logs survive a deploy.** Compose removes the containers it recreates, and Docker deletes their logs with them, so errors from before a deploy were gone (the Logs tab and `get_container_logs` only reach the current container). Right before `up` the deploy now reads the last 1000 lines (at most 1 MB) of every container of the project, and after `up` keeps those whose container was replaced or removed: `<data>/projects/<slug>/previous-logs/`, mode 0600, the newest 3 per service, deleted with the project. Secrets are masked when saved, with the old container's values. Reading them is best effort: a container that can't be read within 10 s is skipped and never fails the deploy.
- **Logs tab → Previous containers**: pick a saved log (service, when it was replaced, how it ended), read it with errors highlighted, or download it. Follows the selected service.
- **MCP `get_previous_container_logs`** (read): without `service`, the saved snapshots; with `service` (or `id`), the newest log of that service. API: `GET /projects/:id/previous-logs` and `/projects/:id/previous-logs/:file`.

## Unreleased — Saved setup logs, safer updates

- **Setup log on the server's Settings tab.** Every setup run (first setup, retries, rebuilds, transport switches) is saved to `<data>/servers/<id>/setup.log` with its output and outcome, so it can be read after setup finishes and after a panel restart. Runs are listed newest first; passwords are masked as in the live log. The file is capped at 2 MB and deleted with the server.
- **`install.sh --update` no longer rebuilds old code silently.** When the checkout belongs to another user, git as root refused it ("dubious ownership") and the update skipped `git pull` without a word. git now runs as the checkout's owner (`runuser`), a failing pull stops the update with the reason, and the output shows the commit before and after.

## Unreleased — SSH servers: lost exit codes

- **Fix: adding a server over SSH could fail at "Connect" with "cannot run commands (exit -1)".** A fast command's exit status (and the channel close) could reach the panel in the same network read as the confirmation that the command started, before the panel listened for it; the status was dropped and the command read as failed. The status is now recorded from the moment the channel opens. This affected any quick command on SSH servers, most visibly the login check (`true`).
- A failed login check now closes its SSH connection instead of leaving an idle session open on the server.
- Command failures say why: exit code, the signal that killed the command, or that the server closed the channel without an exit status (with the usual causes), plus the last lines of output.

## Unreleased — Backup tools in MCP, VPS master name

- **MCP backup tools.** read: `get_backup_status` (storage without keys, backup key, panel schedule, each project's policy and last run), `list_backup_runs`, `get_backup_run` (masked log tail), `get_project_backup` (policy + available targets), `list_backup_snapshots`. deploy: `run_backup` (project or panel, in the background; refuses without storage or the backup key). admin: `set_project_backup` (only the given fields change). Storage, the backup key and restores stay in the UI.
- **The panel is called VPS master** in the header, the sidebar, the page title, the MCP server info and new 2FA enrollments (existing authenticator entries keep their old label).

## Unreleased — One proxy network per project

- **Projects no longer share a network.** Services with a domain used to join the shared `panel_proxy` network, where Docker DNS answers a service name with every project's container of that name: with two projects that both have a `be` (e.g. production and staging of one app), a container could reach the other project's `be` instead of its own. Each project now gets its own network `panel_proxy_<slug>` with only its proxied services and Caddy on it. `panel_proxy` stays for the panel and Caddy.
- Caddy is connected to a project's network when the project is deployed or gets a domain, and again on every proxy sync (startup, every 5 minutes), so a recreated Caddy container finds its way back. Deleting a project removes its network. `panel_proxy_*` networks are protected on the Docker page like `panel_proxy`.
- Existing projects move to their own network on their next deploy (their proxied containers are recreated once); until then they keep working through `panel_proxy`.

## Unreleased — Deploy only what changed

- **Unchanged services are no longer restarted.** After the build, each service's new image is compared with the image its running container uses — by content (layers + config), not image ID, which changes on every build with the containerd store and provenance attestations; when they match the service keeps its current snapshot tag, so `compose up` leaves the container running. Only services with a new image (or changed env / compose config) are recreated. The deploy log lists "Changed images".
- **No base-image pull on regular deploys.** `compose build` runs without `--pull`, so a moved upstream tag (`node:24-alpine`, `golang:…`) no longer cold-rebuilds every service; unchanged services come straight from the layer cache. **Redeploy** still builds with `--pull` to pick up base-image updates.
- Snapshot cleanup keeps every tag a kept deployment still points to (a deployment can now reference an older commit's tag), so rollback keeps working.

## Unreleased — Backups

**Principle: the panel only orchestrates.** Project data (volumes, databases, ./data) never passes through the panel and is never stored on it: backups and restores run on the project's server, where restic writes straight to S3. The panel backs up only its own state, encrypted with the backup key.

- **Settings → Backups**: S3-compatible storage (AWS S3, R2, B2, Wasabi, MinIO…; endpoint, region, path-style), with a test that writes, reads back and deletes an object.
- **Backup key** (age): shown **once**, the panel keeps only the public key. Without the key the panel backups **cannot be restored** — the page says so and asks you to confirm you saved it.
- **Panel backups**: panel.db (snapshot via `VACUUM INTO`) + .env.panel → tar.gz → age → streamed to S3 (multipart, one part in memory), on a schedule, keeping the newest N; download the encrypted archive from the page.
- **Restore the panel**: `install.sh --restore <file>` or `install.sh --restore-latest` (S3 from env): stops the panel, asks for the backup key, restores (old files kept as *.pre-restore-*), starts it again.
- **Project → Backups**: choose volumes, project files (./data, uploads…) and PostgreSQL services; schedule; keep daily/weekly/monthly. Each run starts a throwaway `restic` container **on the project's server**: incremental, encrypted, then `forget --prune` by the policy and `restic check`. Postgres is dumped with `pg_dumpall` next to the database (never copied as live files).
- **Restore a snapshot** on the server: volumes (containers stopped, volume replaced), project files, or a Postgres dump through `psql`; sudo mode and the project name to confirm. Runs and logs (secrets masked) on both pages.
- Built-in S3 client: SigV4 verified against AWS's official test vectors, streaming multipart uploads, retries with backoff. Tests: an in-process S3 that checks signatures, restic orchestration on a recording node (no secrets in command lines, nothing read on the panel), panel backup/restore round trips including `restore.js`; `pnpm test:integration` runs against real MinIO and Docker.
- **The backup key alone recovers everything**: project backups need the key, and the restic password is also stored in S3 encrypted for it (`<prefix>/restic/password.age`; `age -d -i key.txt password.age`).
- Restores check on the panel that the snapshot belongs to the project and holds the requested target, and that the target belongs to the project; runs interrupted by a restart are marked failed; leftover dump volumes are cleaned up.
- Migration `0007` (`backup_policies`, `backup_runs`).

## Unreleased — Rebuild a server from scratch

A server was reinstalled (or its disk died)? **Server → Settings → Rebuild server** brings it back:

- Accept its new SSH host key first (the panel refuses to connect until you do), then rebuild **with the password** (setup runs again over SSH and reinstalls the panel's existing key) or **with the agent command** (one-time command; the rebuild continues when the agent connects).
- Docker and the node stack are installed again; then **every project of the server is redeployed** at the commit of its last live deploy **with that deploy's exact env** (new deploy mode "restore", shown as "Server rebuild": built again, since the old images are gone). Projects that never went live are listed as skipped.
- Their domains go back to "waiting for DNS", are re-checked every minute and get new certificates by themselves.
- Volumes and untracked files (`./data`) come back empty: the rebuild says so before it starts. Restoring them from backups comes with the Backups feature.
- New setup step "Projects"; audit `server.reprovision`; migration `0006` (`servers.reprovision_at`).

## 0.12.0 — Agent

Servers can now be connected through **panel-agent**, a small Go service on the server that connects *out* to the
panel: servers behind NAT or with SSH closed, live metrics pushed every 5 s, automatic reconnects.

- **Add server → Agent command**: a one-time command (valid 1 h) to run as root on the server. It installs Docker, the node stack and the agent (binary checked against SHA256SUMS), enrolls it and starts it as a systemd service. The page waits and opens the server once it's connected. MCP: `create_server_join_token`.
- **"IP and password" can end with the agent** (setup step "Agent"); the panel's SSH key stays as a fallback.
- **Switch SSH ↔ agent** in a server's settings, without restarting projects (same containers, files and Caddy).
- **Security**: the panel keeps only the agent's public key; every connection signs a fresh nonce (ed25519); join tokens are one-time and stored hashed. The agent runs only allowlisted commands (`docker`, `tar`, `cat`, `df`, `ss`, `ip`, `ufw`, fixed scripts, `systemctl … docker`), touches files only in `/var/lib/panel-node` and `/etc/panel-node` (symlink-safe, safe tar extraction), and listens on no port.
- **Docker down ≠ server down**: with the agent, a server stays online when Docker stops; the server page says so and offers **Restart Docker** (also for SSH servers; MCP `server_action restart_docker`).
- **Agent updates**: the server card shows the agent version and "update available"; **Update agent** downloads the new binary, verifies its checksum and swaps it atomically; systemd rolls back to the previous binary if the new one keeps failing. MCP `server_action update_agent`.
- **One protocol definition** (`proto/agent-protocol.schema.json`) generates the TypeScript and Go types (`pnpm proto:gen`; `pnpm check` fails when they're stale); binary frames are checked against shared fixtures by both languages.
- Tests: the real Go agent against the panel (enroll, forged signature refused, RPC, flow control with 3 MB through a 1 MB window, cancellation, file roots on both sides, deploy sync through the agent, Docker socket, PTY, Docker down, idle RSS < 25 MB, reconnect); Go `go test -race` for framing, flow control, allowlist, process-group kill, file roots, tar safety, self-update checksums.
- The Docker image builds the agent in a Go stage and serves it at `/node/agent/<version>/…` and `/node/install.sh`.

## 0.11.0 — Multiple servers (SSH)

Deploy to more servers than the one the panel runs on: add a server by IP and root password, and the panel sets it up and
connects over SSH. Phases 1–4 below make up this release; the agent transport (servers behind NAT) follows in 0.12.

### Multi-server, phase 4: MCP, server switcher, docs

- **MCP**: new `list_servers`, `get_server` (read) and `server_action` (`check` / `sync_proxy` / `rekey`, admin). `list_containers`, `get_container_logs`, `container_action`, `get_server_status`, `cleanup_dry_run` and `run_cleanup` take an optional `server`; with several servers it's required and the error lists them. `list_projects` / `get_project` show the server; `check_domain_dns` tells which panel server the records point to. No MCP tool accepts a server password.
- **Server switcher** in the sidebar: Containers, Images, Volumes, Networks, Disk, Metrics, Cleanup and Terminal act on the picked server (URL `/servers/:id/…`, remembered in the browser). Servers got Metrics and Cleanup tabs.
- Projects show their server (badge) and a banner when it's unreachable; Overview lists servers; the top bar shows offline servers and changed host keys; the command palette has "Go to server", "Shell on server" and "Add server".
- README "Servers" section, `docs/MULTI_SERVER.md` (transports, what is stored where, backups, moving the panel).
- **Deprecated**: `/api/containers`, `/api/images`, `/api/volumes`, `/api/networks`, `/api/system/*`, `/api/security/exposure` (use `/api/servers/:serverId/…`); removed after 0.12. Old UI URLs (`/containers`, `/metrics`, `/cleanup` …) redirect to the local server's pages.

### Multi-server, phase 3: deploying to added servers

- **New project → Server**: projects can be created on any set-up server (the picker appears once there is more than one).
- **Deploys to remote servers**: git still runs on the panel (keys and tokens never reach a server, in a bare cache at `/var/lib/panel/git/<slug>`); a new **"Copy to server"** step streams the commit (`git archive`) into `/var/lib/panel-node/projects/<slug>/repo`. Files the previous deploy put there and that git no longer has are removed; **everything git doesn't track (./data, uploads…) is left alone**, across deploys and rollbacks. Then build, tag, up and the health check run on that server. Repositories with git submodules or Git LFS are refused with an explanation (not supported on remote servers yet).
- Cancelling a deploy stops `docker compose build` on the server (the whole process group). A dropped connection fails the deploy at the current step with "Lost the connection to the server"; what already runs keeps running.
- At most 2 image builds run at once per server (setting `max_parallel_builds_per_server`); further deploys wait for a slot.
- Domains on remote servers: Caddy config per server, DNS must point to that server's public IP ("points to server X" when it points to another server of the panel), certificate and availability checks go to that server.
- **Alert "Server … is offline"** after 2 minutes; projects on an unreachable server show "Server unreachable" instead of breaking the list.
- Metrics, disk/RAM alerts and cleanup were already per server since phase 1/2.
- Projects on a server that is gone for good can still be deleted from the panel (cleanup on the server is best effort and reported), so the server can then be removed. Disk/RAM alerts name the server they are about.

### Multi-server, phase 2: SSH servers

- **Add a server with its IP and root password** (Servers → Add server). The wizard shows the server's SSH host key fingerprint and waits for you to confirm it before any credentials are sent. The panel then installs its own SSH key, Docker + compose (`scripts/node-bootstrap.sh`, now shared with `install.sh`), the node stack (Caddy, admin socket at `/run/panel-node/caddy/admin.sock`) and detects public IPs, with a live step log. Ubuntu 22.04/24.04 and Debian 12 are supported ("try anyway" for others); busy ports 80/443 stop setup unless you continue without domains. Users other than root need passwordless sudo.
- **The password is never stored**: it lives in memory until the panel's key works and is masked in every log line. Tests check the database file, the audit log and the onboarding log for it.
- **Host key pinning**: a changed host key blocks the connection (status "Host key changed"); accept the new key in the server's settings (sudo mode) after comparing fingerprints.
- **SSH transport**: persistent connection with keepalive and backoff reconnects; commands run with a clean environment and shell-quoted arguments; cancelling a command kills its whole process group on the server; Docker and the Caddy admin API are reached through local socket proxies, so container logs, exec, stats and events work exactly as locally.
- **Servers pages**: list with status, CPU/RAM/disk sparklines and project counts; per server: Overview (metrics, facts), Containers, Images, Volumes, Networks, Disk, Terminal (SSH shell), Settings (rename, public IPs, check now, rotate key, accept new host key, remove: detach or stop and delete). Failed setups can be retried from the failed step.
- Container logs/terminal/inspect, Docker pages and the project tabs now act on the server they belong to.
- Deploying projects to added servers comes in the next phase.

### Multi-server, phase 1: node abstraction (no behaviour change)

Groundwork for deploying to several servers (see `docs/MULTI_SERVER.md`). The machine the panel runs on becomes the server `local`; everything keeps working exactly as before.

- **Servers in the database** (migration `0005_servers`): `servers` and `server_join_tokens` tables; `projects.server_id` (every existing project → `local`); `server_id` on `host_metrics` / `container_metrics` (history copied to `local`), `alerts` (+ new kind `server_offline`), `cleanup_policies` (server-level policy slot), `cleanup_runs`.
- Migrations now run with foreign key enforcement off and a `foreign_key_check` afterwards, so table rebuilds can never cascade-delete deployments, domains or env vars.
- **`apps/api/src/nodes/`**: `NodeTransport` interface (exec with a clean env, fs limited to the node's project directories, sockets, PTY, raw host stats, allowlisted host files), `LocalTransport` (the previous behaviour) and the node registry (`nodes.get/docker/forProject/status`, 30 s health check). The ssh and agent transports come in later phases.
- The Docker singleton is gone: every module asks for the Docker client of a server; the container list cache, host sampler, container stats, metrics, disk/RAM alerts, Caddy sync (per-node config; the panel's domain only on the panel's node), certificate checks, DNS expectations, cleanup and the server shell are all per server.
- Docker API routes are also available as `/api/servers/:serverId/containers|images|volumes|networks|system/…`. The old `/api/containers` … paths stay as aliases for `local` (deprecated, removed after one minor version). Metrics, cleanup, container WebSockets and the server shell accept `?server=` (default `local`).
- Host metric parsers (`/proc/stat`, `meminfo`, `loadavg`, `net/dev`, statfs/df) moved to `packages/shared/src/host-stats.ts` as pure functions with tests.
- Deploy logs start with `Server: <name> (<transport>)`.
- Fix: ids (ULID) created within the same millisecond now sort in creation order (the audit log could show two same-millisecond entries in the wrong order).

### Readable logs

- **Project → Logs redesigned**: a dark log viewer that explains what's happening. Requests-per-minute histogram for the last 30 min (stacked 2xx/3xx/4xx/5xx, median response time, click a bar to show that minute), status filter with live counts, search with filters (`status:>=400`, `status:5xx`, `path:/videos`, `ip:91.123.*`, `method:POST`, `level:warn`, `service:`, `-term`), table with status/method/path/size/duration/client, and a details panel with a plain-language explanation, local + UTC time, browser, client IP ("· you"), "Only this path", "Copy as curl" and the raw line.
- Repeated identical requests collapse into one row ("×11 identical requests every ~2s — looks like page polling"); 5xx rows show the error the service logged; response size changes are noted.
- Stack traces (Python, JS/Node crash dumps, Java) and Postgres `DETAIL`/`STATEMENT` lines merge into their entry, with "N more lines".
- **All services** mode: one merged stream with per-service colors, JSON fields as pills, container start/exit events, deploy markers, and summary cards (errors, warnings, last deploy, containers running).
- Service chips show running/exited state and error/warning counts; exited init containers are tucked behind "+N exited (init)".
- Lines are parsed on the server (`/ws/projects/:slug/logs`): nginx/combined access logs, JSON, logfmt and plain lines with levels; secrets are masked before parsing; containers recreated by a deploy are picked up automatically. The list is virtualized.
## 0.10.0 — Domains via MCP, production-ready domains

- **MCP domain tools**: `list_domains`, `list_compose_services`, `check_domain_dns` (read); `add_domain`, `update_domain`, `remove_domain`, `sync_proxy` (admin). One shared domain service (`domains/service.ts`) behind both the HTTP API and MCP; audited as `domain.add` / `domain.update` / `domain.remove` / `proxy.sync` with the token name.
- **DNS before certificate**: domains start as `pending_dns` and are routed (and get an ACME certificate) only after DNS points to this server — no Let's Encrypt rate-limit burns on unready records. States: `pending_dns → active`, plus `error` and `disabled`. Background check every minute, "Check now" in the UI, `check_domain_dns` in MCP. Existing domains migrate as `active`.
- DNS is checked through public resolvers (1.1.1.1, 8.8.8.8), with AAAA support (server IPv6 detected from the host): clear messages for missing record, other IP (CDN proxy hint), only AAAA, stale AAAA (blocks Let's Encrypt).
- Certificate issuance errors are read from Caddy's logs and shown in plain language (rate limit, DNS, unreachable port, CAA, wrong server).
- **Route options** per domain: max request body, proxy read/write timeouts ("File storage / S3" preset: no body limit, 1 h timeouts), `www.` → apex 301 (with its own DNS check), basic auth (bcrypt). `Host` and `X-Forwarded-*` pass through unchanged (S3 presigned URLs) — fixed by tests.
- **Exposed ports**: the containers' Ports column marks ports published on 0.0.0.0/:: as public; Overview and project pages warn about public database/admin ports (Postgres, MySQL, Redis, MongoDB, MinIO, Caddy admin, Docker API, …) and ports that bypass a domain, with the fix; ufw status (and the reminder that Docker bypasses ufw). MCP: `publicPorts` in `list_containers`, `exposureWarnings` in `get_project`.
- **Domain monitoring** every 5 min: HTTPS through Caddy with real SNI, status code, response time, certificate expiry, DNS drift. Alerts: unreachable 3 checks in a row, certificate expiring in < 14 days, DNS no longer pointing here (top bar badge shows the message).
- Tests (Vitest): Caddy config snapshots and options (validated with `caddy validate`), DNS with a fake resolver, port exposure, MCP domain tools across token scopes and audit. `pnpm test`.
- CLI: `create-token` / `revoke-token`.
- Fixes: server-shell helper containers left running after a panel restart are removed at startup (and no longer show as "unhealthy"); public IPv4 falls back to the host's interfaces when the panel domain doesn't resolve; typing of lazily loaded pages.

## 0.9.1

- Fix: after a panel update, tabs that were already open crashed with "error loading dynamically imported module" when opening Metrics or Terminal. The app now reloads itself once to pick up the new version.
- Friendly error page instead of React Router's default developer message.
- Missing `/assets/*` files return 404 instead of the HTML page.

## 0.9.0 — Terminal

- **Server shell**: a root terminal on the host from the browser (like SSH). Runs as a short-lived privileged helper container that `nsenter`s into the host namespaces and is removed when the session ends.
  Off by default (Settings → Security → Shell access); enabling it and opening each session require **sudo mode** — re-entering the password (+ 2FA code) — valid for 15 minutes. Max 5 sessions, closed after 1 h without input, opened/closed recorded in the audit log.
- **Terminal page** (sidebar → Server → Terminal): tabbed sessions — server shell or any running container — that stay connected while switching tabs; status per tab.
- **Pop-out windows**: open any session in its own browser window (`/terminal/window`), from a tab, a container's ⋯ menu ("Terminal in new window") or the command palette ("Open server shell", "Shell in <container>").
- Security page warns when the server shell is on but two-factor auth is off.

## 0.8.0 — MCP support

- **MCP server** at `/mcp` (Streamable HTTP, stateless JSON responses; protocol versions 2025-06-18, 2025-03-26, 2024-11-05) so AI assistants can operate the panel.
- **API tokens** (Settings → API & MCP): scopes `read` / `deploy` / `admin`, optional expiry, shown once, stored hashed, revocable; last-used time.
- Tools — read: `list_projects`, `get_project`, `list_deployments`, `get_deployment_log`, `list_containers`, `get_container_logs`, `get_server_status`, `list_env_vars`, `cleanup_dry_run`; deploy: `deploy_project`, `rollback_project`, `cancel_deployment`, `project_action`, `container_action`; admin: `set_env_vars`, `run_cleanup`. Tool annotations mark read-only/destructive tools.
- Secret values are never returned over MCP; logs are masked. Every write is audited with the token name. Origin check against DNS rebinding; rate limited.
- Settings page shows the endpoint and copy-paste setup for Claude Code and JSON-config clients.

## 0.7.0 — Phase 7: polish and security

- **Two-factor authentication** (TOTP, RFC 6238): setup with QR code and manual key, 10 single-use recovery codes (stored hashed), replay protection, sign-in asks for the code only after the password is correct. Turning it off needs password + code.
- **Password change** (signs out other sessions), **sessions list** with "Sign out other sessions".
- **Audit log** page with filters (deploys, env, secret reveals, containers, cleanup, domains, sign-in…) and paging. Secret values never appear in it.
- **Recovery CLI** inside the container and `install.sh --reset-2fa` / `--reset-password`.
- Command palette: Deploy / Redeploy / Restart per project, jump to any container, New project.
- Chart pages and the terminal load on demand (smaller first load; a chart-library failure can't blank the app). Single-line time axes.
- Old panel images are removable and `install.sh --update` deletes superseded `panel:*` images; only images used by the panel's running containers are protected.
- Fixes: explicit input widths, filter layout on list pages, audit filter for actions with digits.

## 0.6.0 — Phase 6: cleanup and domains

- **Cleanup** page: cron schedule with presets and a human preview ("Every day at 04:00", time zone from Settings), rules for dangling images, N rollback snapshots per project (project override in project Settings), stopped containers older than X days (outside panel and running compose projects), build cache by age and by size cap, unused images older than X days.
- **Dry run** shows exactly what would be removed and how much space it frees (also for unsaved policy changes); **Run now** re-plans with the saved policy. History lists every run with removed items, bytes and errors.
- Snapshot retention also runs right after each successful deploy. Never touched: volumes, the panel and Caddy, images used by any container.
- **Domains** (project tab + Settings → Domains): pick service and port (hints from compose `ports`/`expose`), enter a hostname; the panel attaches the service to `panel_proxy` (also via the deploy override, so redeploys keep it) and pushes the full Caddy config through the admin API. Shows certificate status (served cert checked via SNI) and whether DNS points at this server.
- Caddy admin API moved to a unix socket shared only with the panel (project containers on `panel_proxy` can't reach it); Caddy runs with `--resume`. `install.sh --update` resets a stale pre-socket autosave.

## 0.5.0 — Phase 5: metrics

- Metrics store in SQLite: host samples every 5 s and container samples every 10 s; rollups to 1-minute (kept 24 h) and 15-minute (kept 30 days) averages; raw data kept 1 h; old rows pruned every minute.
- **Server** page (sidebar → Metrics): live KPI tiles, charts for CPU, memory, disk and network with 1h / 24h / 7d / 30d ranges, live updates over WebSocket in the 1h view, chart ⇄ table toggle, crosshair with live value readout. Top 5 containers by CPU and by RAM.
- Project **Metrics** tab: CPU and memory by service (validated categorical palette, fixed order, >7 services fold into "other"), project network, per-service avg/max table.
- Alerts: disk > 85 % or RAM > 90 % for more than 5 minutes opens an alert (badge in the top bar) and resolves itself when it clears.
- Lighter container stats collector (full inspect once a minute).

## 0.4.0 — Phase 4: Docker management

- Project **Containers** tab and global **Containers** page (grouped by project, Unmanaged, System; filters by status, project, search): status + uptime, image, ports, live CPU/RAM (10 s `docker stats` collector), restart count; Start / Stop / Restart / Kill / Remove per row and in bulk; cards on narrow screens.
- **Logs** drawer and project Logs tab: live stream over WebSocket, tail 100/500/2000, follow, search with highlight, download; known secrets masked.
- **Inspect** drawer: JSON with search; env values of secrets (panel-known or secret-looking names) are masked server-side.
- **Terminal** (xterm.js, `docker exec` bash/sh): off by default, toggle in Settings → Security; same-origin check; each session audited.
- **Images** (total + reclaimable from `docker system df`, used-by, dangling / unused / rollback-snapshot / system badges, remove, pull), **Volumes** (size, attached containers, delete only unused, typed confirmation), **Networks** (view, remove unused custom ones), **Disk usage** (images, containers, volumes, build cache with per-category cleanup).
- The panel's own containers and Caddy's certificate volume are protected from stop/remove/prune.
- Settings → Security: web terminal switch and time zone.
- Project cards show summed container CPU with a sparkline.

## 0.3.0 — Phase 3: environment

- Environment tab: table editor with click-to-edit cells (Enter keeps, Esc cancels), Add variable, per-row secret toggle, delete/undo, and multi-line .env paste into any name field.
- Table / Raw toggle; Raw is a highlighted .env editor with validation (bad lines, duplicate keys). Hidden secrets appear as •••••• and keep their stored value if left untouched.
- Changes accumulate as a draft with a sticky bar (N changes — Discard / Save / Save & Redeploy) and a review diff (added / changed / removed; secret values masked).
- Secrets are never sent to the browser: saves reference unseen values with `keep`; `/api/env/reveal` is the only way to read one and is audited.
- Version history per project and group with masked diffs and Restore (optionally Restore & Redeploy).
- Environment Groups: create, rename, delete (blocked while attached), same editor and history; attach to projects (multi-select) — group vars show read-only in the project table with a badge, overridden ones struck through.
- Fixes: empty JSON bodies accepted as `{}`; drizzle migration 0001 uses ADD COLUMN.

## 0.2.0 — Phase 2: deploys

- Projects: 3-step wizard (repo + access, compose path with "Test connection", optional .env paste → Create & Deploy).
- Access: per-repo ed25519 deploy keys (generated with ssh-keygen, private key encrypted), global GitHub token with repository picker, or public repos. Tokens are passed via env, never argv or .git/config.
- Deploy pipeline with per-project queue: fetch/checkout (cached clone) → .env (groups + project, 600) → `compose build --pull` → snapshot tags `<slug>-<service>:<sha7>` → `up -d --remove-orphans` pinned to the snapshot → health check (healthy / stable running / one-off exit 0). Step timings, failing container log tail, clear failed step.
- Live deploy logs over WebSocket (backlog + stream), known secrets masked, ANSI stripped, download.
- History with Rollback to any successful deploy (snapshot images + the exact env that was live, no rebuild). Redeploy without pull, cancel queued/running deploys, interrupted deploys marked failed on restart.
- GitHub push webhook with `X-Hub-Signature-256` verification; branch filter; auto-deploy toggle; secret reveal (audited) and rotation.
- Project actions: restart / start / stop all; delete with name confirmation and optional volume/image removal.
- Overview and project pages use real data. Host KPIs (CPU, RAM, disk, network) are now live from the host's /proc.
- Compose and git run with a clean environment so panel secrets can never leak into interpolation.

## 0.1.0 — Phase 1: scaffold

- pnpm monorepo: `apps/web` (React 19, Vite, Tailwind 4), `apps/api` (Fastify 5, Drizzle + SQLite), `packages/shared` (zod schemas and types).
- Design tokens as CSS variables (light theme; dark-ready) and base components: Button, IconButton, Badge, Card / CreateCard, Input / Field, Table, Tabs, Modal / ConfirmDialog, Toast, Sparkline, KpiTile, Skeleton, EmptyState, Sidebar, Topbar, CommandPalette (⌘K).
- Auth: first-run admin setup (registration closes after), argon2id passwords, httpOnly + SameSite=Strict session cookie, per-session CSRF token, login rate limit (5 / 15 min per IP), audit entries for setup/login/logout.
- Full DB schema and first migration (all tables for later phases).
- Overview page: real server identity (hostname, OS, cores, RAM, uptime); KPIs and projects are sample data until Phases 2 and 5.
- Docker image (multi-stage), `docker-compose.yml` (panel + Caddy with automatic HTTPS), `install.sh` (Docker install, secrets, domain/ACME, port & DNS preflight, `--update`).
