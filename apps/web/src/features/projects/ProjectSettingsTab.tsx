import { useState, type ChangeEvent, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { updateProjectSchema } from "@panel/shared";
import { api, type ApiError } from "../../api/client";
import { useDeleteProject, useProjectCleanup, useUpdateProject } from "../../api/hooks";
import { Button } from "../../ui/Button";
import { CopyField, Section, SecretField, Switch } from "../../ui/Controls";
import { Field, Input } from "../../ui/Input";
import { Modal } from "../../ui/Modal";
import { useToast } from "../../ui/Toast";
import { useProjectContext } from "./ProjectLayout";

export function ProjectSettingsTab() {
  const { project } = useProjectContext();
  const update = useUpdateProject(project.id);
  const { toast } = useToast();
  const [form, setForm] = useState({
    name: project.name,
    branch: project.branch,
    rootDir: project.rootDir,
    composePath: project.composePath,
    healthTimeoutSec: String(project.healthTimeoutSec),
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [deleteOpen, setDeleteOpen] = useState(false);
  const webhookUrl = `${location.origin}/api/webhooks/github/${project.id}`;

  const save = (e: FormEvent) => {
    e.preventDefault();
    const parsed = updateProjectSchema.safeParse({ ...form, healthTimeoutSec: Number(form.healthTimeoutSec) });
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message])));
      return;
    }
    setErrors({});
    update.mutate(parsed.data, {
      onSuccess: () => toast("Settings saved. They apply to the next deploy."),
      onError: (err) => toast(err.message, "error"),
    });
  };
  const set = (k: keyof typeof form) => (e: ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <div className="max-w-[760px]">
      <Section title="General">
        <form onSubmit={save} className="flex flex-col gap-5" noValidate>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label="Name" error={errors.name}>
              {(p) => <Input {...p} value={form.name} onChange={set("name")} />}
            </Field>
            <Field label="Branch" error={errors.branch}>
              {(p) => <Input {...p} className="font-mono" value={form.branch} onChange={set("branch")} />}
            </Field>
            <Field label="Root directory" error={errors.rootDir}>
              {(p) => <Input {...p} className="font-mono" value={form.rootDir} onChange={set("rootDir")} />}
            </Field>
            <Field label="Compose file" error={errors.composePath}>
              {(p) => <Input {...p} className="font-mono" value={form.composePath} onChange={set("composePath")} />}
            </Field>
            <Field label="Health check timeout (seconds)" error={errors.healthTimeoutSec} hint="How long to wait for services to become healthy">
              {(p) => <Input {...p} type="number" min={10} max={1800} className="font-mono" value={form.healthTimeoutSec} onChange={set("healthTimeoutSec")} />}
            </Field>
            <Field label="Compose project" hint="Fixed: used as docker compose -p">
              {(p) => <Input {...p} className="font-mono" value={project.slug} readOnly disabled />}
            </Field>
          </div>
          <div className="flex items-center justify-between gap-4 border border-line-soft px-4 py-3">
            <div>
              <div className="text-sm font-medium">Cancel queued deploys on new trigger</div>
              <div className="text-[13px] text-muted">When a deploy is already waiting, a new one replaces it.</div>
            </div>
            <Switch
              label="Cancel queued deploys on new trigger"
              checked={project.cancelQueuedOnNewTrigger}
              onChange={(v) => update.mutate({ cancelQueuedOnNewTrigger: v })}
            />
          </div>
          <div className="flex justify-end">
            <Button type="submit" variant="primary" loading={update.isPending}>
              Save changes
            </Button>
          </div>
        </form>
      </Section>

      {project.authType === "deploy_key" && project.deployKeyPublic && (
        <Section title="Deploy key" description="Read-only SSH key for this repository. Add it under the repo’s Settings → Deploy keys.">
          <CopyField value={project.deployKeyPublic} label="Public key" multiline />
        </Section>
      )}

      <Section
        title="Auto-deploy"
        description="Deploy automatically when commits are pushed to the selected branch."
        aside={
          <Switch
            label="Auto-deploy on push"
            checked={project.autoDeploy}
            onChange={(v) =>
              update.mutate({ autoDeploy: v }, { onSuccess: () => toast(v ? "Auto-deploy enabled" : "Auto-deploy disabled") })
            }
          />
        }
      >
        <div className="flex flex-col gap-4">
          <ol className="list-decimal space-y-1 pl-5 text-[13px] text-muted">
            <li>
              In GitHub open{" "}
              {project.repoWebUrl ? (
                <a className="text-accent" href={`${project.repoWebUrl}/settings/hooks/new`} target="_blank" rel="noreferrer">
                  Settings → Webhooks → Add webhook
                </a>
              ) : (
                "Settings → Webhooks → Add webhook"
              )}
              .
            </li>
            <li>
              Payload URL and Secret from below. Content type: <span className="font-mono text-fg">application/json</span>. Events: “Just the push event”.
            </li>
            <li>Turn on the switch above. Only pushes to <span className="font-mono text-fg">{project.branch}</span> deploy.</li>
          </ol>
          <Field label="Payload URL">{() => <CopyField value={webhookUrl} label="Webhook URL" />}</Field>
          <Field label="Secret">
            {() => (
              <SecretField
                label="Webhook secret"
                reveal={async () => (await api<{ secret: string | null }>(`/projects/${project.id}/webhook-secret/reveal`, { method: "POST" })).secret}
              />
            )}
          </Field>
        </div>
      </Section>

      <SnapshotSetting projectId={project.id} />

      <Section title="Danger zone">
        <div className="flex flex-wrap items-center justify-between gap-4 border-[1.5px] border-danger/40 px-4 py-4">
          <div>
            <div className="text-sm font-medium">Delete project</div>
            <div className="text-[13px] text-muted">Stops and removes its containers and the cached repository. Optionally volumes and images.</div>
          </div>
          <Button variant="danger" icon="trash" onClick={() => setDeleteOpen(true)}>
            Delete project
          </Button>
        </div>
      </Section>

      <DeleteProjectDialog open={deleteOpen} onOpenChange={setDeleteOpen} />
    </div>
  );
}

function SnapshotSetting({ projectId }: { projectId: string }) {
  const { query, save } = useProjectCleanup(projectId);
  const { toast } = useToast();
  const [value, setValue] = useState<string | null>(null);
  const current = query.data?.keepSnapshots ?? null;
  const shown = value ?? (current === null ? "" : String(current));
  return (
    <Section title="Rollback snapshots" description={`How many snapshot images to keep for rollback. Empty = global policy (${query.data?.globalKeepSnapshots ?? "off"}).`}>
      <form
        className="flex items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const n = shown.trim() === "" ? null : Number(shown);
          if (n !== null && (!Number.isInteger(n) || n < 1 || n > 100)) return toast("Enter 1–100, or leave empty", "error");
          save.mutate(n, { onSuccess: () => (setValue(null), toast("Snapshot retention saved")), onError: (err) => toast(err.message, "error") });
        }}
      >
        <Field label="Keep newest">
          {(p) => <Input {...p} inputMode="numeric" className="w-28 font-mono" value={shown} placeholder={String(query.data?.globalKeepSnapshots ?? "")} onChange={(e) => setValue(e.target.value)} />}
        </Field>
        <Button type="submit" loading={save.isPending} disabled={value === null}>
          Save
        </Button>
      </form>
    </Section>
  );
}

function DeleteProjectDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { project } = useProjectContext();
  const del = useDeleteProject(project.id);
  const navigate = useNavigate();
  const { toast } = useToast();
  const [typed, setTyped] = useState("");
  const [removeVolumes, setRemoveVolumes] = useState(false);
  const [removeImages, setRemoveImages] = useState(true);

  return (
    <Modal
      open={open}
      onOpenChange={(o) => {
        if (!o) setTyped("");
        onOpenChange(o);
      }}
      title={`Delete ${project.name}?`}
      description="This cannot be undone."
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            variant="danger"
            disabled={typed !== project.name}
            loading={del.isPending}
            onClick={() =>
              del.mutate(
                { confirmName: typed, removeVolumes, removeImages },
                {
                  onSuccess: (r) => {
                    if (r.warnings?.length) toast(`${project.name} deleted from the panel. ${r.warnings.join(" ")}`, "error");
                    else toast(`${project.name} deleted`);
                    navigate("/");
                  },
                  onError: (e: ApiError) => toast(e.message, "error"),
                },
              )
            }
          >
            Delete project
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 text-[13px]">
        <label className="flex items-start gap-2.5">
          <input type="checkbox" className="mt-0.5 accent-[var(--danger)]" checked={removeVolumes} onChange={(e) => setRemoveVolumes(e.target.checked)} />
          <span>
            <span className="font-medium">Delete volumes</span> — permanently removes data stored in this project’s named volumes (databases!).
          </span>
        </label>
        <label className="flex items-start gap-2.5">
          <input type="checkbox" className="mt-0.5 accent-[var(--fg)]" checked={removeImages} onChange={(e) => setRemoveImages(e.target.checked)} />
          <span>
            <span className="font-medium">Delete images</span> — built images and rollback snapshots (<span className="font-mono">{project.slug}-*</span>).
          </span>
        </label>
        <label className="flex flex-col gap-1.5">
          <span>
            Type <span className="font-mono font-medium">{project.name}</span> to confirm
          </span>
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </label>
      </div>
    </Modal>
  );
}
