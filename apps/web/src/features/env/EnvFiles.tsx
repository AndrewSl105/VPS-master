import { useState } from "react";
import type { EnvFileDto, EnvFileImportResult } from "@panel/shared";
import type { ApiError } from "../../api/client";
import { useEnvFileActions, useEnvFiles, useEnvFilesScan } from "../../api/hooks";
import { cn } from "../../lib/cn";
import { Button } from "../../ui/Button";
import { KebabMenu } from "../../ui/Controls";
import { Callout } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { ConfirmDialog, Modal } from "../../ui/Modal";
import { useToast } from "../../ui/Toast";

/** Managed files right away; the full list once the server answers. */
export function useEnvFileList(projectId: string) {
  const managed = useEnvFiles(projectId);
  const scan = useEnvFilesScan(projectId);
  return {
    files: (scan.error ? undefined : scan.data) ?? managed.data ?? [],
    loading: scan.isPending,
    checking: scan.isFetching,
    error: scan.error?.message ?? null,
    refresh: () => void scan.refetch(),
  };
}

const HINT: Record<EnvFileDto["state"], string | null> = {
  changed: "changed on server",
  missing: "not on server",
  present: null,
  unknown: null,
};

export function EnvFileBar({ list, selected, onSelect }: { list: ReturnType<typeof useEnvFileList>; selected: string; onSelect: (path: string) => void }) {
  const item = (path: string, label: string, hint: string | null, warn = false) => (
    <button
      key={path}
      type="button"
      aria-pressed={selected === path}
      onClick={() => onSelect(path)}
      className={cn(
        "inline-flex min-h-8 cursor-pointer items-center gap-2 border px-3 py-1 text-left font-mono text-[12.5px]",
        selected === path ? "border-fg bg-fg text-bg" : "border-line-soft bg-bg hover:bg-hover",
      )}
    >
      <span className="break-all">{label}</span>
      {hint && (
        <span className={cn("inline-flex items-center gap-1 font-sans text-xs", selected !== path && (warn ? "text-building-fg" : "text-muted"))}>
          {warn && <Icon name="alert" size={12} />}
          {hint}
        </span>
      )}
    </button>
  );
  return (
    <div className="mb-5">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Env files">
        {item("", ".env", null)}
        {list.files.map((f) =>
          item(f.path, f.path, f.managed ? HINT[f.state] : f.state === "missing" ? "not on server" : "not imported", f.managed && f.state === "changed"),
        )}
        <Button size="sm" variant="ghost" icon="refresh" loading={list.checking} onClick={list.refresh}>
          {list.loading ? "Looking for env files" : "Check server"}
        </Button>
      </div>
      {list.error && <p className="mt-2 text-xs text-muted">Could not list the project’s other env files: {list.error}.</p>}
    </div>
  );
}

/** A file the panel doesn't manage yet. */
export function EnvFileSetup({ projectId, file }: { projectId: string; file: EnvFileDto }) {
  const { create } = useEnvFileActions(projectId);
  const [importing, setImporting] = useState(false);
  const { toast } = useToast();
  const missing = file.state === "missing";
  return (
    <div className="border-[1.5px] border-dashed border-line-soft px-6 py-10">
      <p className="font-medium">
        {missing ? "This file is not on the server" : "This file is on the server, but the panel does not manage it"}
      </p>
      <p className="mt-1 max-w-2xl text-[13px] text-muted">
        {file.services.length > 0 && `Used by ${[...new Set(file.services)].join(", ")}${file.required ? "" : " (optional)"}. `}
        {file.blocked
          ? `${file.blocked}.`
          : missing
            ? "Create it here, add its variables, and the next deploy writes it."
            : "Deploys leave it as it is. Import it to see and edit its variables here."}
      </p>
      {!file.blocked && (
        <Button
          className="mt-4"
          variant="primary"
          icon={missing ? "plus" : "download"}
          loading={create.isPending}
          onClick={() => (missing ? create.mutate(file.path, { onError: (e: ApiError) => toast(e.message, "error") }) : setImporting(true))}
        >
          {missing ? "Create file" : "Import file"}
        </Button>
      )}
      <ImportDialog projectId={projectId} file={file} open={importing} onClose={() => setImporting(false)} />
    </div>
  );
}

/** Actions of a managed file, and the warning when it was edited on the server. */
export function EnvFileStatus({ projectId, file, dirty, onUnmanaged }: { projectId: string; file: EnvFileDto; dirty: boolean; onUnmanaged: () => void }) {
  const { overwrite, unmanage } = useEnvFileActions(projectId);
  const [dialog, setDialog] = useState<null | "import" | "overwrite" | "unmanage">(null);
  const { toast } = useToast();
  const close = () => setDialog(null);
  const fail = (e: ApiError) => {
    close();
    toast(e.message, "error");
  };
  const changed = file.state === "changed";
  return (
    <div className="mb-4">
      {changed ? (
        <Callout tone="warn">
          <Icon name="alert" className="mt-0.5 shrink-0" />
          <div>
            <p>This file was changed on the server after the panel last read or wrote it. Deploys stop until you choose which version to keep.</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" disabled={dirty} onClick={() => setDialog("import")}>
                Import the server’s version
              </Button>
              <Button size="sm" onClick={() => setDialog("overwrite")}>
                Keep the panel’s version
              </Button>
            </div>
            {dirty && <p className="mt-2">Save or discard your changes before importing.</p>}
          </div>
        </Callout>
      ) : (
        <div className="flex items-center justify-between gap-3 text-[13px] text-muted">
          <span>
            {file.state === "missing" ? "Not on the server yet: the next deploy writes it." : "Managed by the panel. Edit it here, not on the server."}
          </span>
          <KebabMenu
            label={`Actions for ${file.path}`}
            actions={[
              { label: "Import again", icon: "download", onSelect: () => setDialog("import"), disabled: dirty || file.state === "missing" },
              { label: "Stop managing", icon: "x", danger: true, onSelect: () => setDialog("unmanage"), separatorBefore: true },
            ]}
          />
        </div>
      )}
      <ImportDialog projectId={projectId} file={file} open={dialog === "import"} onClose={close} />
      <ConfirmDialog
        open={dialog === "overwrite"}
        onOpenChange={(o) => !o && close()}
        title="Keep the panel’s version?"
        description={`The next deploy replaces ${file.path} on the server. The change made there is lost.`}
        confirmLabel="Keep the panel’s version"
        loading={overwrite.isPending}
        onConfirm={() => overwrite.mutate(file.path, { onSuccess: close, onError: fail })}
      />
      <ConfirmDialog
        open={dialog === "unmanage"}
        onOpenChange={(o) => !o && close()}
        title={`Stop managing ${file.path}?`}
        description="Its variables and version history are deleted from the panel. The file on the server stays, and deploys no longer touch it."
        confirmLabel="Stop managing"
        loading={unmanage.isPending}
        onConfirm={() =>
          unmanage.mutate(file.path, {
            onSuccess: () => {
              close();
              onUnmanaged();
            },
            onError: fail,
          })
        }
      />
    </div>
  );
}

function ImportDialog({ projectId, file, open, onClose }: { projectId: string; file: EnvFileDto; open: boolean; onClose: () => void }) {
  const { importFile } = useEnvFileActions(projectId);
  const [ask, setAsk] = useState<EnvFileImportResult | null>(null);
  const { toast } = useToast();
  const close = () => {
    setAsk(null);
    importFile.reset();
    onClose();
  };
  const run = () =>
    importFile.mutate(
      { path: file.path, confirmHash: ask?.hash },
      {
        onSuccess: (r) => {
          if (!r.imported) return setAsk(r);
          close();
          toast(`Imported ${r.count} variable${r.count === 1 ? "" : "s"} from ${file.path}`);
        },
      },
    );
  return (
    <Modal
      open={open}
      onOpenChange={(o) => !o && close()}
      title={`Import ${file.path}?`}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" icon="download" loading={importFile.isPending} onClick={run}>
            {ask ? "Import these values" : "Import"}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]">
        {ask ? (
          <>
            <p>
              Docker Compose changes {ask.expanded.length === 1 ? "this value" : "these values"} when it reads the file, usually because of a{" "}
              <code className="font-mono">$</code>. The panel will save what the containers receive today, so later changes to the variables used inside{" "}
              {ask.expanded.length === 1 ? "it" : "them"} no longer apply.
            </p>
            <ul className="max-h-[30vh] overflow-y-auto border border-line-soft bg-subtle px-3 py-2 font-mono">
              {ask.expanded.map((k) => (
                <li key={k} className="break-all">
                  {k}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <>
            <p>
              {file.managed
                ? "The panel’s variables for this file are replaced with those on the server. The current ones stay in the version history."
                : "The panel copies the variables from the server and stores them encrypted. From then on, every deploy writes this file."}
            </p>
            <p>Comments and the order of lines are not kept. New variables are marked secret.</p>
          </>
        )}
        {importFile.error && <p className="text-danger">{importFile.error.message}</p>}
      </div>
    </Modal>
  );
}
