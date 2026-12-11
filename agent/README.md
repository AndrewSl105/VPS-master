# panel-agent

The agent connects a server to the panel **from the server's side** (one outgoing WebSocket), so the panel
can manage servers behind NAT or with SSH closed. It is a static Go binary running as a systemd service on
the host (not in a container) and listens on no port.

```
panel-agent enroll --panel https://panel.example.com --token pnj_…   # once (install.sh does it)
panel-agent run                                                       # the service
panel-agent version
panel-agent uninstall          # stops and removes the agent; projects and the node stack keep running
```

Normally you never run these by hand: **Servers → Add server → Agent command** gives a one-line installer
(`curl -fsSL <panel>/node/install.sh | sudo bash -s -- --join <token>`), and "IP + password → agent" or
"Switch to the agent" in a server's settings install it over SSH.

## Layout

| Package | What |
|---|---|
| `cmd/panel-agent` | `run`, `enroll`, `version`, `uninstall` |
| `internal/proto` | generated from `/proto/agent-protocol.schema.json` (`pnpm proto:gen`) |
| `internal/conn` | WebSocket, challenge-response auth, ping, backoff 1→2→5→10→30→60 s with jitter, pushes |
| `internal/mux` | binary channel frames `[u32 channel][u8 type][payload]`, credit-based flow control (1 MiB window) |
| `internal/rpc` | the panel's requests, bounded by the policies below |
| `internal/execx` | allowlisted commands, clean env, own process group, kill -pgid on cancel |
| `internal/fsx` | file access only inside `/var/lib/panel-node` and `/etc/panel-node`; symlink-safe; safe tar extraction |
| `internal/sockproxy` | Docker / Caddy admin unix sockets ↔ channels |
| `internal/ptyx` | root login shell with a PTY (no nsenter: the agent runs on the host) |
| `internal/stats`, `internal/dockerev` | raw host metrics (pushed every 5 s), Docker health and events |
| `internal/update` | self-update: download, SHA256 check against `SHA256SUMS`, atomic rename, `.prev` kept |
| `internal/identity`, `internal/config` | ed25519 key (`/etc/panel-node/agent.key`, 0600), `agent.json` |

## Security model

- The panel stores only the agent's **public key**; enrollment needs a one-time join token (1 h TTL, stored hashed).
- Every connection proves the key by signing a fresh nonce; unsigned sessions are closed after 10 s.
- Commands: `docker`, `df`, `ss`, `ip`, `ufw`; `cat` and `tar` only with paths inside the roots below; `sh` only
  with a script inside the node's `stack` dir; `systemctl` only `start|restart|is-active docker`. Everything else
  is refused, whatever the panel asks.
  (The panel can still do a lot through the Docker socket; the allowlist limits damage from a hijacked session.)
- Files: only inside the roots above; paths resolving outside through symlinks are refused; tar entries with
  `..`, absolute paths, hard links or devices are refused, and existing symlinks are replaced, never followed.

## Develop

```bash
pnpm agent:check        # go vet + golangci-lint + go test -race
pnpm agent:build        # agent/dist/<VERSION>/{linux-amd64,linux-arm64,SHA256SUMS} (what the panel serves)
```

`apps/api/test/agent.test.ts` runs the real agent against the panel's TypeScript side (enroll, auth, RPC,
channels, tar sync, PTY, reconnect, memory).
