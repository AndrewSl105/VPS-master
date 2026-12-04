import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import { domainSchema, type DomainDto } from "@panel/shared";
import { useAllDomains, useComposeServices, useDomainMutations, useProjectDomains } from "../../api/hooks";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { CopyField, Section } from "../../ui/Controls";
import { EmptyState, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Field, Input } from "../../ui/Input";
import { ConfirmDialog } from "../../ui/Modal";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/Table";
import { useToast } from "../../ui/Toast";
import { useProjectContext } from "../projects/ProjectLayout";

function CertBadge({ d }: { d: DomainDto }) {
  if (d.cert === "issued") return <Badge tone="live">Certificate issued</Badge>;
  if (d.cert === "error") return <Badge tone="failed">Certificate error</Badge>;
  return <Badge tone="building">{d.dns.ok ? "Issuing certificate…" : "Waiting for DNS"}</Badge>;
}

function DnsCell({ d }: { d: DomainDto }) {
  return d.dns.ok ? (
    <span className="inline-flex items-center gap-1 font-mono text-xs text-live-fg">
      <Icon name="check" size={12} /> A → {d.dns.expected}
    </span>
  ) : (
    <span className="font-mono text-xs text-building-fg">
      {d.dns.resolved.length ? `points to ${d.dns.resolved.join(", ")}` : "no A record yet"}
    </span>
  );
}

const selectClass = "h-10 w-full rounded-xs border-[1.5px] border-line-soft bg-bg px-3 text-sm focus:border-accent focus:outline-none";

export function ProjectDomainsTab() {
  const { project } = useProjectContext();
  const { data, isPending } = useProjectDomains(project.id);
  const services = useComposeServices(project.id);
  const { add, remove } = useDomainMutations(project.id);
  const { toast } = useToast();
  const [service, setService] = useState("");
  const [port, setPort] = useState("");
  const [hostname, setHostname] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [toRemove, setToRemove] = useState<DomainDto | null>(null);

  const svc = services.data?.find((s) => s.service === (service || services.data?.[0]?.service));
  const effectiveService = service || services.data?.[0]?.service || "";
  const effectivePort = port || String(svc?.ports[0] ?? "");

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = domainSchema.safeParse({ serviceName: effectiveService, containerPort: Number(effectivePort), hostname });
    if (!parsed.success) return setErrors(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message])));
    setErrors({});
    add.mutate(parsed.data, {
      onSuccess: (r) => {
        setHostname("");
        toast(r.proxyError ? `Saved, but the proxy wasn’t updated: ${r.proxyError}` : `${parsed.data.hostname} added`, r.proxyError ? "error" : "default");
      },
      onError: (err) => setErrors({ hostname: err.message }),
    });
  };

  return (
    <div className="max-w-[1040px]">
      <Section title="Add a domain" description="Routes HTTPS traffic for a hostname to a service port through Caddy. Certificates are issued automatically.">
        <form onSubmit={submit} className="grid items-start gap-4 sm:grid-cols-[1fr_140px_1.4fr_auto]" noValidate>
          <Field label="Service" error={errors.serviceName}>
            {(p) => (
              <select {...p} className={selectClass} value={effectiveService} onChange={(e) => (setService(e.target.value), setPort(""))}>
                {services.isPending && <option>Loading…</option>}
                {services.data?.map((s) => (
                  <option key={s.service} value={s.service}>
                    {s.service}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Port" error={errors.containerPort} hint={svc?.ports.length ? `from compose: ${svc.ports.join(", ")}` : "container port"}>
            {(p) => (
              <>
                <Input {...p} list="port-hints" inputMode="numeric" className="font-mono" value={effectivePort} onChange={(e) => setPort(e.target.value)} />
                <datalist id="port-hints">
                  {svc?.ports.map((x) => (
                    <option key={x} value={x} />
                  ))}
                </datalist>
              </>
            )}
          </Field>
          <Field label="Hostname" error={errors.hostname}>
            {(p) => <Input {...p} className="font-mono" value={hostname} onChange={(e) => setHostname(e.target.value)} placeholder="app.example.com" />}
          </Field>
          <div className="sm:pt-[26px]">
            <Button type="submit" variant="primary" icon="plus" loading={add.isPending} className="h-10">
              Add
            </Button>
          </div>
        </form>
        {data?.publicIp && (
          <p className="mt-3 text-[13px] text-muted">
            DNS: create an <span className="font-mono text-fg">A</span> record for the hostname pointing to{" "}
            <span className="font-mono text-fg">{data.publicIp}</span>.
          </p>
        )}
      </Section>

      <Section title="Domains">
        {isPending ? (
          <Skeleton className="h-32" />
        ) : !data?.domains.length ? (
          <EmptyState title="No domains yet. Add one above to expose a service over HTTPS." />
        ) : (
          <DomainTable domains={data.domains} onRemove={setToRemove} />
        )}
      </Section>

      <ConfirmDialog
        open={!!toRemove}
        onOpenChange={(o) => !o && setToRemove(null)}
        title={`Remove ${toRemove?.hostname}?`}
        description="The hostname stops routing to this project immediately."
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
    </div>
  );
}

function DomainTable({ domains, onRemove, showProject }: { domains: DomainDto[]; onRemove?: (d: DomainDto) => void; showProject?: boolean }) {
  return (
    <Table className="min-w-[860px]">
      <THead>
        <tr>
          <TH>Hostname</TH>
          {showProject && <TH>Project</TH>}
          <TH>Target</TH>
          <TH>DNS</TH>
          <TH>Certificate</TH>
          {onRemove && (
            <TH>
              <span className="sr-only">Actions</span>
            </TH>
          )}
        </tr>
      </THead>
      <TBody>
        {domains.map((d) => (
          <TR key={d.id}>
            <TD>
              <a href={d.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono">
                {d.hostname} <Icon name="external" size={11} />
              </a>
            </TD>
            {showProject && (
              <TD>
                <Link to={`/projects/${d.projectSlug}/domains`} className="text-fg">
                  {d.projectName}
                </Link>
              </TD>
            )}
            <TD className="font-mono text-muted">
              {d.serviceName}:{d.containerPort}
            </TD>
            <TD>
              <DnsCell d={d} />
            </TD>
            <TD>
              <CertBadge d={d} />
              {d.certExpiresAt && d.cert === "issued" && <div className="mt-0.5 font-mono text-[11px] text-muted">renews before {new Date(d.certExpiresAt).toLocaleDateString()}</div>}
            </TD>
            {onRemove && (
              <TD className="text-right">
                <Button size="sm" icon="trash" onClick={() => onRemove(d)}>
                  Remove
                </Button>
              </TD>
            )}
          </TR>
        ))}
      </TBody>
    </Table>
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
        {isPending ? (
          <Skeleton className="h-32" />
        ) : !data?.domains.length ? (
          <EmptyState title="No project domains yet." />
        ) : (
          <DomainTable domains={data.domains} showProject />
        )}
      </Section>
    </div>
  );
}
