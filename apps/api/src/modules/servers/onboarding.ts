import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { ONBOARDING_STEPS, type OnboardingEvent, type OnboardingState, type OnboardingStep } from "@panel/shared";
import { db } from "../../db/client";
import { servers } from "../../db/schema";
import { decrypt, encrypt } from "../../lib/crypto";
import type { RunResult } from "../../lib/exec";
import { dockerOf } from "../../lib/docker";
import { nodes } from "../../nodes/registry";
import { humanizeSshError, probeHostKey, SshTransport, type SshAuth } from "../../nodes/ssh";
import { containerStats } from "../docker/stats";
import { caddyPing, syncCaddy } from "../domains/caddy";
import { parsePublicIpv4, parsePublicIpv6 } from "../domains/dns";
import { generateDeployKey } from "../git/git";
import { hostSamplers } from "../host/sampler";
import { installAgentOverSsh } from "./agent-ops";
import { restoreProjects } from "./reprovision";
import { sameMachineAs, sameMachineMessage } from "./same-machine";
import { deleteSetupLog, SetupLogWriter } from "./setup-log";
import { NODE_CADDY_ADMIN_DIR, NODE_CADDYFILE, NODE_STACK_PROJECT, nodeBootstrapScript, nodeDirs, nodeStackCompose } from "./stack";

const CONFIRM_TIMEOUT_MS = 10 * 60_000;
const MAX_LINES = 5000;
const SUPPORTED_OS = [
  { id: "ubuntu", versions: ["22.04", "24.04"] },
  { id: "debian", versions: ["12"] },
];

export interface OnboardingOptions {
  allowUnsupportedOs: boolean;
  allowBusyPorts: boolean;
  /** Name was not given: take the server's hostname. */
  autoName: boolean;
  /** After setup: keep using SSH, or install the agent and switch to it. */
  transport?: "ssh" | "agent";
  /** Rebuild: after setup, redeploy every project of the server (step "projects"). */
  restoreProjects?: boolean;
  /** Tests: run only these steps. */
  onlySteps?: OnboardingStep[];
}


/**
 * A transport whose login can run commands (`true` as the login user). On failure the connection is
 * closed, so no idle session stays open on the server.
 */
export async function openCheckedTransport(opts: ConstructorParameters<typeof SshTransport>[0]): Promise<SshTransport> {
  const t = new SshTransport(opts);
  try {
    const r = await t.execUser("true", []);
    if (r.code !== 0) throw new StepFailure(`The server accepted the login but cannot run commands: ${commandFailure(r)}`);
    return t;
  } catch (err) {
    await t.close().catch(() => undefined);
    throw err;
  }
}

/** Why a remote command failed, in words: exit code, signal or a closed channel, plus its output. */
export function commandFailure(r: RunResult): string {
  const out = (r.stderr.trim() || r.stdout.trim()).split("\n").slice(-5).join(" ").slice(0, 500);
  let why: string;
  if (r.timedOut) why = "the command timed out";
  else if (r.signal) why = `the command was killed by signal ${r.signal}`;
  else if (r.noExitStatus)
    why =
      "the server closed the command channel without reporting an exit status. Usual causes: a ForceCommand or restricted shell for this user in sshd_config, " +
      "a login script that ends the session, or a security tool on the server that kills non-interactive commands";
  else if (/Lost connection/.test(r.stderr)) why = "the SSH connection dropped while the command ran";
  else why = `exit code ${r.code}`;
  return out ? `${why}. Output: ${out}` : `${why}.`;
}

class StepFailure extends Error {}

/**
 * Background job that turns a fresh server into a node. Credentials live only in this object and are
 * dropped as soon as the panel's own key works; they are masked in every log line.
 */
export class OnboardingJob {
  readonly state: OnboardingState;
  /** How the server is reached once set up. */
  get targetTransport(): "ssh" | "agent" {
    return this.opts.transport ?? "ssh";
  }
  private lines: Extract<OnboardingEvent, { type: "line" }>[] = [];
  private listeners = new Set<(e: OnboardingEvent) => void>();
  private creds: SshAuth | null;
  private confirmWaiter: ((accept: boolean, fingerprint: string) => void) | null = null;
  private t: SshTransport | null = null;
  private current: OnboardingStep | null = null;
  private publishPorts = true;
  private facts: { hostname?: string } = {};
  private file: SetupLogWriter | null = null;
  done: Promise<void> = Promise.resolve();

  constructor(
    readonly serverId: string,
    creds: SshAuth | null,
    private opts: OnboardingOptions,
    private log?: FastifyBaseLogger,
  ) {
    this.creds = creds && (creds.password || creds.privateKey) ? { ...creds } : null;
    this.state = {
      serverId,
      status: "running",
      steps: ONBOARDING_STEPS.map((step) => ({ step, status: "pending", durationMs: null, error: null })),
      hostKey: null,
      failedStep: null,
      error: null,
      needsCredentials: false,
    };
  }

  // ── events ──

  subscribe(fn: (e: OnboardingEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Current state + every log line so far (for a client that connects late). */
  backlog(): OnboardingEvent[] {
    return [...this.lines, { type: "state", state: this.snapshot() }];
  }

  snapshot(): OnboardingState {
    return JSON.parse(JSON.stringify(this.state)) as OnboardingState;
  }

  private emit(e: OnboardingEvent) {
    for (const fn of this.listeners) fn(e);
  }

  private pushState() {
    this.emit({ type: "state", state: this.snapshot() });
  }

  /** Never let a credential reach a log line, however short. */
  private mask(text: string): string {
    let out = text;
    for (const s of [this.creds?.password, this.creds?.passphrase]) {
      if (s && s.length >= 3) out = out.split(s).join("••••••");
    }
    return out;
  }

  private line(text: string, stream: "out" | "err" | "info" = "info") {
    const ev = { type: "line" as const, t: Date.now(), step: this.current, stream, text: this.mask(text) };
    this.lines.push(ev);
    if (this.lines.length > MAX_LINES) this.lines.shift();
    this.file?.line(ev);
    this.emit(ev);
  }

  private onLine = (l: string, stream: "out" | "err") => this.line(l, stream);

  // ── confirmation ──

  /** The user confirmed (or rejected) the host key shown in the wizard. */
  confirm(fingerprint: string, accept: boolean): boolean {
    if (this.state.status !== "awaiting_confirmation" || !this.confirmWaiter) return false;
    this.confirmWaiter(accept, fingerprint);
    return true;
  }

  // ── run ──

  start(fromStep: OnboardingStep = "connect") {
    this.file = new SetupLogWriter(this.serverId, { from: fromStep, onlySteps: this.opts.onlySteps });
    this.done = this.run(fromStep);
    return this;
  }

  private setRow(patch: Partial<typeof servers.$inferInsert>) {
    db.update(servers).set({ ...patch, updatedAt: new Date() }).where(eq(servers.id, this.serverId)).run();
  }

  private row() {
    return nodes.server(this.serverId);
  }

  private async run(fromStep: OnboardingStep) {
    this.setRow({ status: "onboarding", statusMessage: "Setting up…" });
    const from = ONBOARDING_STEPS.indexOf(fromStep);
    try {
      for (const [i, step] of ONBOARDING_STEPS.entries()) {
        const entry = this.state.steps[i]!;
        // "connect" always runs (it opens the session the other steps use).
        const skip =
          (step !== "connect" && i < from) ||
          (this.opts.onlySteps && !this.opts.onlySteps.includes(step)) ||
          (step === "agent" && this.opts.transport !== "agent") ||
          (step === "projects" && !this.opts.restoreProjects);
        if (skip) {
          entry.status = "skipped";
          continue;
        }
        this.current = step;
        entry.status = "running";
        this.pushState();
        const t0 = Date.now();
        try {
          await this.steps[step]();
          entry.status = "ok";
        } catch (err) {
          entry.status = "failed";
          entry.error = this.mask((err as Error).message);
          throw Object.assign(err as Error, { step });
        } finally {
          entry.durationMs = Date.now() - t0;
        }
      }
      this.state.status = "done";
      this.current = null;
      this.line("Server is ready ✓");
    } catch (err) {
      const step = (err as { step?: OnboardingStep }).step ?? this.current;
      const message = this.mask((err as Error).message);
      this.state.status = "failed";
      this.state.failedStep = step ?? null;
      this.state.error = message;
      this.state.needsCredentials = !this.row().sshPrivateKeyEnc;
      this.line(`Failed${step ? ` at "${step}"` : ""}: ${message}`, "err");
      this.setRow({ status: "error", statusMessage: `Setup failed at "${step}": ${message}`.slice(0, 1000) });
      this.log?.warn({ serverId: this.serverId, step, err: message }, "server onboarding failed");
    } finally {
      this.file?.finish(this.snapshot());
      this.file = null;
      this.creds = null;
      await this.t?.close().catch(() => undefined);
      this.t = null;
      this.pushState();
    }
  }

  private transport(): SshTransport {
    if (!this.t) throw new StepFailure("Not connected");
    return this.t;
  }

  private async ok(cmd: string, args: string[], opts: Parameters<SshTransport["exec"]>[2] = {}) {
    const r = await this.transport().exec(cmd, args, opts);
    if (r.code !== 0) throw new StepFailure(`${cmd} ${args[0] ?? ""} failed: ${commandFailure(r)}`);
    return r;
  }

  private async newTransport(auth: SshAuth, useSudo: boolean): Promise<SshTransport> {
    const row = this.row();
    return openCheckedTransport({
      serverId: row.id,
      target: { host: row.host!, port: row.port ?? 22, username: row.username!, auth, hostKeyFingerprint: row.hostKeyFingerprint },
      useSudo,
      dataDir: row.dataDir,
    });
  }

  private readonly steps: Record<OnboardingStep, () => Promise<void>> = {
    connect: async () => {
      const row = this.row();
      const host = row.host!;
      const port = row.port ?? 22;
      this.line(`Connecting to ${row.username}@${host}:${port}`);
      const key = await probeHostKey(host, port).catch((err) => {
        throw new StepFailure(humanize(err, row));
      });
      if (row.hostKeyFingerprint && row.hostKeyFingerprint !== key.fingerprint) {
        throw new StepFailure(
          `The host key changed since it was confirmed (now ${key.fingerprint}, confirmed ${row.hostKeyFingerprint}). ` +
            "Reinstalled server? Accept the new key in the server's settings, or check for a man-in-the-middle.",
        );
      }
      // Same host key as another record: the same machine added twice (one Caddy, one /var/lib/panel-node).
      const twin = sameMachineAs({ id: row.id, hostKeyFingerprint: key.fingerprint });
      if (twin.length) throw new StepFailure(sameMachineMessage(twin));
      if (!row.hostKeyFingerprint) {
        this.state.hostKey = key;
        this.state.status = "awaiting_confirmation";
        this.line(`Host key ${key.type} ${key.fingerprint}: waiting for you to confirm it`);
        this.pushState();
        const accepted = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), CONFIRM_TIMEOUT_MS);
          this.confirmWaiter = (accept, fp) => {
            clearTimeout(timer);
            resolve(accept && fp === key.fingerprint);
          };
        });
        this.confirmWaiter = null;
        this.state.status = "running";
        if (!accepted) throw new StepFailure("The host key was not confirmed. Nothing was sent to the server.");
        this.setRow({ hostKeyFingerprint: key.fingerprint });
        this.line("Host key confirmed and pinned");
      }
      // Credentials go out only now, to the pinned host.
      const stored = row.sshPrivateKeyEnc ? { privateKey: decrypt(row.sshPrivateKeyEnc) } : null;
      const auth = this.creds ?? stored;
      if (!auth) throw new StepFailure("Enter the password or a private key to continue.");
      this.t = await this.newTransport(auth, row.useSudo).catch((err) => {
        throw new StepFailure(humanize(err, row));
      });
      this.line(`Logged in as ${row.username}${this.creds ? "" : " with the panel's key"}`);
    },

    inspect: async () => {
      const t = this.transport();
      const row = this.row();
      const uid = (await t.execUser("id", ["-u"])).stdout.trim();
      let useSudo = false;
      if (uid !== "0") {
        const sudo = await t.execUser("sudo", ["-n", "true"]);
        if (sudo.code !== 0) {
          throw new StepFailure(
            `"${row.username}" (uid ${uid}) has no root rights and no passwordless sudo. Log in as root, or allow it with: ` +
              `echo '${row.username} ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/panel`,
          );
        }
        useSudo = true;
        this.line(`Not root: commands will run through sudo`);
      }
      if (useSudo !== row.useSudo) {
        this.setRow({ useSudo });
        await t.close();
        this.t = await this.newTransport(this.creds ?? { privateKey: decrypt(row.sshPrivateKeyEnc!) }, useSudo);
      }
      const read = async (cmd: string, args: string[]) => (await this.transport().exec(cmd, args)).stdout.trim();
      const osRelease = (await this.transport().readHostFile("/etc/os-release")) ?? "";
      const field = (k: string) => new RegExp(`^${k}="?([^"\\n]*)"?`, "m").exec(osRelease)?.[1] ?? "";
      const [arch, memKb, cpus, hostname, disk] = await Promise.all([
        read("uname", ["-m"]),
        read("sh", ["-c", "awk '/^MemTotal/ {print $2}' /proc/meminfo"]),
        read("nproc", []),
        read("hostname", []),
        read("sh", ["-c", "df -B1 --output=avail / | tail -1"]),
      ]);
      const docker = await this.transport().exec("sh", ["-c", "docker version --format '{{.Server.Version}}' 2>/dev/null; docker compose version --short 2>/dev/null"]);
      const [dockerVersion, composeVersion] = docker.stdout.trim().split("\n");
      this.facts.hostname = hostname;
      const pretty = field("PRETTY_NAME") || "unknown OS";
      this.line(`${pretty}, ${arch}, ${cpus} CPU, ${Math.round(Number(memKb) / 1024)} MB RAM, ${Math.round(Number(disk) / 1e9)} GB free on /`);
      this.line(dockerVersion ? `Docker ${dockerVersion}${composeVersion ? `, compose ${composeVersion}` : " (no compose plugin)"}` : "Docker is not installed yet");
      this.setRow({ os: pretty, arch, cpuCount: Number(cpus) || null, memTotal: Number(memKb) * 1024 || null });

      const supported = SUPPORTED_OS.some((o) => o.id === field("ID") && o.versions.includes(field("VERSION_ID")));
      if (!supported) {
        if (!this.opts.allowUnsupportedOs) {
          throw new StepFailure(`${pretty} is not supported (Ubuntu 22.04/24.04 or Debian 12). Tick "Try anyway" to continue at your own risk.`);
        }
        this.line(`${pretty} is not a supported OS; continuing as requested`, "err");
      }
      if (!["x86_64", "aarch64"].includes(arch)) this.line(`Architecture ${arch} is untested`, "err");
      if (Number(memKb) < 900_000) this.line("Less than 1 GB of RAM: builds may run out of memory", "err");
    },

    ports: async () => {
      const t = this.transport();
      const ours = await t.exec("sh", ["-c", `docker ps --filter name=^panel-node-caddy$ --format '{{.Names}}' 2>/dev/null`]);
      if (ours.stdout.trim()) {
        this.line("Ports 80/443 are served by this node's Caddy already");
        return;
      }
      const filter = "( sport = :80 or sport = :443 )";
      const busy = (await t.exec("ss", ["-Hltn", filter])).stdout.trim();
      if (!busy) {
        this.line("Ports 80 and 443 are free");
        return;
      }
      const who = (await t.exec("ss", ["-Hltnp", filter])).stdout.trim();
      const owners = [...new Set([...who.matchAll(/users:\(\("([^"]+)"/g)].map((m) => m[1]))].join(", ") || "another program";
      const detail = `Ports 80/443 are taken by ${owners}. The node's Caddy needs them for domains and HTTPS.`;
      if (!this.opts.allowBusyPorts) throw new StepFailure(`${detail} Stop it (e.g. systemctl disable --now nginx), or continue without domains.`);
      this.publishPorts = false;
      this.line(`${detail} Continuing without domains as requested.`, "err");
    },

    key: async () => {
      const row = this.row();
      if (!this.creds) {
        this.line("The panel's key is already installed");
        return;
      }
      let pub = row.sshPublicKey;
      let priv = row.sshPrivateKeyEnc ? decrypt(row.sshPrivateKeyEnc) : null;
      if (!pub || !priv) {
        const panelDomain = process.env.PANEL_DOMAIN || "panel";
        const k = await generateDeployKey(`panel@${panelDomain}:${row.id}`);
        pub = k.publicKey;
        priv = k.privateKey;
      }
      await addAuthorizedKey(this.transport(), pub);
      this.line(`Added the panel's key to ~${row.username}/.ssh/authorized_keys`);
      const check = await this.newTransport({ privateKey: priv }, row.useSudo).catch((err) => {
        throw new StepFailure(`Logging in with the panel's key failed: ${humanize(err, row)}`);
      });
      this.setRow({ sshPrivateKeyEnc: encrypt(priv), sshPublicKey: pub });
      // From here on only the key is used; the password is forgotten.
      await this.t?.close();
      this.t = check;
      this.creds = null;
      this.line("Logged in with the panel's key; the password is no longer kept");
    },

    docker: async () => {
      const row = this.row();
      const t = this.transport();
      // Run from a file, not stdin: apt/dpkg children reading stdin would swallow the rest of the script.
      await t.fs.mkdirp(row.dataDir, 0o700);
      const file = `${row.dataDir}/node-bootstrap.sh`;
      await t.fs.writeFile(file, nodeBootstrapScript(), 0o700);
      const r = await t.exec("sh", [file, ...(row.username !== "root" ? ["--socat"] : [])], { onLine: this.onLine, timeoutMs: 30 * 60_000 });
      if (r.code !== 0) throw new StepFailure(`Installing Docker failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")}`);
    },

    dirs: async () => {
      const t = this.transport();
      const d = nodeDirs(this.row().dataDir);
      for (const dir of [d.root, d.projects, d.stack]) await t.fs.mkdirp(dir, 0o700);
      await this.ok("mkdir", ["-p", "-m", "700", NODE_CADDY_ADMIN_DIR]);
      this.line(`Created ${d.root}/{projects,stack} and ${NODE_CADDY_ADMIN_DIR}`);
    },

    stack: async () => {
      const t = this.transport();
      const d = nodeDirs(this.row().dataDir);
      await t.fs.writeFile(`${d.stack}/Caddyfile`, NODE_CADDYFILE, 0o644);
      await t.fs.writeFile(`${d.stack}/docker-compose.yml`, nodeStackCompose({ publishPorts: this.publishPorts }), 0o600);
      await this.ok("sh", ["-c", "docker network inspect panel_proxy >/dev/null 2>&1 || docker network create panel_proxy >/dev/null"]);
      this.line("docker compose up -d (Caddy)");
      await this.ok("docker", ["compose", "-p", NODE_STACK_PROJECT, "-f", "docker-compose.yml", "up", "-d", "--remove-orphans"], {
        cwd: d.stack,
        env: { COMPOSE_ANSI: "never", DOCKER_CLI_HINTS: "false" },
        onLine: this.onLine,
        timeoutMs: 10 * 60_000,
      });
    },

    agent: async () => {
      this.line("Installing the agent (it connects out to the panel; the SSH key stays as a fallback)");
      await installAgentOverSsh(this.transport(), this.serverId, this.onLine);
      this.line("The agent is connected");
    },

    ips: async () => {
      const t = this.transport();
      const row = this.row();
      const read = async (p: string) => (await t.readHostFile(p).catch(() => null)) ?? "";
      let ipv4 = parsePublicIpv4(await read("/proc/net/fib_trie"));
      const ipv6 = parsePublicIpv6(await read("/proc/net/if_inet6"));
      // A public address on the machine's own interface is its own (not a NAT's shared one).
      const ownIpv4 = ipv4;
      const entered = /^\d{1,3}(\.\d{1,3}){3}$/.test(row.host!) ? row.host! : null;
      if (entered && ipv4 !== entered) {
        // Typical behind 1:1 NAT (the interface only has a private address): what the user typed is public.
        this.line(ipv4 ? `The server's interface has ${ipv4}; using the address you entered, ${entered}` : `Using the address you entered, ${entered}`);
        ipv4 = entered;
      }
      const twin = sameMachineAs({ id: row.id, publicIpv4: ownIpv4, publicIpv6: ipv6 });
      if (twin.length) throw new StepFailure(sameMachineMessage(twin));
      this.setRow({ publicIpv4: ipv4, publicIpv6: ipv6 });
      this.line(`Public IPv4: ${ipv4 ?? "none"}, IPv6: ${ipv6 ?? "none"} (editable in the server's settings)`);
    },

    verify: async () => {
      // From now on the server is reached like any node: through the registry and its socket proxies.
      await this.t?.close();
      this.t = null;
      await nodes.reset(this.serverId);
      // The registry owns this transport: never put it in this.t (run() closes this.t on failure).
      const node = nodes.get(this.serverId) as SshTransport;
      const info = (await dockerOf(this.serverId).info()) as { ServerVersion?: string };
      this.line(`docker info through the panel's tunnel: Docker ${info.ServerVersion}`);
      const compose = await node.exec("docker", ["compose", "version", "--short"]);
      if (compose.code !== 0) throw new StepFailure(`docker compose is not available: ${compose.stderr.trim()}`);
      this.line(`docker compose ${compose.stdout.trim()}`);
      let caddyErr: string | null = "not checked";
      for (let i = 0; i < 10 && caddyErr; i++) {
        caddyErr = await caddyPing(this.serverId);
        if (caddyErr) await new Promise((r) => setTimeout(r, 1500));
      }
      if (caddyErr) throw new StepFailure(caddyErr);
      this.line("Caddy admin API answers");
      const hello = await node.exec("docker", ["run", "--rm", "hello-world"], { timeoutMs: 3 * 60_000 });
      if (hello.code === 0) this.line("Test container hello-world ran and was removed");
      else this.line(`Test container could not run (${(hello.stderr || hello.stdout).trim().split("\n").at(-1)}); Docker itself works, continuing`, "err");
      this.setRow({ dockerVersion: info.ServerVersion ?? "unknown" });
    },

    projects: async () => {
      const r = restoreProjects(this.serverId, (l) => this.line(l));
      this.line(`${r.queued.length} project(s) redeploying, ${r.skipped.length} skipped. Follow them on their Deploys tabs.`);
    },

    ready: async () => {
      const row = this.row();
      const name = this.opts.autoName && this.facts.hostname ? uniqueName(this.facts.hostname, row.id) : row.name;
      const transport = this.opts.transport === "agent" ? "agent" : row.transport;
      this.setRow({ status: "online", statusMessage: null, lastSeenAt: new Date(), name, transport });
      if (transport !== row.transport) await nodes.reset(this.serverId);
      nodes.setStatus(this.serverId, "online");
      hostSamplers.start(this.serverId);
      containerStats.for(this.serverId).start();
      const err = await syncCaddy(this.serverId, this.log, true);
      if (err) this.line(err, "err");
    },
  };
}

function humanize(err: unknown, row: { host: string | null; port: number | null; username: string | null }) {
  if (err instanceof StepFailure) return err.message;
  return humanizeSshError(err, { host: row.host ?? "?", port: row.port ?? 22, username: row.username ?? "?" });
}

/** Add a public key to the login user's authorized_keys once (no sudo: it's that user's file). */
export async function addAuthorizedKey(t: SshTransport, pub: string) {
  const script =
    'mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys" && ' +
    '{ grep -qxF -- "$1" "$HOME/.ssh/authorized_keys" || printf "%s\\n" "$1" >> "$HOME/.ssh/authorized_keys"; }';
  const r = await t.execUser("sh", ["-c", script, "sh", pub]);
  if (r.code !== 0) throw new StepFailure(`Could not update authorized_keys: ${r.stderr.trim()}`);
}

/** Remove an exact key line from the login user's authorized_keys. */
export async function removeAuthorizedKey(t: SshTransport, pub: string) {
  const script =
    'f="$HOME/.ssh/authorized_keys"; [ -f "$f" ] || exit 0; t="$f.panel.$$"; ' +
    'grep -vxF -- "$1" "$f" > "$t"; chmod 600 "$t" && mv -f "$t" "$f"';
  const r = await t.execUser("sh", ["-c", script, "sh", pub]);
  if (r.code !== 0) throw new Error(`Could not update authorized_keys: ${r.stderr.trim()}`);
}

function uniqueName(base: string, selfId: string): string {
  const clean = base.replace(/[^A-Za-z0-9 ._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 50) || "server";
  const taken = new Set(db.select({ name: servers.name, id: servers.id }).from(servers).all().filter((s) => s.id !== selfId).map((s) => s.name));
  if (!taken.has(clean)) return clean;
  for (let i = 2; ; i++) if (!taken.has(`${clean}-${i}`)) return `${clean}-${i}`;
}

// ───────────── Registry of running/finished jobs ─────────────

const jobs = new Map<string, OnboardingJob>();

export const onboardingJob = (serverId: string) => jobs.get(serverId) ?? null;

export function startOnboarding(serverId: string, creds: SshAuth | null, opts: OnboardingOptions, fromStep: OnboardingStep = "connect", log?: FastifyBaseLogger) {
  const running = jobs.get(serverId);
  if (running && (running.state.status === "running" || running.state.status === "awaiting_confirmation")) {
    throw Object.assign(new Error("Setup is already running for this server"), { statusCode: 409 });
  }
  const job = new OnboardingJob(serverId, creds, opts, log).start(fromStep);
  jobs.set(serverId, job);
  return job;
}

export function forgetOnboarding(serverId: string) {
  jobs.delete(serverId);
  deleteSetupLog(serverId);
}

/** At startup: setups that were running when the panel stopped can't continue. */
export function markInterruptedOnboardings() {
  db.update(servers)
    .set({ status: "error", statusMessage: "Setup was interrupted by a panel restart. Retry it from the server page." })
    .where(eq(servers.status, "onboarding"))
    .run();
}
