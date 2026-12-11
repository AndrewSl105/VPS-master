import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createApiTokenSchema, type ApiTokenDto, type ApiTokenScope } from "@panel/shared";
import { api, type ApiError } from "../../api/client";
import { cn } from "../../lib/cn";
import { formatRelative } from "../../lib/format";
import { Badge, type BadgeTone } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { CopyField, Section } from "../../ui/Controls";
import { EmptyState, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Field, Input } from "../../ui/Input";
import { ConfirmDialog, Modal } from "../../ui/Modal";
import { useToast } from "../../ui/Toast";

const SCOPES: { value: ApiTokenScope; label: string; tone: BadgeTone; description: string }[] = [
  { value: "read", label: "Read", tone: "neutral", description: "Projects, deploy logs, containers, logs, metrics, variable names. Changes nothing." },
  { value: "deploy", label: "Deploy", tone: "building", description: "Read + deploy, roll back, cancel, start/stop/restart projects and containers." },
  { value: "admin", label: "Admin", tone: "failed", description: "Deploy + edit environment variables, manage domains and the proxy, run cleanup." },
];

const TOOLS: { name: string; scope: ApiTokenScope }[] = [
  { name: "list_projects", scope: "read" },
  { name: "get_project", scope: "read" },
  { name: "list_servers", scope: "read" },
  { name: "get_server", scope: "read" },
  { name: "list_deployments", scope: "read" },
  { name: "get_deployment_log", scope: "read" },
  { name: "list_containers", scope: "read" },
  { name: "get_container_logs", scope: "read" },
  { name: "get_server_status", scope: "read" },
  { name: "list_env_vars", scope: "read" },
  { name: "cleanup_dry_run", scope: "read" },
  { name: "list_domains", scope: "read" },
  { name: "list_compose_services", scope: "read" },
  { name: "check_domain_dns", scope: "read" },
  { name: "deploy_project", scope: "deploy" },
  { name: "rollback_project", scope: "deploy" },
  { name: "cancel_deployment", scope: "deploy" },
  { name: "project_action", scope: "deploy" },
  { name: "container_action", scope: "deploy" },
  { name: "set_env_vars", scope: "admin" },
  { name: "run_cleanup", scope: "admin" },
  { name: "add_domain", scope: "admin" },
  { name: "update_domain", scope: "admin" },
  { name: "remove_domain", scope: "admin" },
  { name: "sync_proxy", scope: "admin" },
  { name: "server_action", scope: "admin" },
  { name: "create_server_join_token", scope: "admin" },
];

export function ApiPage() {
  const qc = useQueryClient();
  const tokens = useQuery({ queryKey: ["tokens"], queryFn: () => api<ApiTokenDto[]>("/tokens") });
  const revoke = useMutation<unknown, ApiError, string>({
    mutationFn: (id) => api(`/tokens/${id}`, { method: "DELETE" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["tokens"] }),
  });
  const { toast } = useToast();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const [toRevoke, setToRevoke] = useState<ApiTokenDto | null>(null);
  const endpoint = `${location.origin}/mcp`;
  const tokenText = created ?? "<YOUR_TOKEN>";

  return (
    <div className="max-w-[860px]">
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">API &amp; MCP</h1>
      <p className="mt-2 text-muted">
        Let AI assistants (Claude Code, Claude Desktop, other MCP clients) operate this panel: list projects, deploy, read logs, roll back.
      </p>

      <Section
        title="Tokens"
        className="mt-8"
        description="Each token has a scope. Calls are recorded in the audit log under the token’s name."
        aside={
          <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
            New token
          </Button>
        }
      >
        {tokens.isPending ? (
          <Skeleton className="h-24" />
        ) : !tokens.data?.length ? (
          <EmptyState title="No tokens yet. Create one to connect an MCP client." />
        ) : (
          <ul className="divide-y divide-line-soft border-strong">
            {tokens.data.map((t) => {
              const s = SCOPES.find((x) => x.value === t.scope)!;
              const expired = t.expiresAt && Date.parse(t.expiresAt) < Date.now();
              return (
                <li key={t.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px]">
                  <span className="font-medium">{t.name}</span>
                  <Badge tone={s.tone} icon={null}>
                    {s.label}
                  </Badge>
                  <span className="font-mono text-xs text-muted">{t.prefix}…</span>
                  <span className="flex-1" />
                  <span className={cn("font-mono text-xs", expired ? "text-danger" : "text-muted")}>
                    {t.lastUsedAt ? `used ${formatRelative(t.lastUsedAt)}` : "never used"}
                    {t.expiresAt && ` · ${expired ? "expired" : `expires ${new Date(t.expiresAt).toLocaleDateString()}`}`}
                  </span>
                  <Button size="sm" icon="trash" onClick={() => setToRevoke(t)}>
                    Revoke
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <Section title="Connect a client" description="Streamable HTTP transport with a bearer token.">
        <div className="flex flex-col gap-5">
          <Field label="MCP endpoint">{() => <CopyField value={endpoint} label="MCP endpoint" />}</Field>
          <Field label="Claude Code" hint="Run in a terminal on your computer.">
            {() => <CopyField multiline label="Claude Code command" value={`claude mcp add --transport http vpsmaster ${endpoint} --header "Authorization: Bearer ${tokenText}"`} />}
          </Field>
          <Field label="JSON config (Claude Desktop via mcp-remote, Cursor, others)">
            {() => (
              <CopyField
                multiline
                label="MCP JSON config"
                value={JSON.stringify(
                  { mcpServers: { vpsmaster: { command: "npx", args: ["-y", "mcp-remote", endpoint, "--header", `Authorization: Bearer ${tokenText}`] } } },
                  null,
                  2,
                )}
              />
            )}
          </Field>
        </div>
      </Section>

      <Section title="Tools" description="What a client can do, by token scope. Secret values are never returned.">
        <div className="grid gap-4 sm:grid-cols-3">
          {SCOPES.map((s) => (
            <div key={s.value} className="border-strong p-4">
              <Badge tone={s.tone} icon={null}>
                {s.label}
              </Badge>
              <p className="mt-2 text-xs text-muted">{s.description}</p>
              <ul className="mt-3 space-y-1 font-mono text-xs">
                {TOOLS.filter((t) => t.scope === s.value).map((t) => (
                  <li key={t.name}>{t.name}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </Section>

      <CreateTokenDialog open={creating} onOpenChange={setCreating} onCreated={(t) => (setCreating(false), setCreated(t))} />

      <Modal open={!!created} onOpenChange={(o) => !o && setCreated(null)} title="Copy your token now" description="It won’t be shown again. The setup commands on this page now include it until you close this.">
        {created && <CopyField value={created} label="Token" multiline />}
        <div className="mt-4 flex items-center gap-2 text-[13px] text-muted">
          <Icon name="shield" size={14} /> Treat it like a password: anyone with it can operate this panel within its scope.
        </div>
        <div className="mt-4 flex justify-end">
          <Button variant="primary" onClick={() => setCreated(null)}>
            Done
          </Button>
        </div>
      </Modal>

      <ConfirmDialog
        open={!!toRevoke}
        onOpenChange={(o) => !o && setToRevoke(null)}
        title={`Revoke "${toRevoke?.name}"?`}
        description="Clients using it stop working immediately."
        confirmLabel="Revoke"
        loading={revoke.isPending}
        onConfirm={() => toRevoke && revoke.mutate(toRevoke.id, { onSuccess: () => (toast("Token revoked"), setToRevoke(null)) })}
      />
    </div>
  );
}

function CreateTokenDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: (token: string) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<ApiTokenScope>("read");
  const [expires, setExpires] = useState("90");
  const [error, setError] = useState<string>();
  const create = useMutation<{ token: string }, ApiError, unknown>({
    mutationFn: (body) => api("/tokens", { method: "POST", body }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["tokens"] }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = createApiTokenSchema.safeParse({ name, scope, expiresInDays: expires ? Number(expires) : null });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message);
    create.mutate(parsed.data, { onSuccess: (r) => (setName(""), setError(undefined), onCreated(r.token)), onError: (err) => setError(err.message) });
  };
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="New API token">
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <Field label="Name" error={error} hint="Where it’s used, e.g. “Claude Code on laptop”">
          {(p) => <Input {...p} value={name} onChange={(e) => setName(e.target.value)} autoFocus />}
        </Field>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1.5 text-[13px] font-medium">Scope</legend>
          {SCOPES.map((s) => (
            <label key={s.value} className={cn("flex cursor-pointer gap-3 border-[1.5px] p-3", scope === s.value ? "border-line bg-subtle" : "border-line-soft")}>
              <input type="radio" name="scope" className="mt-0.5 accent-[var(--fg)]" checked={scope === s.value} onChange={() => setScope(s.value)} />
              <span>
                <span className="text-sm font-medium">{s.label}</span>
                <span className="block text-xs text-muted">{s.description}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <Field label="Expires" hint="Days; leave empty for no expiry">
          {(p) => <Input {...p} inputMode="numeric" className="w-28 font-mono" value={expires} onChange={(e) => setExpires(e.target.value.replace(/\D/g, ""))} />}
        </Field>
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
            Create token
          </Button>
        </div>
      </form>
    </Modal>
  );
}
