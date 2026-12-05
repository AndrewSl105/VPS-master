import { useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { domainSchema, S3_DOMAIN_PRESET, type DnsCheckResult, type DomainDto } from "@panel/shared";
import type { ApiError } from "../../api/client";
import { useAllDomains, useComposeServices, useDomainMutations, useProjectDomains } from "../../api/hooks";
import { cn } from "../../lib/cn";
import { formatRelative } from "../../lib/format";
import { Badge, type BadgeTone } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { CopyField, KebabMenu, Section, Switch } from "../../ui/Controls";
import { Callout, EmptyState, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Field, Input } from "../../ui/Input";
import { ConfirmDialog, Modal } from "../../ui/Modal";
import { useToast } from "../../ui/Toast";
import { useProjectContext } from "../projects/ProjectLayout";

// ───────────── Status display ─────────────

const STATUS: Record<DomainDto["status"], { tone: BadgeTone; label: string }> = {
  pending_dns: { tone: "building", label: "Waiting for DNS" },
  active: { tone: "live", label: "Active" },
  error: { tone: "failed", label: "Certificate error" },
  disabled: { tone: "stopped", label: "Disabled" },
};

function StatusBadge({ d }: { d: DomainDto }) {
  if (d.status === "active" && d.cert !== "issued") return <Badge tone="building">Issuing certificate…</Badge>;
  const s = STATUS[d.status];
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

function CertLine({ d }: { d: DomainDto }) {
  if (d.cert === "issued" && d.certExpiresAt) {
    const days = Math.round((Date.parse(d.certExpiresAt) - Date.now()) / 86_400_000);
    return (
      <span className={cn("font-mono text-[11px]", days < 14 ? "text-danger" : "text-muted")}>
        {d.certIssuer?.replace(/^Let's Encrypt\s*/, "LE ") ?? "cert"} · {days}d left
      </span>
    );
  }
  if (d.certError) return <span className="text-[11px] text-danger">{d.certError}</span>;
  return null;
}

function MonitorLine({ d }: { d: DomainDto }) {
  const m = d.monitor;
  if (!m.checkedAt) return <span className="font-mono text-[11px] text-muted">not checked yet</span>;
  const up = m.httpStatus !== null && m.httpStatus < 500;
  return (
    <span className={cn("font-mono text-[11px]", up ? "text-muted" : "text-danger")} title={m.error ?? undefined}>
      {up ? `HTTP ${m.httpStatus}` : (m.error ?? "down")} · {m.responseMs}ms · {formatRelative(m.checkedAt)}
      {m.failStreak > 0 && ` · ${m.failStreak} failed`}
    </span>
  );
}

/** What to put in DNS, and what resolves now. */
export function DnsHelp({ dns }: { dns: DnsCheckResult }) {
  return (
    <div className="flex flex-col gap-2">
      <div className={cn("flex items-start gap-2 text-[13px]", dns.ok ? "text-live-fg" : "text-building-fg")}>
        <Icon name={dns.ok ? "check" : "alert"} size={14} className="mt-0.5 shrink-0" />
        <span>{dns.message}</span>
      </div>
      {!dns.ok && (
        <table className="w-full max-w-[560px] border border-line-soft font-mono text-xs">
          <thead>
            <tr className="bg-subtle text-left">
              <th className="px-2 py-1 font-medium">Type</th>
              <th className="px-2 py-1 font-medium">Name</th>
              <th className="px-2 py-1 font-medium">Value</th>
            </tr>
          </thead>
          <tbody>
            {dns.required.map((r) => (
              <tr key={r.type} className="border-t border-line-soft">
                <td className="px-2 py-1">
                  {r.type}
                  {r.optional && <span className="text-muted"> (optional)</span>}
                </td>
                <td className="px-2 py-1">{r.name}</td>
                <td className="px-2 py-1">{r.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <span className="font-mono text-[11px] text-muted">
        now: A {dns.a.join(", ") || "—"} · AAAA {dns.aaaa.join(", ") || "—"} · checked {formatRelative(dns.checkedAt)} via 1.1.1.1 / 8.8.8.8
      </span>
    </div>
  );
}

// ───────────── Add / edit dialog ─────────────

interface FormState {
  service: string;
  port: string;
  hostname: string;
  maxBodyMb: string;
  readTimeoutSec: string;
  writeTimeoutSec: string;
  redirectWww: boolean;
  authOn: boolean;
  authUser: string;
  authPassword: string;
}

const fromDomain = (d: DomainDto): FormState => ({
  service: d.serviceName,
  port: String(d.containerPort),
  hostname: d.hostname,
  maxBodyMb: d.options.maxBodyMb?.toString() ?? "",
  readTimeoutSec: d.options.readTimeoutSec?.toString() ?? "",
  writeTimeoutSec: d.options.writeTimeoutSec?.toString() ?? "",
  redirectWww: d.options.redirectWww,
  authOn: !!d.options.basicAuthUser,
  authUser: d.options.basicAuthUser ?? "",
  authPassword: "",
});

const num = (v: string) => (v.trim() === "" ? null : Number(v));
const selectClass = "h-10 w-full rounded-xs border-[1.5px] border-line-soft bg-bg px-3 text-sm focus:border-accent focus:outline-none";

function DomainDialog({ projectId, editing, open, onOpenChange }: { projectId: string; editing: DomainDto | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const services = useComposeServices(projectId);
  const { add, update } = useDomainMutations(projectId);
  const { toast } = useToast();
  const blank: FormState = { service: "", port: "", hostname: "", maxBodyMb: "", readTimeoutSec: "", writeTimeoutSec: "", redirectWww: false, authOn: false, authUser: "", authPassword: "" };
  const [f, setF] = useState<FormState>(editing ? fromDomain(editing) : blank);
  const [advanced, setAdvanced] = useState(!!editing && (!!editing.options.maxBodyMb || !!editing.options.readTimeoutSec || editing.options.redirectWww || !!editing.options.basicAuthUser));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((x) => ({ ...x, [k]: v }));

  const service = f.service || services.data?.[0]?.service || "";
  const svc = services.data?.find((s) => s.service === service);
  const port = f.port || String(svc?.ports[0] ?? "");
  const busy = add.isPending || update.isPending;

  const options = () => {
    const authChanged = editing ? f.authOn !== !!editing.options.basicAuthUser || (f.authOn && (f.authPassword !== "" || f.authUser !== editing.options.basicAuthUser)) : f.authOn;
    return {
      maxBodyMb: num(f.maxBodyMb),
      readTimeoutSec: num(f.readTimeoutSec),
      writeTimeoutSec: num(f.writeTimeoutSec),
      redirectWww: f.redirectWww,
      ...(authChanged ? { basicAuth: f.authOn ? { username: f.authUser, password: f.authPassword } : null } : {}),
    };
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const done = (r: { domain: DomainDto; proxyError: string | null }) => {
      onOpenChange(false);
      if (r.proxyError) toast(`Saved, but the proxy wasn’t updated: ${r.proxyError}`, "error");
      else toast(r.domain.status === "pending_dns" ? `${r.domain.hostname} added — waiting for DNS` : `${r.domain.hostname} saved`);
    };
    const fail = (err: ApiError) => setErrors(err.issues?.length ? Object.fromEntries(err.issues.map((i) => [i.path.split(".")[0]!, i.message])) : { form: err.message });
    if (editing) {
      update.mutate({ id: editing.id, serviceName: service, containerPort: Number(port), ...options() }, { onSuccess: done, onError: fail });
      return;
    }
    const parsed = domainSchema.safeParse({ serviceName: service, containerPort: Number(port), hostname: f.hostname, ...options() });
    if (!parsed.success) return setErrors(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message])));
    setErrors({});
    add.mutate(parsed.data, { onSuccess: done, onError: fail });
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange} title={editing ? `Edit ${editing.hostname}` : "Add a domain"} description={editing ? undefined : "The route and certificate go live as soon as DNS points to this server."}>
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        {errors.form && (
          <Callout tone="warn">
            <Icon name="alert" className="mt-0.5 shrink-0" /> {errors.form}
          </Callout>
        )}
        {!editing && (
          <Field label="Hostname" error={errors.hostname}>
            {(p) => <Input {...p} className="font-mono" value={f.hostname} onChange={(e) => set("hostname", e.target.value)} placeholder="app.example.com" autoFocus />}
          </Field>
        )}
        <div className="grid gap-4 sm:grid-cols-[1fr_140px]">
          <Field label="Service" error={errors.serviceName}>
            {(p) => (
              <select {...p} className={selectClass} value={service} onChange={(e) => (set("service", e.target.value), set("port", ""))}>
                {services.isPending && <option>Loading…</option>}
                {services.data?.map((s) => (
                  <option key={s.service} value={s.service}>
                    {s.service}
                  </option>
                ))}
                {!services.isPending && !services.data?.length && <option value="">deploy the project first</option>}
              </select>
            )}
          </Field>
          <Field label="Port" error={errors.containerPort} hint={svc?.ports.length ? `compose: ${svc.ports.join(", ")}` : "container port"}>
            {(p) => (
              <>
                <Input {...p} list="port-hints" inputMode="numeric" className="font-mono" value={port} onChange={(e) => set("port", e.target.value)} />
                <datalist id="port-hints">
                  {svc?.ports.map((x) => (
                    <option key={x} value={x} />
                  ))}
                </datalist>
              </>
            )}
          </Field>
        </div>

        <button type="button" className="flex cursor-pointer items-center gap-1.5 self-start text-[13px] font-medium" onClick={() => setAdvanced((a) => !a)} aria-expanded={advanced}>
          <Icon name={advanced ? "chevronDown" : "chevronRight"} size={14} /> Advanced settings
        </button>
        {advanced && (
          <div className="flex flex-col gap-4 border border-line-soft bg-subtle p-4">
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <span className="text-muted">Preset:</span>
              <Button
                size="sm"
                onClick={() =>
                  setF((x) => ({ ...x, maxBodyMb: S3_DOMAIN_PRESET.maxBodyMb ?? "", readTimeoutSec: String(S3_DOMAIN_PRESET.readTimeoutSec), writeTimeoutSec: String(S3_DOMAIN_PRESET.writeTimeoutSec) }) as FormState)
                }
              >
                File storage / S3
              </Button>
              <span className="text-xs text-muted">no body limit · 1 h timeouts for large uploads</span>
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Max request body (MB)" error={errors.maxBodyMb} hint="empty = no limit">
                {(p) => <Input {...p} inputMode="decimal" className="font-mono" value={f.maxBodyMb} onChange={(e) => set("maxBodyMb", e.target.value)} />}
              </Field>
              <Field label="Read timeout (s)" error={errors.readTimeoutSec} hint="empty = Caddy default">
                {(p) => <Input {...p} inputMode="numeric" className="font-mono" value={f.readTimeoutSec} onChange={(e) => set("readTimeoutSec", e.target.value)} />}
              </Field>
              <Field label="Write timeout (s)" error={errors.writeTimeoutSec} hint="empty = Caddy default">
                {(p) => <Input {...p} inputMode="numeric" className="font-mono" value={f.writeTimeoutSec} onChange={(e) => set("writeTimeoutSec", e.target.value)} />}
              </Field>
            </div>
            <label className="flex items-center justify-between gap-3 text-sm">
              <span>
                Redirect <span className="font-mono">www.{editing?.hostname ?? (f.hostname || "host")}</span> → apex
                <span className="block text-xs text-muted">Needs its own DNS record; routed once it points here.</span>
              </span>
              <Switch label="Redirect www" checked={f.redirectWww} onChange={(v) => set("redirectWww", v)} />
            </label>
            <div className="flex flex-col gap-3">
              <label className="flex items-center justify-between gap-3 text-sm">
                <span>
                  Basic auth
                  <span className="block text-xs text-muted">Password prompt in front of the service (internal tools).</span>
                </span>
                <Switch label="Basic auth" checked={f.authOn} onChange={(v) => set("authOn", v)} />
              </label>
              {f.authOn && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Username" error={errors.basicAuth}>
                    {(p) => <Input {...p} autoComplete="off" value={f.authUser} onChange={(e) => set("authUser", e.target.value)} />}
                  </Field>
                  <Field label="Password" hint={editing?.options.basicAuthUser ? "leave empty to keep the current one" : "at least 8 characters"}>
                    {(p) => <Input {...p} type="password" autoComplete="new-password" value={f.authPassword} onChange={(e) => set("authPassword", e.target.value)} />}
                  </Field>
                </div>
              )}
            </div>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="submit" variant="primary" icon={editing ? "check" : "plus"} loading={busy}>
            {editing ? "Save" : "Add domain"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ───────────── Table ─────────────

function DomainRows({ domains, projectId, showProject }: { domains: DomainDto[]; projectId?: string; showProject?: boolean }) {
  const { update, remove, check } = useDomainMutations(projectId ?? "");
  const { toast } = useToast();
  const [editing, setEditing] = useState<DomainDto | null>(null);
  const [toRemove, setToRemove] = useState<DomainDto | null>(null);
  const [openDns, setOpenDns] = useState<string | null>(null);

  return (
    <>
      <ul className="divide-y divide-line-soft border-strong">
        {domains.map((d) => (
          <li key={d.id} className="px-4 py-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <a href={d.url} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 font-mono text-[13px]">
                {d.hostname} <Icon name="external" size={11} />
              </a>
              <StatusBadge d={d} />
              {d.options.basicAuthUser && (
                <Badge tone="neutral" icon="key">
                  auth
                </Badge>
              )}
              {d.options.redirectWww && <Badge tone="neutral" icon={null}>{d.options.wwwDnsOk ? "www →" : "www (DNS pending)"}</Badge>}
              {(d.options.readTimeoutSec || d.options.maxBodyMb) && <Badge tone="neutral" icon={null}>tuned</Badge>}
              <span className="flex-1" />
              <span className="font-mono text-xs text-muted">
                {showProject && (
                  <>
                    <Link to={`/projects/${d.projectSlug}/domains`} className="text-fg">
                      {d.projectName}
                    </Link>{" "}
                    ·{" "}
                  </>
                )}
                → {d.serviceName}:{d.containerPort}
              </span>
              {projectId && (
                <div className="flex items-center gap-1">
                  {d.status === "pending_dns" && (
                    <Button
                      size="sm"
                      icon="refresh"
                      loading={check.isPending && check.variables === d.id}
                      onClick={() =>
                        check.mutate(d.id, {
                          onSuccess: (r) => toast(r.activated ? `${d.hostname} is live — requesting certificate` : r.dns.message, r.dns.ok ? "default" : "error"),
                        })
                      }
                    >
                      Check now
                    </Button>
                  )}
                  <KebabMenu
                    label={`Actions for ${d.hostname}`}
                    actions={[
                      { label: "Edit", icon: "file", onSelect: () => setEditing(d) },
                      { label: "DNS details", icon: "globe", onSelect: () => setOpenDns(openDns === d.id ? null : d.id) },
                      d.status === "disabled"
                        ? { label: "Enable", icon: "play", onSelect: () => update.mutate({ id: d.id, enabled: true }) }
                        : { label: "Disable", icon: "stop", onSelect: () => update.mutate({ id: d.id, enabled: false }) },
                      { label: "Remove", icon: "trash", danger: true, separatorBefore: true, onSelect: () => setToRemove(d) },
                    ]}
                  />
                </div>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
              {d.statusMessage && d.status !== "active" && !(d.status === "pending_dns" && d.dns) && <span className="text-[11px] text-muted">{d.statusMessage}</span>}
              {d.status !== "pending_dns" && d.status !== "disabled" && <CertLine d={d} />}
              {(d.status === "active" || d.status === "error") && <MonitorLine d={d} />}
            </div>
            {d.dns && (d.status === "pending_dns" || openDns === d.id || (d.status === "active" && !d.dns.ok)) && (
              <div className="mt-3">
                <DnsHelp dns={d.dns} />
              </div>
            )}
          </li>
        ))}
      </ul>
      {projectId && editing && <DomainDialog key={editing.id} projectId={projectId} editing={editing} open onOpenChange={(o) => !o && setEditing(null)} />}
      <ConfirmDialog
        open={!!toRemove}
        onOpenChange={(o) => !o && setToRemove(null)}
        title={`Remove ${toRemove?.hostname}?`}
        description="The route is removed from the proxy immediately; the service keeps running."
        confirmLabel="Remove"
        loading={remove.isPending}
        onConfirm={() =>
          toRemove &&
          remove.mutate(toRemove.id, {
            onSuccess: () => (toast("Domain removed"), setToRemove(null)),
            onError: (e) => (toast(e.message, "error"), setToRemove(null)),
          })
        }
      />
    </>
  );
}

function ServerIps({ v4, v6, children }: { v4: string | null; v6: string | null; children?: ReactNode }) {
  return (
    <p className="text-[13px] text-muted">
      DNS for each hostname: <span className="font-mono text-fg">A → {v4 ?? "server IPv4"}</span>
      {v6 && (
        <>
          {" "}
          and optionally <span className="font-mono text-fg">AAAA → {v6}</span>
        </>
      )}
      . Turn off CDN proxying (e.g. Cloudflare’s orange cloud) for these records. {children}
    </p>
  );
}

export function ProjectDomainsTab() {
  const { project } = useProjectContext();
  const { data, isPending } = useProjectDomains(project.id);
  const [adding, setAdding] = useState(false);
  return (
    <div className="max-w-[1040px]">
      <Section
        title="Domains"
        description="HTTPS hostnames routed to this project’s services through Caddy. Certificates are requested only after DNS points here."
        aside={
          <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
            Add domain
          </Button>
        }
      >
        {data && <div className="mb-4"><ServerIps v4={data.publicIp} v6={data.publicIpv6} /></div>}
        {isPending ? <Skeleton className="h-32" /> : !data?.domains.length ? <EmptyState title="No domains yet. Add one to expose a service over HTTPS." /> : <DomainRows domains={data.domains} projectId={project.id} />}
      </Section>
      {adding && <DomainDialog projectId={project.id} editing={null} open onOpenChange={setAdding} />}
    </div>
  );
}

export function DomainsSettingsPage() {
  const { data, isPending } = useAllDomains();
  return (
    <div className="max-w-[1040px]">
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">Domains</h1>
      <Section title="Panel domain" className="mt-8">
        {isPending ? (
          <Skeleton className="h-16" />
        ) : (
          <div className="flex flex-col gap-3">
            <CopyField value={data?.panelDomain ? `https://${data.panelDomain}` : "not set"} label="Panel URL" />
            <p className="text-[13px] text-muted">
              To move the panel to another domain, point its A record to <span className="font-mono text-fg">{data?.publicIp ?? "this server"}</span> and run{" "}
              <span className="font-mono text-fg">sudo ./install.sh --domain new.example.com</span> on the server.
            </p>
          </div>
        )}
      </Section>
      <Section title="Project domains" description="Manage them from each project’s Domains tab.">
        {data && <div className="mb-4"><ServerIps v4={data.publicIp} v6={data.publicIpv6} /></div>}
        {isPending ? <Skeleton className="h-32" /> : !data?.domains.length ? <EmptyState title="No project domains yet." /> : <DomainRows domains={data.domains} showProject />}
      </Section>
    </div>
  );
}
