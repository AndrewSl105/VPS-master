import { Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, Outlet, useNavigate, useOutletContext, useParams } from "react-router";
import { ONBOARDING_STEPS, type OnboardingState, type OnboardingStep, type ServerDto } from "@panel/shared";
import type { ApiError } from "../../api/client";
import { useGeneralSettings, useProjects, useSudo } from "../../api/hooks";
import { ServerScope } from "../../api/server-scope";
import {
  useAddServer,
  useCreateJoinToken,
  useHostKeyProbe,
  useJoinTokenState,
  useOnboarding,
  useServer,
  useServerMutations,
  useServers,
  useSetupLog,
  type OnboardingLine,
} from "../../api/servers";
import { cn } from "../../lib/cn";
import { formatBytes, formatRelative } from "../../lib/format";
import { Badge, type BadgeTone } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { CreateCard, LinkCard } from "../../ui/Card";
import { CopyField, Section, Switch, Textarea } from "../../ui/Controls";
import { Callout, EmptyState, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Field, Input } from "../../ui/Input";
import { Modal } from "../../ui/Modal";
import { Sparkline } from "../../ui/Sparkline";
import { SudoDialog } from "../../ui/SudoDialog";
import { useSudoRetry } from "../../ui/useSudoRetry";
import { Tabs } from "../../ui/Tabs";
import { useToast } from "../../ui/Toast";
import { lazyNamed } from "../../lib/lazy";
import { Kpis } from "../overview/OverviewPage";
import { NotFoundPage } from "../placeholder/PlaceholderPage";
import { HealthBadge } from "../projects/status";

const H1 = "text-[40px] leading-tight font-semibold tracking-[-0.02em]";
// xterm is heavy: load it only when a shell is opened.
const TerminalPanel = lazyNamed(() => import("../docker/TerminalPanel"), "TerminalPanel");

export const STEP_LABEL: Record<OnboardingStep, string> = {
  connect: "Connect",
  inspect: "Inspect",
  ports: "Ports 80/443",
  key: "Panel key",
  docker: "Docker",
  dirs: "Directories",
  stack: "Node stack",
  agent: "Agent",
  ips: "Public IPs",
  verify: "Verify",
  ready: "Ready",
  projects: "Projects",
};

const isProvisioned = (s: ServerDto) => s.transport === "local" || (!!s.dockerVersion && s.status !== "onboarding");

export function ServerStatusBadge({ server }: { server: Pick<ServerDto, "status"> }) {
  const map: Record<ServerDto["status"], [BadgeTone, string]> = {
    online: ["live", "Online"],
    onboarding: ["building", "Setting up"],
    offline: ["failed", "Offline"],
    error: ["failed", "Error"],
    host_key_mismatch: ["failed", "Host key changed"],
  };
  const [tone, label] = map[server.status];
  return (
    <Badge tone={tone} icon={server.status === "host_key_mismatch" ? "alert" : undefined}>
      {label}
    </Badge>
  );
}

export function TransportBadge({ transport }: { transport: ServerDto["transport"] }) {
  return <Badge tone="accent">{transport === "ssh" ? "SSH" : transport === "agent" ? "Agent" : "Local"}</Badge>;
}

const pct = (used: number, total: number) => Math.round((used / (total || 1)) * 100);

// ───────────── List ─────────────

export function ServersPage() {
  const { data, isPending } = useServers();
  const navigate = useNavigate();
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className={H1}>Servers</h1>
          <p className="mt-2 text-sm text-muted">Machines the panel deploys to. Add one with its IP and root password: setup takes 1–3 minutes.</p>
        </div>
        <Button variant="primary" onClick={() => navigate("/servers/new")}>
          <Icon name="plus" /> Add server
        </Button>
      </div>
      <div className="mt-8 grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-6">
        {isPending
          ? Array.from({ length: 2 }, (_, i) => <Skeleton key={i} className="h-[190px]" />)
          : data?.map((s) => <ServerCard key={s.id} server={s} />)}
        <CreateCard title="Add server" hint="IP and password, or a private key" onClick={() => navigate("/servers/new")} />
      </div>
    </>
  );
}

export function ServerCard({ server: s }: { server: ServerDto }) {
  const k = s.kpi;
  return (
    <LinkCard to={`/servers/${s.id}`} className="p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-lg font-semibold">{s.name}</div>
          <div className="mt-0.5 truncate font-mono text-xs text-muted">
            {s.transport === "local" ? "the panel's own server" : `${s.username}@${s.host}`}
            {s.publicIpv4 && s.publicIpv4 !== s.host ? ` · ${s.publicIpv4}` : ""}
          </div>
        </div>
        <div className="flex shrink-0 gap-1.5">
          <TransportBadge transport={s.transport} />
          <ServerStatusBadge server={s} />
        </div>
      </div>
      {k ? (
        <div className="mt-4 grid grid-cols-3 gap-3 font-mono text-xs tnum">
          {[
            ["CPU", Math.round(k.cpu.pct), k.cpu.spark],
            ["RAM", pct(k.mem.used, k.mem.total), k.mem.spark],
            ["Disk", pct(k.disk.used, k.disk.total), k.disk.spark],
          ].map(([label, value, spark]) => (
            <div key={label as string}>
              <div className="text-muted">
                {label as string} {value as number}%
              </div>
              <Sparkline values={spark as number[]} className="mt-1 h-6 w-full" />
            </div>
          ))}
        </div>
      ) : (
        <div className="mt-4 text-[13px] text-muted">{s.statusMessage ?? (isProvisioned(s) ? "Collecting metrics…" : "Not set up yet")}</div>
      )}
      <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 border-t border-line-soft pt-3 font-mono text-xs text-muted">
        <span>
          {s.projectCount} {s.projectCount === 1 ? "project" : "projects"}
        </span>
        {s.os && <span className="truncate">{s.os}</span>}
        {s.transport === "agent" && s.agentVersion && (
          <span className={s.agentUpdate ? "text-building-fg" : undefined}>
            agent {s.agentVersion}
            {s.agentUpdate ? " · update available" : ""}
          </span>
        )}
        {s.transport !== "local" && s.lastSeenAt && <span>seen {formatRelative(s.lastSeenAt)}</span>}
      </div>
    </LinkCard>
  );
}

// ───────────── Add ─────────────

export function AddServerPage() {
  const add = useAddServer();
  const navigate = useNavigate();
  const [tab, setTab] = useState<"ssh" | "agent">("ssh");
  const [f, setF] = useState({ name: "", host: "", port: "22", username: "root", password: "", privateKey: "", passphrase: "" });
  const [auth, setAuth] = useState<"password" | "key">("password");
  const [allowUnsupportedOs, setAllowOs] = useState(false);
  const [allowBusyPorts, setAllowPorts] = useState(false);
  const [via, setVia] = useState<"ssh" | "agent">("ssh");
  const [error, setError] = useState<ApiError | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const issue = (path: string) => error?.issues?.find((i) => i.path === path)?.message;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    add.mutate(
      {
        name: f.name.trim() || undefined,
        host: f.host.trim(),
        port: Number(f.port) || 22,
        username: f.username.trim() || "root",
        ...(auth === "password" ? { password: f.password } : { privateKey: f.privateKey, passphrase: f.passphrase || undefined }),
        allowUnsupportedOs,
        allowBusyPorts,
        transport: via,
      },
      { onSuccess: (s) => navigate(`/servers/${s.id}`), onError: setError },
    );
  };

  return (
    <div className="max-w-[720px]">
      <Link to="/servers" className="inline-flex items-center gap-1 text-[13px] text-muted no-underline hover:text-fg">
        <Icon name="chevronLeft" size={14} /> Servers
      </Link>
      <h1 className={cn(H1, "mt-2")}>Add server</h1>
      <div className="mt-6 flex border-b border-line-soft" role="tablist">
        {(
          [
            ["ssh", "IP and password (SSH)"],
            ["agent", "Agent command"],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            onClick={() => setTab(k)}
            className={cn("-mb-px cursor-pointer border-b-2 px-4 py-2.5 text-sm", tab === k ? "border-fg font-medium" : "border-transparent text-muted hover:text-fg")}
          >
            {label}
            {k === "ssh" && <span className="ml-2 label-mono text-accent">recommended</span>}
          </button>
        ))}
      </div>

      {tab === "agent" ? (
        <AgentCommandTab />
      ) : (
        <form onSubmit={submit} className="mt-6 flex flex-col gap-5">
          <p className="text-sm text-muted">
            The panel logs in once with these credentials, installs its own SSH key, Docker and Caddy, and then forgets the password. It is never stored.
          </p>
          <div className="grid gap-4 sm:grid-cols-[1fr_110px]">
            <Field label="IP address or hostname" error={issue("host")}>
              {(p) => <Input {...p} value={f.host} onChange={set("host")} placeholder="203.0.113.10" autoFocus required />}
            </Field>
            <Field label="SSH port" error={issue("port")}>
              {(p) => <Input {...p} value={f.port} onChange={set("port")} inputMode="numeric" />}
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="User" hint="root, or a user with passwordless sudo" error={issue("username")}>
              {(p) => <Input {...p} value={f.username} onChange={set("username")} autoComplete="off" />}
            </Field>
            <Field label="Name (optional)" hint="Defaults to the server's hostname" error={issue("name")}>
              {(p) => <Input {...p} value={f.name} onChange={set("name")} />}
            </Field>
          </div>
          <div className="flex gap-5 text-sm">
            {(
              [
                ["password", "Password"],
                ["key", "Private key"],
              ] as const
            ).map(([k, label]) => (
              <label key={k} className="flex cursor-pointer items-center gap-2">
                <input type="radio" name="auth" checked={auth === k} onChange={() => setAuth(k)} className="accent-[var(--fg)]" />
                {label}
              </label>
            ))}
          </div>
          {auth === "password" ? (
            <Field label="Password" error={issue("password")}>
              {(p) => <Input {...p} type="password" value={f.password} onChange={set("password")} autoComplete="new-password" required />}
            </Field>
          ) : (
            <>
              <Field label="Private key" hint="OpenSSH or PEM format" error={issue("privateKey")}>
                {(p) => <Textarea {...p} value={f.privateKey} onChange={set("privateKey")} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" required spellCheck={false} />}
              </Field>
              <Field label="Passphrase (if the key has one)">
                {(p) => <Input {...p} type="password" value={f.passphrase} onChange={set("passphrase")} autoComplete="off" />}
              </Field>
            </>
          )}
          <fieldset className="flex flex-col gap-2 text-sm">
            <legend className="mb-2 text-[13px] font-medium">After setup, the panel connects</legend>
            {(
              [
                ["ssh", "Over SSH", "Nothing extra on the server. The server's SSH port must be reachable from the panel."],
                ["agent", "Through the agent", "A small service on the server connects out to the panel: works behind NAT, faster live metrics. SSH access stays as a fallback."],
              ] as const
            ).map(([k, title, desc]) => (
              <label key={k} className="flex cursor-pointer gap-2.5">
                <input type="radio" name="via" checked={via === k} onChange={() => setVia(k)} className="mt-1 accent-[var(--fg)]" />
                <span>
                  <span className="font-medium">{title}</span>
                  <span className="block text-[13px] text-muted">{desc}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <details className="border-t border-line-soft pt-4 text-sm">
            <summary className="cursor-pointer text-muted">Advanced</summary>
            <div className="mt-4 flex flex-col gap-3">
              <label className="flex items-center gap-3">
                <Switch checked={allowUnsupportedOs} onChange={setAllowOs} label="Try other operating systems" />
                Try anyway on an OS other than Ubuntu 22.04/24.04 or Debian 12
              </label>
              <label className="flex items-center gap-3">
                <Switch checked={allowBusyPorts} onChange={setAllowPorts} label="Continue without domains" />
                Continue if ports 80/443 are taken (the server then can't serve domains)
              </label>
            </div>
          </details>
          {error && !error.issues?.length && (
            <Callout tone="warn">
              <Icon name="alert" className="mt-0.5 shrink-0" /> {error.message}
            </Callout>
          )}
          <div>
            <Button variant="primary" type="submit" loading={add.isPending}>
              Connect
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

/** "Agent command": a one-time install command; waits for the agent to enroll, then opens the server. */
function AgentCommandTab() {
  const create = useCreateJoinToken();
  const navigate = useNavigate();
  const token = create.data;
  const state = useJoinTokenState(token?.id);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!token) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [token]);
  useEffect(() => {
    if (state.data?.serverId) navigate(`/servers/${state.data.serverId}`);
  }, [state.data?.serverId, navigate]);
  const left = token ? Math.max(0, new Date(token.expiresAt).getTime() - now) : 0;
  const mm = Math.floor(left / 60_000);
  const ss = String(Math.floor((left % 60_000) / 1000)).padStart(2, "0");

  return (
    <div className="mt-6 flex flex-col gap-5">
      <p className="text-sm text-muted">
        For servers the panel can't reach over SSH (behind NAT, closed port 22). Run one command on the server as root: it installs Docker, the node stack and the
        agent, which then connects <em>out</em> to this panel. No ports are opened on the server except 80/443 for its domains.
      </p>
      {!token ? (
        <div>
          <Button variant="primary" loading={create.isPending} onClick={() => create.mutate()}>
            Generate command
          </Button>
          {create.error && <p className="mt-2 text-sm text-failed-fg">{create.error.message}</p>}
        </div>
      ) : (
        <>
          <CopyField label="Run on the server (as root)" value={token.command} />
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            {left > 0 ? (
              <span className="flex items-center gap-2">
                <span className="inline-block size-3 animate-pulse bg-building-fg" aria-hidden /> Waiting for the agent to connect…
              </span>
            ) : (
              <span className="text-failed-fg">The command expired.</span>
            )}
            <span className="font-mono text-xs text-muted tnum">{left > 0 ? `valid for ${mm}:${ss}` : ""}</span>
            <Button size="sm" onClick={() => create.mutate()}>
              New command
            </Button>
          </div>
          <p className="text-[13px] text-muted">The command works once. Supported: Ubuntu 22.04/24.04, Debian 12 (amd64 or arm64).</p>
        </>
      )}
    </div>
  );
}

// ───────────── Onboarding ─────────────

function StepIcon({ status }: { status: OnboardingState["steps"][number]["status"] }) {
  if (status === "ok") return <Icon name="check" size={14} className="text-live-fg" />;
  if (status === "failed") return <Icon name="x" size={14} className="text-failed-fg" />;
  if (status === "running") return <span className="inline-block size-3 animate-pulse bg-building-fg" aria-label="running" />;
  if (status === "skipped") return <span className="inline-block size-3 bg-line-soft" aria-label="skipped" />;
  return <span className="inline-block size-3 border-[1.5px] border-line-soft" aria-hidden />;
}

const time = (t: number) => new Date(t).toLocaleTimeString([], { hour12: false });

function OnboardingLog({ lines, empty = "Waiting for output…" }: { lines: OnboardingLine[]; empty?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines]);
  return (
    <div
      ref={ref}
      className="h-[min(420px,50vh)] overflow-auto border-strong bg-[#0A0A0A] py-3 font-mono text-[12.5px] leading-[1.6] text-[#E5E5E5]"
      role="log"
      tabIndex={0}
    >
      {lines.length === 0 && <div className="px-4 text-[#A3A3A3]">{empty}</div>}
      {lines.map((l, i) => (
        <div key={i} className={cn("flex gap-3 px-4", l.stream === "err" && "text-[#FCA5A5]", l.stream === "info" && "text-[#C4B5FD]")}>
          <span className="w-[64px] shrink-0 text-[#8a8a8a] select-none">{time(l.t)}</span>
          {l.step && <span className="w-[86px] shrink-0 text-[#8a8a8a]">{STEP_LABEL[l.step]}</span>}
          <span className="min-w-0 break-all whitespace-pre-wrap">{l.text}</span>
        </div>
      ))}
    </div>
  );
}

const keyFileOf = (type: string) =>
  type.includes("ed25519") ? "ed25519" : type.includes("ecdsa") ? "ecdsa" : type.includes("rsa") ? "rsa" : "ed25519";

function OnboardingPanel({ server }: { server: ServerDto }) {
  const [generation, setGeneration] = useState(0);
  const { state: live, lines } = useOnboarding(server.id, generation);
  const state = live ?? server.onboarding;
  const m = useServerMutations(server.id);
  const { toast } = useToast();
  const [retryPassword, setRetryPassword] = useState("");
  const [allowOs, setAllowOs] = useState(false);
  const [allowPorts, setAllowPorts] = useState(false);

  const failed = state?.status === "failed" || (!state && server.status === "error");
  const needsCreds = state ? state.needsCredentials : !server.hostKeyFingerprint || server.status === "error";
  const confirm = (accept: boolean) =>
    state?.hostKey && m.confirm.mutate({ fingerprint: state.hostKey.fingerprint, accept }, { onError: (e) => toast(e.message, "error") });
  const retry = (fromStep?: OnboardingStep) =>
    m.retry.mutate(
      { fromStep, password: retryPassword || undefined, allowUnsupportedOs: allowOs, allowBusyPorts: allowPorts },
      {
        onSuccess: () => {
          setRetryPassword("");
          setGeneration((g) => g + 1);
        },
        onError: (e) => toast(e.message, "error"),
      },
    );

  return (
    <div className="flex flex-col gap-6">
      <ol className="grid grid-cols-2 gap-px border-strong bg-line-soft sm:grid-cols-5">
        {ONBOARDING_STEPS.map((step) => {
          const s = state?.steps.find((x) => x.step === step);
          return (
            <li key={step} className="flex flex-col gap-1 bg-bg px-4 py-3">
              <span className="flex items-center gap-1.5 text-[13px] font-medium">
                <StepIcon status={s?.status ?? "pending"} /> {STEP_LABEL[step]}
              </span>
              <span className="font-mono text-xs text-muted tnum">{s?.durationMs != null ? `${(s.durationMs / 1000).toFixed(1)}s` : " "}</span>
            </li>
          );
        })}
      </ol>

      {state?.status === "awaiting_confirmation" && state.hostKey && (
        <div className="border-strong bg-accent-soft p-5">
          <h2 className="text-lg font-semibold">Is this your server?</h2>
          <p className="mt-1 text-sm">
            The server at <span className="font-mono">{server.host}</span> presents this {state.hostKey.type} host key. Nothing (not even the password) has been sent yet.
          </p>
          <div className="mt-3 border-strong bg-bg px-4 py-3 font-mono text-[15px] break-all">{state.hostKey.fingerprint}</div>
          <p className="mt-3 text-[13px] text-muted">To compare, run this in your provider's web console on the server:</p>
          <div className="mt-1.5">
            <CopyField label="Command" value={`ssh-keygen -lf /etc/ssh/ssh_host_${keyFileOf(state.hostKey.type)}_key.pub`} />
          </div>
          <div className="mt-4 flex gap-2">
            <Button variant="primary" loading={m.confirm.isPending} onClick={() => confirm(true)}>
              Yes, it matches
            </Button>
            <Button onClick={() => confirm(false)}>No, cancel</Button>
          </div>
        </div>
      )}

      {failed && (
        <div className="border-strong p-5">
          <div className="flex items-start gap-2 text-failed-fg">
            <Icon name="alert" className="mt-0.5 shrink-0" />
            <div>
              <div className="font-medium">Setup failed{state?.failedStep ? ` at “${STEP_LABEL[state.failedStep]}”` : ""}</div>
              <div className="mt-1 text-sm text-fg">{state?.error ?? server.statusMessage}</div>
            </div>
          </div>
          <div className="mt-4 flex flex-col gap-3">
            {needsCreds && (
              <Field label="Password (needed again: the panel's key isn't installed yet)">
                {(p) => <Input {...p} type="password" value={retryPassword} onChange={(e) => setRetryPassword(e.target.value)} autoComplete="new-password" className="w-[320px]" />}
              </Field>
            )}
            <label className="flex items-center gap-3 text-sm">
              <Switch checked={allowOs} onChange={setAllowOs} label="Try other operating systems" /> Try anyway on an unsupported OS
            </label>
            <label className="flex items-center gap-3 text-sm">
              <Switch checked={allowPorts} onChange={setAllowPorts} label="Continue without domains" /> Continue if ports 80/443 are taken
            </label>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" loading={m.retry.isPending} disabled={needsCreds && !retryPassword} onClick={() => retry(state?.failedStep ?? undefined)}>
                <Icon name="refresh" /> Retry{state?.failedStep ? ` from “${STEP_LABEL[state.failedStep]}”` : ""}
              </Button>
              <Button loading={m.retry.isPending} disabled={needsCreds && !retryPassword} onClick={() => retry("connect")}>
                Start over
              </Button>
            </div>
          </div>
        </div>
      )}

      {state?.status === "done" && (
        <Callout>
          <Icon name="check" className="mt-0.5 shrink-0 text-live-fg" /> {server.name} is ready. Docker and Caddy run on it; projects can be deployed to it.
        </Callout>
      )}

      <OnboardingLog lines={lines} />
    </div>
  );
}

// ───────────── Server page ─────────────

export const SERVER_TABS = [
  { path: "", label: "Overview" },
  { path: "containers", label: "Containers" },
  { path: "images", label: "Images" },
  { path: "volumes", label: "Volumes" },
  { path: "networks", label: "Networks" },
  { path: "disk", label: "Disk" },
  { path: "metrics", label: "Metrics" },
  { path: "cleanup", label: "Cleanup" },
  { path: "terminal", label: "Terminal" },
  { path: "settings", label: "Settings" },
];

export function useServerContext() {
  return useOutletContext<{ server: ServerDto }>();
}

export function ServerLayout() {
  const { serverId } = useParams();
  const { data: server, isPending, error } = useServer(serverId);

  if (isPending) return <Skeleton className="h-64" />;
  if ((error as ApiError | null)?.status === 404) return <NotFoundPage />;
  if (!server) {
    return (
      <Callout tone="warn">
        <Icon name="alert" className="mt-0.5 shrink-0" /> Could not load the server.
      </Callout>
    );
  }
  const base = `/servers/${server.id}`;
  const ready = isProvisioned(server);
  const showOnboarding = !ready || !!server.onboarding;

  return (
    <>
      <Link to="/servers" className="inline-flex items-center gap-1 text-[13px] text-muted no-underline hover:text-fg">
        <Icon name="chevronLeft" size={14} /> Servers
      </Link>
      <div className="mt-2 flex flex-wrap items-center gap-3.5">
        <h1 className={cn(H1, "truncate")}>{server.name}</h1>
        <TransportBadge transport={server.transport} />
        <ServerStatusBadge server={server} />
      </div>
      <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-muted">
        {server.host && (
          <span>
            {server.username}@{server.host}
            {server.port !== 22 ? `:${server.port}` : ""}
          </span>
        )}
        {server.publicIpv4 && <span>{server.publicIpv4}</span>}
        {server.os && <span>{server.os}</span>}
        {server.dockerVersion && <span>Docker {server.dockerVersion}</span>}
        {server.transport !== "local" && server.lastSeenAt && <span>seen {formatRelative(server.lastSeenAt)}</span>}
      </div>

      {server.status === "host_key_mismatch" && (
        <div className="mt-6">
          <Callout tone="warn">
            <Icon name="alert" className="mt-0.5 shrink-0" />
            <span>
              The server's SSH host key changed, so the panel stopped connecting to it. If you reinstalled the server, accept the new key in{" "}
              <Link to={`${base}/settings`}>Settings</Link>. If you didn't, someone may be intercepting the connection.
            </span>
          </Callout>
        </div>
      )}
      {ready && (server.status === "offline" || server.status === "error") && server.statusMessage && (
        <div className="mt-6">
          <Callout tone="warn">
            <Icon name="alert" className="mt-0.5 shrink-0" /> {server.statusMessage}
          </Callout>
        </div>
      )}
      {ready && server.status === "online" && server.statusMessage && server.transport !== "local" && <DockerDownBanner server={server} />}

      {showOnboarding && (
        <div className="mt-8">
          <OnboardingPanel server={server} />
        </div>
      )}

      {ready ? (
        <>
          <div className="mt-7">
            <Tabs label="Server" items={SERVER_TABS.map((t) => ({ label: t.label, to: t.path ? `${base}/${t.path}` : base, end: !t.path }))} />
          </div>
          <div className="mt-8">
            <ServerScope serverId={server.id} embedded>
              <Outlet context={{ server }} />
            </ServerScope>
          </div>
        </>
      ) : (
        <div className="mt-10">
          <ServerDangerZone server={server} />
        </div>
      )}
    </>
  );
}

export function ServerOverviewTab() {
  const { server } = useServerContext();
  const projects = useProjects();
  const mine = useMemo(() => (projects.data ?? []).filter((p) => p.serverId === server.id), [projects.data, server.id]);
  return (
    <>
      {server.kpi ? (
        <Kpis kpi={server.kpi} cores={server.cpuCount ?? 1} />
      ) : (
        <Callout>
          <Icon name="clock" className="mt-0.5 shrink-0" /> Collecting metrics… (first values within ~20 seconds)
        </Callout>
      )}
      <Section title="Projects on this server" className="mt-10">
        {mine.length ? (
          <ul className="divide-y divide-line-soft border-strong">
            {mine.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <Link to={`/projects/${p.slug}`} className="font-medium">
                  {p.name}
                </Link>
                <HealthBadge project={p} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">No projects on this server yet. Deploying projects to added servers arrives with the next update of the panel.</p>
        )}
      </Section>
      <Section title="Facts">
        <dl className="grid grid-cols-[160px_1fr] gap-x-6 gap-y-2 text-sm">
          {(
            [
              ["CPU", server.cpuCount ? `${server.cpuCount} cores` : null],
              ["Memory", server.memTotal ? formatBytes(server.memTotal) : null],
              ["Architecture", server.arch],
              ["OS", server.os],
              ["Docker", server.dockerVersion],
              ["Public IPv4", server.publicIpv4],
              ["Public IPv6", server.publicIpv6],
              ["Host key", server.hostKeyFingerprint],
            ] as const
          )
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-muted">{k}</dt>
                <dd className="min-w-0 font-mono text-[13px] break-all">{v}</dd>
              </div>
            ))}
        </dl>
      </Section>
    </>
  );
}

export function ServerTerminalTab() {
  const { server } = useServerContext();
  const settings = useGeneralSettings();
  const sudo = useSudo();
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  if (settings.data && !settings.data.hostTerminalEnabled) {
    return (
      <Callout>
        <Icon name="shield" className="mt-0.5 shrink-0" /> Server shells are off. Turn them on in <Link to="/settings/security">Settings → Security</Link>.
      </Callout>
    );
  }
  if (!open) {
    return (
      <>
        <EmptyState
          title={`Root shell on ${server.name}${server.transport === "ssh" ? ` (SSH as ${server.username})` : ""}. Every session is recorded in the audit log.`}
          action={
            <Button variant="primary" onClick={() => (sudo.data?.active ? setOpen(true) : setAsking(true))}>
              <Icon name="terminal" /> Open shell
            </Button>
          }
        />
        <SudoDialog open={asking} onOpenChange={setAsking} reason={`Opening a root shell on ${server.name}.`} onConfirmed={() => (setAsking(false), setOpen(true))} />
      </>
    );
  }
  return (
    <Suspense fallback={<div className="p-5 font-mono text-xs text-muted">Loading terminal…</div>}>
      <TerminalPanel target={{ kind: "host", serverId: server.id }} className="h-[min(640px,70vh)]" />
    </Suspense>
  );
}

export function ServerSettingsTab() {
  const { server } = useServerContext();
  const m = useServerMutations(server.id);
  const { toast } = useToast();
  const [name, setName] = useState(server.name);
  const [ipv4, setIpv4] = useState(server.publicIpv4 ?? "");
  const [ipv6, setIpv6] = useState(server.publicIpv6 ?? "");
  const [probing, setProbing] = useState(server.status === "host_key_mismatch");
  const probe = useHostKeyProbe(server.id, probing && server.transport === "ssh");
  const sudo = useSudoRetry("Changing how the panel connects to this server.");
  const fail = (e: ApiError) => toast(e.message, "error");
  const local = server.transport === "local";

  const save = (e: FormEvent) => {
    e.preventDefault();
    m.update.mutate(
      local ? { name } : { name, publicIpv4: ipv4.trim() || null, publicIpv6: ipv6.trim() || null },
      { onSuccess: () => toast("Saved"), onError: fail },
    );
  };

  return (
    <>
      <Section title="General">
        <form onSubmit={save} className="flex max-w-[560px] flex-col gap-4">
          <Field label="Name">{(p) => <Input {...p} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
          {!local && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Public IPv4" hint="DNS records of this server's domains must point here">
                {(p) => <Input {...p} value={ipv4} onChange={(e) => setIpv4(e.target.value)} placeholder="203.0.113.10" />}
              </Field>
              <Field label="Public IPv6">{(p) => <Input {...p} value={ipv6} onChange={(e) => setIpv6(e.target.value)} placeholder="optional" />}</Field>
            </div>
          )}
          <div>
            <Button type="submit" variant="primary" loading={m.update.isPending}>
              Save
            </Button>
          </div>
        </form>
      </Section>

      {!local && <TransportSection server={server} />}

      {!local && server.hasSshAccess && (
        <Section
          title={server.transport === "ssh" ? "SSH connection" : "SSH access (fallback)"}
          description={`SSH as ${server.username}@${server.host}:${server.port}${server.useSudo ? " (commands through sudo)" : ""}`}
          aside={
            <Button
              size="sm"
              loading={m.check.isPending}
              onClick={() => m.check.mutate(undefined, { onSuccess: (r) => toast(r.ok ? "Server is reachable" : (r.error ?? "Unreachable"), r.ok ? "default" : "error"), onError: fail })}
            >
              <Icon name="refresh" /> Check now
            </Button>
          }
        >
          <div className="flex flex-col gap-6">
            <div>
              <div className="text-sm font-medium">Panel's SSH key</div>
              <p className="mt-1 text-[13px] text-muted">A new key is added, tested, and only then the old one is removed from authorized_keys.</p>
              <Button
                className="mt-2"
                size="sm"
                loading={m.rekey.isPending}
                onClick={() => sudo.run((onError) => m.rekey.mutate(undefined, { onSuccess: () => toast("Key rotated"), onError }), fail)}
              >
                <Icon name="key" /> Rotate key
              </Button>
            </div>
            <div>
              <div className="text-sm font-medium">Host key</div>
              <p className="mt-1 font-mono text-[13px] break-all">{server.hostKeyFingerprint ?? "not pinned"}</p>
              {!probing ? (
                <Button className="mt-2" size="sm" onClick={() => setProbing(true)}>
                  Check the server's current key
                </Button>
              ) : probe.isPending ? (
                <Skeleton className="mt-2 h-8 w-80" />
              ) : probe.data?.error ? (
                <p className="mt-2 text-[13px] text-failed-fg">{probe.data.error}</p>
              ) : probe.data?.matches ? (
                <p className="mt-2 flex items-center gap-1.5 text-[13px] text-live-fg">
                  <Icon name="check" size={14} /> The server presents the pinned key.
                </p>
              ) : probe.data ? (
                <div className="mt-3 border-strong p-4">
                  <p className="text-sm">
                    The server now presents a <strong>different key</strong>:
                  </p>
                  <p className="mt-2 font-mono text-[13px] break-all">{probe.data.presented}</p>
                  <p className="mt-2 text-[13px] text-muted">
                    Accept it only if you reinstalled the server. Compare it with <span className="font-mono">ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub</span> in the provider's console.
                  </p>
                  <Button
                    className="mt-3"
                    size="sm"
                    variant="danger"
                    loading={m.acceptHostKey.isPending}
                    onClick={() =>
                      sudo.run(
                        (onError) =>
                          m.acceptHostKey.mutate(probe.data!.presented!, {
                            onSuccess: () => {
                              toast("New host key accepted. If the server was reinstalled, rebuild it below.");
                              setProbing(false);
                            },
                            onError,
                          }),
                        fail,
                      )
                    }
                  >
                    Accept the new key
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        </Section>
      )}

      {!local && <SetupLogSection server={server} />}
      {!local && <RebuildSection server={server} />}
      {!local && <ServerDangerZone server={server} />}
      {sudo.dialog}
    </>
  );
}

/** The server answers but Docker doesn't (an agent stays online without Docker): say so, offer a restart. */
const RUN_TONE = { done: "live", failed: "failed", interrupted: "stopped" } as const satisfies Record<string, BadgeTone>;
const RUN_LABEL = { done: "Ready", failed: "Failed", interrupted: "Interrupted" } as const;

/** Saved setup runs (first setup, retries, rebuilds), newest first. */
function SetupLogSection({ server }: { server: ServerDto }) {
  const [open, setOpen] = useState(false);
  const runs = useSetupLog(server.id, open);
  const [index, setIndex] = useState(0);
  const run = runs.data?.[index];
  const when = (iso: string) => new Date(iso).toLocaleString([], { hour12: false });
  return (
    <Section
      title="Setup log"
      description="What the panel did while setting up this server: each run, its steps and their output. Passwords are masked."
      aside={
        <Button icon={open ? "chevronLeft" : "chevronDown"} onClick={() => setOpen((o) => !o)}>
          {open ? "Hide" : "Show"}
        </Button>
      }
    >
      {open && (
        <div className="flex flex-col gap-3">
          {runs.isLoading && <Skeleton className="h-[200px]" />}
          {runs.data && runs.data.length === 0 && (
            <p className="text-sm text-muted">No saved setup log. Setup logs are saved from this panel version on; a server set up before it has none until its next setup or rebuild.</p>
          )}
          {run && (
            <>
              <div className="flex flex-wrap items-center gap-3">
                {runs.data!.length > 1 && (
                  <select
                    className="h-9 border-[1.5px] border-line-soft bg-bg px-2 text-sm focus:border-accent focus:outline-none"
                    value={index}
                    onChange={(e) => setIndex(Number(e.target.value))}
                    aria-label="Setup run"
                  >
                    {runs.data!.map((r, i) => (
                      <option key={r.startedAt} value={i}>
                        {when(r.startedAt)} · {RUN_LABEL[r.status]}
                        {r.from !== "connect" ? ` · from ${STEP_LABEL[r.from]}` : ""}
                      </option>
                    ))}
                  </select>
                )}
                <Badge tone={RUN_TONE[run.status]}>{RUN_LABEL[run.status]}</Badge>
                <span className="font-mono text-xs text-muted">
                  {when(run.startedAt)}
                  {run.onlySteps ? ` · ${run.onlySteps.map((s) => STEP_LABEL[s]).join(", ")}` : ""}
                </span>
                <Button icon="refresh" onClick={() => void runs.refetch()} loading={runs.isFetching}>
                  Reload
                </Button>
              </div>
              {run.state?.error && (
                <div className="flex items-start gap-2 border border-failed-fg/30 bg-failed-bg px-4 py-3 text-[13px] text-failed-fg">
                  <Icon name="alert" className="mt-0.5 shrink-0" /> {run.state.error}
                </div>
              )}
              <OnboardingLog lines={run.lines} empty="This run has no output." />
            </>
          )}
        </div>
      )}
    </Section>
  );
}

function DockerDownBanner({ server }: { server: ServerDto }) {
  const m = useServerMutations(server.id);
  const { toast } = useToast();
  const sudo = useSudoRetry(`Restarting Docker on ${server.name}.`);
  return (
    <div className="mt-6">
      <Callout tone="warn">
        <Icon name="alert" className="mt-0.5 shrink-0" />
        <span className="flex flex-1 flex-wrap items-center justify-between gap-3">
          <span>{server.statusMessage}</span>
          <Button
            size="sm"
            loading={m.restartDocker.isPending}
            onClick={() =>
              sudo.run(
                (onError) =>
                  m.restartDocker.mutate(undefined, {
                    onSuccess: (r) => toast(r.ok ? `Docker is running again${r.version ? ` (${r.version})` : ""}` : (r.error ?? "Docker still doesn't answer"), r.ok ? "default" : "error"),
                    onError,
                  }),
                (e) => toast(e.message, "error"),
              )
            }
          >
            <Icon name="refresh" /> Restart Docker
          </Button>
        </span>
      </Callout>
      {sudo.dialog}
    </div>
  );
}

/** How the panel reaches the server: SSH or the agent; switching keeps every project running. */
function TransportSection({ server }: { server: ServerDto }) {
  const m = useServerMutations(server.id);
  const { toast } = useToast();
  const [confirm, setConfirm] = useState<null | "ssh" | "agent">(null);
  const [removeAgent, setRemoveAgent] = useState(true);
  const sudo = useSudoRetry("Changing how the panel connects to this server.");
  const fail = (e: ApiError) => toast(e.message, "error");
  const doSwitch = (to: "ssh" | "agent") =>
    sudo.run(
      (onError) =>
        m.switchTransport.mutate(
          { transport: to, removeAgent },
          {
            onSuccess: () => {
              setConfirm(null);
              toast(to === "agent" ? "The server now uses the agent" : "The server now uses SSH");
            },
            onError,
          },
        ),
      fail,
    );

  return (
    <Section
      title="Connection method"
      description={server.transport === "agent" ? "The agent on the server keeps an outgoing connection to the panel." : "The panel connects to the server over SSH."}
    >
      <div className="flex flex-col gap-4 text-sm">
        <div className="flex flex-wrap items-center gap-3">
          <TransportBadge transport={server.transport} />
          {server.transport === "agent" && (
            <>
              <span className="font-mono text-xs text-muted">
                agent {server.agentVersion ?? "?"} · {server.agentConnected ? "connected" : "not connected"}
              </span>
              {server.agentUpdate && (
                <Button
                  size="sm"
                  loading={m.updateAgent.isPending}
                  onClick={() => m.updateAgent.mutate(undefined, { onSuccess: (r) => toast(`Agent updating ${r.from} → ${r.to}; it reconnects in a few seconds`), onError: fail })}
                >
                  <Icon name="download" /> Update agent to {server.agentUpdate}
                </Button>
              )}
            </>
          )}
        </div>
        <div>
          {server.transport === "ssh" ? (
            <Button size="sm" onClick={() => setConfirm("agent")}>
              Switch to the agent…
            </Button>
          ) : server.hasSshAccess ? (
            <Button size="sm" onClick={() => setConfirm("ssh")}>
              Switch to SSH…
            </Button>
          ) : (
            <p className="text-[13px] text-muted">The panel has no SSH access to this server, so it can only use the agent.</p>
          )}
        </div>
      </div>
      <Modal
        open={!!confirm}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={confirm === "agent" ? "Switch to the agent?" : "Switch to SSH?"}
        description="Projects keep running: containers, files and Caddy stay as they are, only the panel's connection changes."
        footer={
          <>
            <Button onClick={() => setConfirm(null)}>Cancel</Button>
            <Button variant="primary" loading={m.switchTransport.isPending} onClick={() => confirm && doSwitch(confirm)}>
              Switch
            </Button>
          </>
        }
      >
        {confirm === "agent" ? (
          <p className="text-sm">
            The panel installs the agent over SSH (up to a minute) and waits until it connects. The SSH key stays on the server as a fallback.
          </p>
        ) : (
          <label className="flex items-center gap-3 text-sm">
            <Switch checked={removeAgent} onChange={setRemoveAgent} label="Remove the agent" /> Also remove the agent from the server
          </label>
        )}
      </Modal>
      {sudo.dialog}
    </Section>
  );
}

/**
 * After a reinstall (new host key accepted) or a lost disk: set the server up again and redeploy all
 * its projects at their last live commit with the same env. Volumes and ./data come back empty.
 */
function RebuildSection({ server }: { server: ServerDto }) {
  const m = useServerMutations(server.id);
  const { toast } = useToast();
  const canSsh = !!server.host && !!server.hostKeyFingerprint;
  const [via, setVia] = useState<"ssh" | "agent">(canSsh ? "ssh" : "agent");
  const [auth, setAuth] = useState<"password" | "key">("password");
  const [password, setPassword] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [open, setOpen] = useState(false);
  const [command, setCommand] = useState<string | null>(null);
  const sudo = useSudoRetry(`Rebuilding ${server.name}.`);
  const keyChanged = server.status === "host_key_mismatch";

  const start = () =>
    sudo.run(
      (onError) =>
        m.reprovision.mutate(
          via === "ssh" ? (auth === "password" ? { via, password } : { via, privateKey }) : { via },
          {
            onSuccess: (r) => {
              setPassword("");
              setPrivateKey("");
              if (r.via === "agent") setCommand(r.command);
              else {
                setOpen(false);
                toast("Rebuilding: follow the steps at the top of the page");
                window.scrollTo({ top: 0, behavior: "smooth" });
              }
            },
            onError,
          },
        ),
      (e) => toast(e.message, "error"),
    );

  return (
    <Section title="Rebuild server" description="The server was reinstalled or lost its disk? Set it up again and bring every project back.">
      <div className="flex max-w-[680px] flex-col gap-3 text-sm">
        <p className="text-muted">
          Docker and the node stack are installed again, then each of the {server.projectCount} project(s) is redeployed at the commit of its last live deploy, with
          the same env. Domains wait for their DNS check and get new certificates by themselves.{" "}
          <strong className="text-fg">Volumes and files like ./data come back empty</strong> (restore them from backups).
        </p>
        {keyChanged && <p className="text-failed-fg">Accept the server's new host key above first.</p>}
        {server.reprovisionPending && !command && <p className="text-building-fg">A rebuild with the agent command is waiting for the agent to connect.</p>}
        <div>
          <Button disabled={keyChanged} onClick={() => setOpen(true)}>
            <Icon name="refresh" /> Rebuild server…
          </Button>
        </div>
      </div>
      <Modal
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) setCommand(null);
        }}
        title={`Rebuild ${server.name}`}
        description="A reinstall removes the panel's SSH key from the server, so log in once more."
        footer={
          command ? (
            <Button onClick={() => (setOpen(false), setCommand(null))}>Close</Button>
          ) : (
            <>
              <Button onClick={() => setOpen(false)}>Cancel</Button>
              <Button
                variant="primary"
                loading={m.reprovision.isPending}
                disabled={via === "ssh" && (auth === "password" ? !password : !privateKey)}
                onClick={start}
              >
                {via === "ssh" ? "Rebuild" : "Get the command"}
              </Button>
            </>
          )
        }
      >
        {command ? (
          <div className="flex flex-col gap-3 text-sm">
            <CopyField label="Run on the server (as root)" value={command} />
            <p className="text-muted">Valid for one hour, works once. When the agent connects, the projects are redeployed automatically.</p>
          </div>
        ) : (
          <div className="flex flex-col gap-4 text-sm">
            <div className="flex gap-5">
              {(
                [
                  ["ssh", "With the password (SSH)", !canSsh],
                  ["agent", "With the agent command", false],
                ] as const
              ).map(([k, label, disabled]) => (
                <label key={k} className={cn("flex items-center gap-2", disabled ? "opacity-50" : "cursor-pointer")}>
                  <input type="radio" name="rebuild-via" disabled={disabled} checked={via === k} onChange={() => setVia(k)} className="accent-[var(--fg)]" />
                  {label}
                </label>
              ))}
            </div>
            {via === "ssh" && (
              <>
                <div className="flex gap-5">
                  {(
                    [
                      ["password", "Password"],
                      ["key", "Private key"],
                    ] as const
                  ).map(([k, label]) => (
                    <label key={k} className="flex cursor-pointer items-center gap-2">
                      <input type="radio" name="rebuild-auth" checked={auth === k} onChange={() => setAuth(k)} className="accent-[var(--fg)]" />
                      {label}
                    </label>
                  ))}
                </div>
                {auth === "password" ? (
                  <Field label={`Password of ${server.username}@${server.host}`}>
                    {(p) => <Input {...p} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />}
                  </Field>
                ) : (
                  <Field label="Private key">
                    {(p) => <Textarea {...p} value={privateKey} onChange={(e) => setPrivateKey(e.target.value)} spellCheck={false} />}
                  </Field>
                )}
              </>
            )}
          </div>
        )}
      </Modal>
      {sudo.dialog}
    </Section>
  );
}

function ServerDangerZone({ server }: { server: ServerDto }) {
  const m = useServerMutations(server.id);
  const navigate = useNavigate();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"detach" | "purge">("detach");
  const [removeVolumes, setRemoveVolumes] = useState(false);
  const [typed, setTyped] = useState("");
  const sudo = useSudoRetry(`Removing ${server.name}.`);
  const twins = server.sameMachineAs ?? [];
  if (server.transport === "local") return null;

  const remove = () =>
    sudo.run(
      (onError) =>
        m.remove.mutate(
          { confirmName: typed, mode, removeVolumes: mode === "purge" && removeVolumes },
          {
            onSuccess: (r) => {
              toast(r.warnings.length ? `Removed with warnings: ${r.warnings.join("; ")}` : `${server.name} removed`, r.warnings.length ? "error" : "default");
              navigate("/servers");
            },
            onError,
          },
        ),
      (e) => toast(e.message, "error"),
    );

  return (
    <Section title="Remove server">
      <p className="max-w-[640px] text-sm text-muted">
        {server.projectCount
          ? `This server still has ${server.projectCount} project(s). Delete them first.`
          : "Forget this server, or also stop and delete what the panel installed on it."}
      </p>
      <Button className="mt-3" variant="danger" disabled={server.projectCount > 0} onClick={() => setOpen(true)}>
        <Icon name="trash" /> Remove server…
      </Button>
      <Modal
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) setTyped("");
        }}
        title={`Remove ${server.name}?`}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="danger" disabled={typed !== server.name} loading={m.remove.isPending} onClick={remove}>
              Remove
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-sm">
          {twins.length > 0 && (
            <p role="alert" className="rounded border border-[var(--danger)] p-3 text-[13px]">
              <span className="font-medium">{twins.join(", ")}</span> has the same address or SSH host key: most likely this same machine, sharing one
              Caddy and <span className="font-mono">/var/lib/panel-node</span>. “Stop and delete” would take its domains and projects down too, so only
              “Only detach” is possible here.
            </p>
          )}
          {(
            [
              ["detach", "Only detach", "Everything on the server keeps running. The panel's SSH key is removed from it."],
              ["purge", "Stop and delete", `Stops the node stack (Caddy) and deletes ${"/var/lib/panel-node"}. Other containers are not touched.`],
            ] as const
          ).map(([k, title, desc]) => {
            const blocked = k === "purge" && twins.length > 0;
            return (
              <label key={k} className={`flex gap-2.5 ${blocked ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}>
                <input
                  type="radio"
                  name="mode"
                  checked={mode === k}
                  disabled={blocked}
                  onChange={() => setMode(k)}
                  className="mt-1 accent-[var(--fg)]"
                />
                <span>
                  <span className="font-medium">{title}</span>
                  <span className="block text-[13px] text-muted">{desc}</span>
                </span>
              </label>
            );
          })}
          {mode === "purge" && (
            <label className="ml-6 flex items-center gap-3">
              <Switch checked={removeVolumes} onChange={setRemoveVolumes} label="Also delete volumes" /> Also delete the stack's volumes (Caddy certificates)
            </label>
          )}
          <label className="mt-2 flex flex-col gap-1.5 text-[13px]">
            <span>
              Type <span className="font-mono font-medium">{server.name}</span> to confirm
            </span>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </label>
        </div>
      </Modal>
      {sudo.dialog}
    </Section>
  );
}
