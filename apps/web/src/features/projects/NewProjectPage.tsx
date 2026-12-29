import { useServers } from "../../api/servers";
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import {
  createProjectSchema,
  looksSecret,
  parseDotenv,
  slugify,
  type AuthType,
  type ProjectDto,
  type TestConnectionResult,
} from "@panel/shared";
import type { ApiError } from "../../api/client";
import {
  useCreateProject,
  useDeploy,
  useGithubRepos,
  useGithubSettings,
  useSaveEnv,
  useTestConnection,
  useUpdateProject,
} from "../../api/hooks";
import { cn } from "../../lib/cn";
import { Button, buttonClass } from "../../ui/Button";
import { CopyField, Textarea } from "../../ui/Controls";
import { Callout } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Field, Input } from "../../ui/Input";
import { useToast } from "../../ui/Toast";

const STEPS = ["Repository", "Compose", "Environment"];

export function NewProjectPage() {
  const [step, setStep] = useState(0);
  const [project, setProject] = useState<ProjectDto | null>(null);

  return (
    <div className="max-w-[760px]">
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">New project</h1>
      <p className="mt-2 text-muted">Deploy a GitHub repository with docker compose.</p>

      <ol className="mt-8 grid grid-cols-3 border-strong" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li
            key={s}
            aria-current={i === step ? "step" : undefined}
            className={cn(
              "flex items-center gap-2.5 px-4 py-3 text-sm",
              i > 0 && "border-l border-line-soft",
              i === step ? "bg-fg text-bg" : i < step ? "text-fg" : "text-muted",
            )}
          >
            <span className="font-mono text-xs">{String(i + 1).padStart(2, "0")}</span>
            <span className="font-medium">{s}</span>
            {i < step && <Icon name="check" size={14} className="ml-auto" />}
          </li>
        ))}
      </ol>

      <div className="mt-8">
        {step === 0 && (
          <RepoStep
            onCreated={(p) => {
              setProject(p);
              setStep(1);
            }}
          />
        )}
        {step === 1 && project && <ComposeStep project={project} onBack={() => setStep(0)} onNext={(p) => (setProject(p), setStep(2))} />}
        {step === 2 && project && <EnvStep project={project} onBack={() => setStep(1)} />}
      </div>
    </div>
  );
}

function AuthOption({
  value,
  current,
  onSelect,
  title,
  description,
  disabled,
  badge,
}: {
  value: AuthType;
  current: AuthType;
  onSelect: (v: AuthType) => void;
  title: string;
  description: ReactNode;
  disabled?: boolean;
  badge?: string;
}) {
  const active = value === current;
  return (
    <label
      className={cn(
        "flex cursor-pointer gap-3 border p-4 transition-colors",
        active ? "border-fg bg-subtle" : "border-line-soft hover:border-[#c4c4c4]",
        disabled && "cursor-not-allowed opacity-50",
      )}
    >
      <input
        type="radio"
        name="auth"
        className="mt-1 accent-[var(--fg)]"
        checked={active}
        disabled={disabled}
        onChange={() => onSelect(value)}
      />
      <span>
        <span className="flex items-center gap-2 font-medium">
          {title}
          {badge && <span className="rounded-xs bg-accent-soft px-1.5 py-px text-[11px] text-accent">{badge}</span>}
        </span>
        <span className="mt-0.5 block text-[13px] text-muted">{description}</span>
      </span>
    </label>
  );
}

function RepoStep({ onCreated }: { onCreated: (p: ProjectDto) => void }) {
  const gh = useGithubSettings();
  const connected = !!gh.data?.connected;
  const [authType, setAuthType] = useState<AuthType>("deploy_key");
  const repos = useGithubRepos(connected && authType === "github_token");
  const [repoUrl, setRepoUrl] = useState("");
  const [branch, setBranch] = useState("main");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const create = useCreateProject();
  const servers = useServers();
  const ready = (servers.data ?? []).filter((x) => x.transport === "local" || (!!x.dockerVersion && x.status !== "onboarding"));
  // The URL holds the choice, so the header and menu follow it.
  const [params, setParams] = useSearchParams();
  const serverId = params.get("server") ?? "local";
  const picked = servers.data?.find((x) => x.id === serverId);
  const serverError = !servers.data || picked?.transport === "local" || picked?.status === "online" ? undefined : picked ? `${picked.name} is not online. Pick another server.` : "This server no longer exists. Pick another one.";

  const repoName = /([^/:]+?)(?:\.git)?\/?$/.exec(repoUrl.trim())?.[1] ?? "";
  const effectiveName = nameTouched ? name : repoName;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = createProjectSchema.safeParse({ name: effectiveName, repoUrl, branch, authType, serverId });
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message])));
      return;
    }
    setErrors({});
    create.mutate(parsed.data, {
      onSuccess: onCreated,
      onError: (err: ApiError) => setErrors({ form: err.message }),
    });
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-6" noValidate>
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-3 text-[13px] font-medium">Access</legend>
        <AuthOption
          value="deploy_key"
          current={authType}
          onSelect={setAuthType}
          title="Deploy key"
          badge="Recommended"
          description="The panel generates an SSH key; you add it to this one repository on GitHub. Read-only, per repo."
        />
        <AuthOption
          value="github_token"
          current={authType}
          onSelect={setAuthType}
          disabled={!connected}
          title="GitHub token"
          description={
            connected ? (
              <>Uses the token of @{gh.data?.login}. Pick from your repositories.</>
            ) : (
              <>
                Add a fine-grained token in{" "}
                <Link to="/settings/github" className="text-accent">
                  Settings → GitHub
                </Link>{" "}
                first.
              </>
            )
          }
        />
        <AuthOption value="public" current={authType} onSelect={setAuthType} title="Public repository" description="No credentials needed." />
      </fieldset>

      {authType === "github_token" && connected && (
        <Field label="Repository" hint={repos.isPending ? "Loading repositories…" : `${repos.data?.length ?? 0} repositories`}>
          {(p) => (
            <select
              {...p}
              className="h-10 w-full rounded-xs border border-line-soft bg-bg px-3 text-sm focus:border-accent focus:outline-none"
              value={repoUrl}
              onChange={(e) => {
                setRepoUrl(e.target.value);
                const r = repos.data?.find((x) => x.cloneUrl === e.target.value);
                if (r) setBranch(r.defaultBranch);
              }}
            >
              <option value="">Select a repository…</option>
              {repos.data?.map((r) => (
                <option key={r.fullName} value={r.cloneUrl}>
                  {r.fullName} {r.private ? "(private)" : ""}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}

      {authType !== "github_token" && (
        <Field
          label="Repository URL"
          error={errors.repoUrl}
          hint={authType === "deploy_key" ? "e.g. git@github.com:owner/repo.git or https://github.com/owner/repo" : "e.g. https://github.com/owner/repo"}
        >
          {(p) => <Input {...p} className="font-mono" value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} placeholder="https://github.com/owner/repo" autoFocus />}
        </Field>
      )}

      <div className="grid gap-6 sm:grid-cols-2">
        <Field label="Branch" error={errors.branch}>
          {(p) => <Input {...p} className="font-mono" value={branch} onChange={(e) => setBranch(e.target.value)} />}
        </Field>
        <Field label="Project name" error={errors.name} hint={effectiveName ? `Compose project: ${slugify(effectiveName)}` : undefined}>
          {(p) => (
            <Input
              {...p}
              value={effectiveName}
              onChange={(e) => {
                setNameTouched(true);
                setName(e.target.value);
              }}
            />
          )}
        </Field>
      </div>

      {(ready.length > 1 || serverError) && (
        <Field label="Server" error={serverError} hint="Where the project is built and runs. Offline servers can't be picked.">
          {(p) => (
            <select
              {...p}
              className="h-10 w-full rounded-xs border border-line-soft bg-bg px-3 text-sm focus:border-accent focus:outline-none"
              value={serverId}
              onChange={(e) => setParams({ server: e.target.value }, { replace: true })}
            >
              {!ready.some((x) => x.id === serverId) && <option value={serverId}>{picked?.name ?? "Select a server…"}</option>}
              {ready.map((x) => (
                <option key={x.id} value={x.id} disabled={x.status !== "online"}>
                  {x.name} {x.transport === "local" ? "(this server)" : `(${x.publicIpv4 ?? x.host})`} {x.status === "online" ? "● online" : `○ ${x.status}`}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}

      {errors.form && (
        <Callout tone="warn">
          <Icon name="alert" className="mt-0.5 shrink-0" /> {errors.form}
        </Callout>
      )}

      <div className="flex justify-end gap-2 border-t border-line-soft pt-5">
        <Link to={params.get("server") ? `/servers/${encodeURIComponent(serverId)}` : "/"} className={buttonClass("secondary")}>
          Cancel
        </Link>
        <Button type="submit" variant="primary" loading={create.isPending} disabled={!!serverError}>
          Continue
        </Button>
      </div>
    </form>
  );
}

function ComposeStep({ project, onBack, onNext }: { project: ProjectDto; onBack: () => void; onNext: (p: ProjectDto) => void }) {
  const [composePath, setComposePath] = useState(project.composePath);
  const [rootDir, setRootDir] = useState(project.rootDir);
  const [result, setResult] = useState<TestConnectionResult | null>(null);
  const update = useUpdateProject(project.id);
  const test = useTestConnection(project.id);
  const busy = update.isPending || test.isPending;

  const runTest = async () => {
    setResult(null);
    try {
      const p = await update.mutateAsync({ composePath, rootDir });
      const r = await test.mutateAsync();
      setResult(r);
      return { p, r };
    } catch (err) {
      setResult({ ok: false, message: (err as ApiError).message });
      return null;
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {project.authType === "deploy_key" && project.deployKeyPublic && (
        <div className="flex flex-col gap-3 border-strong p-5">
          <div className="flex items-center gap-2 font-medium">
            <Icon name="key" /> Add this deploy key to GitHub
          </div>
          <ol className="list-decimal space-y-1 pl-5 text-[13px] text-muted">
            <li>
              Open{" "}
              {project.repoWebUrl ? (
                <a href={`${project.repoWebUrl}/settings/keys/new`} target="_blank" rel="noreferrer" className="text-accent">
                  the repository → Settings → Deploy keys → Add deploy key
                </a>
              ) : (
                "the repository → Settings → Deploy keys → Add deploy key"
              )}
              .
            </li>
            <li>Title: “VPS master”. Paste the key below. Leave “Allow write access” unchecked.</li>
          </ol>
          <CopyField value={project.deployKeyPublic} label="Public key" multiline />
        </div>
      )}

      <div className="grid gap-6 sm:grid-cols-2">
        <Field label="Root directory" hint="Folder inside the repo; “.” for the root">
          {(p) => <Input {...p} className="font-mono" value={rootDir} onChange={(e) => setRootDir(e.target.value)} />}
        </Field>
        <Field label="Compose file" hint="Relative to the root directory">
          {(p) => <Input {...p} className="font-mono" value={composePath} onChange={(e) => setComposePath(e.target.value)} />}
        </Field>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button icon="refresh" loading={busy} onClick={runTest}>
          Test connection
        </Button>
        <span className="text-[13px] text-muted">Runs git ls-remote and checks the compose file exists on {project.branch}.</span>
      </div>

      {result && (
        <div className={cn("border p-4 text-sm", result.ok ? "border-live-fg/40 bg-live-bg text-live-fg" : "border-failed-fg/40 bg-failed-bg text-failed-fg")} role="status">
          <div className="flex items-start gap-2">
            <Icon name={result.ok ? "check" : "x"} className="mt-0.5 shrink-0" />
            <span>{result.message}</span>
          </div>
          {result.composeServices && (
            <div className="mt-2 font-mono text-xs text-fg">services: {result.composeServices.join(", ") || "—"}</div>
          )}
        </div>
      )}

      <div className="flex justify-between gap-2 border-t border-line-soft pt-5">
        <Button onClick={onBack} icon="chevronLeft">
          Back
        </Button>
        <Button
          variant="primary"
          loading={busy}
          onClick={async () => {
            if (result?.ok) return onNext(project);
            const r = await runTest();
            if (r?.r.ok) onNext(r.p);
          }}
        >
          {result?.ok ? "Continue" : "Test & continue"}
        </Button>
      </div>
    </div>
  );
}

function EnvStep({ project, onBack }: { project: ProjectDto; onBack: () => void }) {
  const [text, setText] = useState("");
  const parsed = useMemo(() => parseDotenv(text), [text]);
  const saveEnv = useSaveEnv(project.id);
  const deploy = useDeploy();
  const navigate = useNavigate();
  const { toast } = useToast();
  const hasErrors = parsed.errors.length > 0;

  const go = async () => {
    try {
      if (parsed.entries.length) {
        await saveEnv.mutateAsync({ vars: parsed.entries.map((e) => ({ key: e.key, value: e.value, isSecret: looksSecret(e.key) })) });
      }
      const dep = await deploy.mutateAsync({ projectId: project.id, mode: "latest" });
      navigate(`/projects/${project.slug}/deploys/${dep.id}`);
    } catch (err) {
      toast((err as ApiError).message, "error");
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Field
        label="Environment variables (optional)"
        hint="Paste the contents of a .env file. Variables that look like secrets are masked; you can change this later."
      >
        {(p) => (
          <Textarea
            {...p}
            rows={12}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={"DATABASE_URL=postgres://…\nNODE_ENV=production"}
            spellCheck={false}
          />
        )}
      </Field>
      <div className="font-mono text-xs text-muted">
        {parsed.entries.length} variable(s) · {parsed.entries.filter((e) => looksSecret(e.key)).length} secret
        {parsed.duplicates.length > 0 && <span className="text-building-fg"> · duplicate keys: {parsed.duplicates.join(", ")} (last wins)</span>}
      </div>
      {hasErrors && (
        <Callout tone="warn">
          <Icon name="alert" className="mt-0.5 shrink-0" />
          <span>{parsed.errors.map((e) => `Line ${e.line}: ${e.message}`).join(" · ")}</span>
        </Callout>
      )}
      <div className="flex justify-between gap-2 border-t border-line-soft pt-5">
        <Button onClick={onBack} icon="chevronLeft">
          Back
        </Button>
        <Button variant="primary" icon="rocket" disabled={hasErrors} loading={saveEnv.isPending || deploy.isPending} onClick={go}>
          Create & Deploy
        </Button>
      </div>
    </div>
  );
}
