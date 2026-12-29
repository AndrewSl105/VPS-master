import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { envGroupSchema } from "@panel/shared";
import type { ApiError } from "../../api/client";
import { useEnvGroup, useEnvGroupMutations, useEnvGroups } from "../../api/hooks";
import { formatRelative } from "../../lib/format";
import { Button } from "../../ui/Button";
import { CreateCard, LinkCard } from "../../ui/Card";
import { Section } from "../../ui/Controls";
import { Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Field, Input } from "../../ui/Input";
import { ConfirmDialog, Modal } from "../../ui/Modal";
import { useToast } from "../../ui/Toast";
import { NotFoundPage } from "../placeholder/PlaceholderPage";
import { useProjectContext } from "../projects/ProjectLayout";
import { EnvEditor } from "./EnvEditor";
import { EnvFileBar, EnvFileSetup, EnvFileStatus, useEnvFileList } from "./EnvFiles";
import { EnvHistory } from "./EnvHistory";

export function ProjectEnvironmentTab() {
  const { project } = useProjectContext();
  const [params, setParams] = useSearchParams();
  const [dirty, setDirty] = useState(false);
  const [next, setNext] = useState<string | null>(null); // file to open once unsaved changes are given up
  const list = useEnvFileList(project.id);
  const path = params.get("file") ?? "";
  const file = path ? list.files.find((f) => f.path === path) : undefined;
  const open = (p: string) => setParams(p ? { file: p } : {}, { replace: true });
  const scope = { kind: "project" as const, id: project.id, file: path || undefined };

  return (
    <>
      <Section
        title="Environment variables"
        description={
          path
            ? `Values of ${path}. Once the panel manages this file, it is written on each deploy.`
            : `Written to .env next to ${project.composePath} on each deploy. Project values override groups.`
        }
      >
        <EnvFileBar list={list} selected={path} onSelect={(p) => p !== path && (dirty ? setNext(p) : open(p))} />
        {!path ? (
          <EnvEditor scope={scope} projectSlug={project.slug} onDirtyChange={setDirty} />
        ) : !file ? (
          list.loading ? (
            <Skeleton className="h-72" />
          ) : (
            <p className="text-[13px] text-muted">{path} is not among the project’s env files.</p>
          )
        ) : file.managed ? (
          <>
            <EnvFileStatus projectId={project.id} file={file} dirty={dirty} onUnmanaged={() => open("")} />
            <EnvEditor scope={scope} projectSlug={project.slug} onDirtyChange={setDirty} />
          </>
        ) : (
          <EnvFileSetup key={path} projectId={project.id} file={file} />
        )}
      </Section>
      {(!path || file?.managed) && (
        <Section title="Version history" description="Every save is a version. Restore one to roll the variables back.">
          <EnvHistory key={path} scope={scope} projectSlug={project.slug} />
        </Section>
      )}
      <ConfirmDialog
        open={next !== null}
        onOpenChange={(o) => !o && setNext(null)}
        title="Discard unsaved changes?"
        description={`Your changes to ${path || ".env"} are not saved yet.`}
        confirmLabel="Discard"
        onConfirm={() => {
          open(next ?? "");
          setNext(null);
        }}
      />
    </>
  );
}

export function EnvGroupsPage() {
  const { data, isPending } = useEnvGroups();
  const [creating, setCreating] = useState(false);
  return (
    <>
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">Environment Groups</h1>
      <p className="mt-2 text-muted">Shared variables you can attach to several projects. Project variables win on conflicts.</p>
      <div className="mt-8 grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-6">
        {isPending
          ? Array.from({ length: 2 }, (_, i) => <Skeleton key={i} className="h-[140px]" />)
          : data?.map((g) => (
              <LinkCard key={g.id} to={`/env-groups/${g.id}`} className="flex flex-col gap-3 p-5">
                <div className="flex items-center gap-2 text-base font-semibold">
                  <Icon name="layers" /> {g.name}
                </div>
                {g.description && <p className="line-clamp-2 text-[13px] text-muted">{g.description}</p>}
                <div className="mt-auto border-t border-line-soft pt-3 font-mono text-[11px] text-muted">
                  {g.varCount} vars · {g.projects.length ? g.projects.map((p) => p.name).join(", ") : "not attached"} · {formatRelative(g.updatedAt)}
                </div>
              </LinkCard>
            ))}
        <CreateCard title="Create group" hint="e.g. shared SMTP or S3 credentials" onClick={() => setCreating(true)} className="min-h-[140px]" />
      </div>
      <CreateGroupDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}

function CreateGroupDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { create } = useEnvGroupMutations();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string>();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = envGroupSchema.safeParse({ name, description: description || undefined });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message);
    create.mutate(parsed.data, {
      onSuccess: (g) => navigate(`/env-groups/${g.id}`),
      onError: (e: ApiError) => setError(e.message),
    });
  };
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="New environment group">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Name" error={error}>
          {(p) => <Input {...p} value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="smtp" />}
        </Field>
        <Field label="Description (optional)">{(p) => <Input {...p} value={description} onChange={(e) => setDescription(e.target.value)} />}</Field>
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
            Create
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function EnvGroupPage() {
  const { groupId } = useParams();
  const { data: g, isPending, error } = useEnvGroup(groupId);
  const { remove, update } = useEnvGroupMutations();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const navigate = useNavigate();
  const { toast } = useToast();

  if (isPending) return <Skeleton className="h-64" />;
  if (error || !g) return <NotFoundPage />;
  const scope = { kind: "group" as const, id: g.id };

  return (
    <>
      <Link to="/env-groups" className="inline-flex items-center gap-1 text-[13px] text-muted no-underline hover:text-fg">
        <Icon name="chevronLeft" size={14} /> Environment Groups
      </Link>
      <div className="mt-3 flex flex-wrap items-start justify-between gap-4">
        <div>
          {editing ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                update.mutate({ id: g.id, name }, { onSuccess: () => setEditing(false), onError: (e) => toast(e.message, "error") });
              }}
            >
              <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus className="w-64" />
              <Button type="submit" variant="primary" loading={update.isPending}>
                Save
              </Button>
              <Button onClick={() => setEditing(false)}>Cancel</Button>
            </form>
          ) : (
            <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">{g.name}</h1>
          )}
          <p className="mt-2 text-[13px] text-muted">
            Used by:{" "}
            {g.projects.length
              ? g.projects.map((p, i) => (
                  <span key={p.id}>
                    {i > 0 && ", "}
                    <Link to={`/projects/${p.slug}/environment`} className="text-accent">
                      {p.name}
                    </Link>
                  </span>
                ))
              : "no projects yet (attach from a project’s Environment tab)"}
          </p>
        </div>
        <div className="flex gap-2">
          {!editing && (
            <Button
              onClick={() => {
                setName(g.name);
                setEditing(true);
              }}
            >
              Rename
            </Button>
          )}
          <Button variant="danger" icon="trash" onClick={() => setConfirmDelete(true)}>
            Delete
          </Button>
        </div>
      </div>
      <div className="mt-6">
        <Section title="Variables" description="Changes apply to attached projects on their next deploy.">
          <EnvEditor scope={scope} />
        </Section>
        <Section title="Version history">
          <EnvHistory scope={scope} />
        </Section>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete group ${g.name}?`}
        description={g.projects.length ? "Detach it from all projects first." : "Its variables and history are deleted."}
        confirmText={g.name}
        loading={remove.isPending}
        onConfirm={() =>
          remove.mutate(g.id, {
            onSuccess: () => {
              toast(`Group ${g.name} deleted`);
              navigate("/env-groups");
            },
            onError: (e) => {
              setConfirmDelete(false);
              toast(e.message, "error");
            },
          })
        }
      />
    </>
  );
}
