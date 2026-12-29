import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { looksSecret, parseDotenv, type EnvDto } from "@panel/shared";
import type { ApiError } from "../../api/client";
import { revealEnv, useEnv, useEnvGroups, useSaveEnvScope, type EnvScopeRef } from "../../api/hooks";
import { cn } from "../../lib/cn";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { KebabMenu, menuContentClass, menuItemClass } from "../../ui/Controls";
import { EmptyState, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Modal } from "../../ui/Modal";
import { useToast } from "../../ui/Toast";
import {
  countChanges,
  draftDiff,
  mergePasted,
  rawToRows,
  rowStatus,
  rowsFromServer,
  rowsToRaw,
  SECRET_PLACEHOLDER,
  toSavePayload,
  uid,
  validateRows,
  type DiffLine,
  type Row,
} from "./draft";
import { RawEditor } from "./RawEditor";

interface EnvEditorProps {
  scope: EnvScopeRef;
  projectSlug?: string;
  /** Told whenever unsaved changes appear or go away. */
  onDirtyChange?: (dirty: boolean) => void;
}

export function EnvEditor({ scope, projectSlug, onDirtyChange }: EnvEditorProps) {
  const { data, isPending } = useEnv(scope);
  if (isPending || !data) return <Skeleton className="h-72" />;
  // Remount the draft whenever the server state changes identity (after save/restore).
  const file = scope.kind === "project" ? (scope.file ?? "") : "";
  return <EnvDraftEditor key={`${file}:${JSON.stringify(data)}`} scope={scope} data={data} projectSlug={projectSlug} onDirtyChange={onDirtyChange} />;
}

function EnvDraftEditor({ scope, data, projectSlug, onDirtyChange }: EnvEditorProps & { data: EnvDto }) {
  const hasGroups = scope.kind === "project" && !scope.file;
  const [rows, setRows] = useState<Row[]>(() => rowsFromServer(data.vars));
  const [groupIds, setGroupIds] = useState<string[]>(() => data.groups.map((g) => g.id));
  const [mode, setMode] = useState<"table" | "raw">("table");
  const [raw, setRaw] = useState("");
  const [focusUid, setFocusUid] = useState<string | null>(null);
  const [review, setReview] = useState<null | { redeploy: boolean }>(null);
  const { toast } = useToast();
  const save = useSaveEnvScope(scope);
  const navigate = useNavigate();
  const allGroups = useEnvGroups();

  const origGroupIds = data.groups.map((g) => g.id);
  const groupsChanged = groupIds.join(",") !== origGroupIds.join(",");
  const effectiveRows = mode === "raw" ? rawToRows(rows, raw) : rows;
  const changes = countChanges(effectiveRows, groupsChanged);
  const issues = validateRows(effectiveRows);
  const rawParsed = useMemo(() => (mode === "raw" ? parseDotenv(raw) : null), [mode, raw]);
  const rawInvalid = !!rawParsed && (rawParsed.errors.length > 0 || rawParsed.duplicates.length > 0);

  // Warn before leaving with unsaved changes.
  useEffect(() => {
    if (!changes) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [changes]);

  const dirty = changes > 0;
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const update = (u: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.uid === u ? { ...r, ...patch } : r)));

  const switchMode = (m: "table" | "raw") => {
    if (m === mode) return;
    if (m === "raw") setRaw(rowsToRaw(rows));
    else {
      if (rawInvalid) return toast("Fix the highlighted lines first", "error");
      setRows(rawToRows(rows, raw));
    }
    setMode(m);
  };

  const addRow = () => {
    const r: Row = { uid: uid(), key: "", value: "", isSecret: false, orig: null, deleted: false };
    setRows((rs) => [...rs, r]);
    setFocusUid(r.uid);
  };

  const onPasteKey = (r: Row) => (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!/\n/.test(text.trim()) && !/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(text.trim())) return;
    e.preventDefault();
    const res = mergePasted(rows, text, r.uid);
    if (res.count) {
      setRows(res.rows);
      toast(`Pasted ${res.count} variable${res.count === 1 ? "" : "s"}`);
    }
  };

  const discard = () => {
    setRows(rowsFromServer(data.vars));
    setGroupIds(origGroupIds);
    if (mode === "raw") setRaw(rowsToRaw(rowsFromServer(data.vars)));
  };

  const doSave = (redeploy: boolean) => {
    save.mutate(
      { vars: toSavePayload(effectiveRows), groupIds: hasGroups ? groupIds : undefined, redeploy },
      {
        onSuccess: (r) => {
          setReview(null);
          toast(r.versionId ? `Saved${r.deploymentId ? " — redeploy queued" : ""}` : "No changes to save");
          if (r.deploymentId && projectSlug) navigate(`/projects/${projectSlug}/deploys/${r.deploymentId}`);
        },
        onError: (e: ApiError) => toast(e.message, "error"),
      },
    );
  };

  const projectKeys = new Set(effectiveRows.filter((r) => !r.deleted).map((r) => r.key));
  const groupsById = new Map((allGroups.data ?? []).map((g) => [g.id, g]));
  const attached = groupIds.map((id) => data.groups.find((g) => g.id === id) ?? { id, name: groupsById.get(id)?.name ?? "…", vars: [] });

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex border-strong" role="tablist" aria-label="Editor mode">
          {(["table", "raw"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => switchMode(m)}
              className={cn("h-8 cursor-pointer px-3.5 text-[13px] font-medium capitalize", mode === m ? "bg-fg text-bg" : "bg-bg hover:bg-hover")}
            >
              {m}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {hasGroups && (
            <GroupPicker
              all={(allGroups.data ?? []).map((g) => ({ id: g.id, name: g.name, count: g.varCount }))}
              selected={groupIds}
              onChange={setGroupIds}
            />
          )}
          {mode === "table" && (
            <Button icon="plus" onClick={addRow}>
              Add variable
            </Button>
          )}
        </div>
      </div>

      <div className="mt-4">
        {mode === "raw" ? (
          <RawEditor value={raw} onChange={setRaw} parsed={rawParsed!} />
        ) : rows.length === 0 && attached.every((g) => !g.vars.length) ? (
          <EmptyState
            illustration={<KeysIllustration />}
            title="No variables yet. Add one, or paste a whole .env file into the name field."
            action={
              <Button variant="primary" icon="plus" onClick={addRow}>
                Add variable
              </Button>
            }
          />
        ) : (
          <div className="overflow-x-auto border-strong">
            <table className="w-full min-w-[640px] border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className="h-9 w-[38%] bg-subtle px-3 text-left font-medium label-mono">Key</th>
                  <th className="h-9 bg-subtle px-3 text-left font-medium label-mono">Value</th>
                  <th className="h-9 w-[92px] bg-subtle px-3 text-right font-medium label-mono">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <VarRow
                    key={r.uid}
                    row={r}
                    issue={issues.find((i) => i.uid === r.uid)?.message}
                    autoFocus={focusUid === r.uid}
                    onPasteKey={onPasteKey(r)}
                    onChange={(patch) => update(r.uid, patch)}
                    onRemove={() => (r.orig ? update(r.uid, { deleted: !r.deleted }) : setRows((rs) => rs.filter((x) => x.uid !== r.uid)))}
                    reveal={async () => {
                      const v = await revealEnv(scope, r.orig!.key);
                      update(r.uid, { revealed: v });
                      return v;
                    }}
                    onCopied={(ok) => toast(ok ? `Copied ${r.key}` : "Could not copy", ok ? undefined : "error")}
                  />
                ))}
                {attached.flatMap((g) =>
                  g.vars.map((v) => (
                    <tr key={`${g.id}-${v.key}`} className="bg-subtle/60">
                      <td className="h-11 border-t border-line-soft px-3">
                        <span className={cn("font-mono", projectKeys.has(v.key) && "text-muted line-through")}>{v.key}</span>{" "}
                        <Link to={`/env-groups/${g.id}`} className="no-underline">
                          <Badge tone="accent" icon="layers">
                            {g.name}
                          </Badge>
                        </Link>
                      </td>
                      <td className="h-11 border-t border-line-soft px-3 font-mono text-muted">
                        {projectKeys.has(v.key) ? "overridden by project" : v.isSecret ? SECRET_PLACEHOLDER : v.value}
                      </td>
                      <td className="h-11 border-t border-line-soft px-3 text-right text-xs text-muted">read-only</td>
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        )}
        {mode === "table" && rows.length > 0 && (
          <p className="mt-2 text-xs text-muted">
            Click a cell to edit · Enter to keep · Esc to cancel · paste a .env into a name field to add many at once
          </p>
        )}
      </div>

      {changes > 0 && (
        <div className="sticky bottom-4 z-30 mt-6">
          <div className="flex flex-wrap items-center justify-between gap-3 border-strong bg-bg px-5 py-3 shadow-hard">
            <span className="text-sm">
              <span className="font-mono font-medium tnum">{changes}</span> unsaved {changes === 1 ? "change" : "changes"}
              {(issues.length > 0 || rawInvalid) && <span className="ml-2 text-danger">· fix errors to save</span>}
            </span>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={discard}>
                Discard
              </Button>
              <Button disabled={issues.length > 0 || rawInvalid} onClick={() => setReview({ redeploy: false })}>
                Save
              </Button>
              {scope.kind === "project" && (
                <Button variant="primary" icon="rocket" disabled={issues.length > 0 || rawInvalid} onClick={() => setReview({ redeploy: true })}>
                  Save & Redeploy
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      <Modal
        open={!!review}
        onOpenChange={(o) => !o && setReview(null)}
        title="Review changes"
        description={review?.redeploy ? "Saved, then the project is redeployed with the new values." : "Takes effect on the next deploy."}
        footer={
          <>
            <Button onClick={() => setReview(null)}>Back</Button>
            <Button variant="primary" icon={review?.redeploy ? "rocket" : "check"} loading={save.isPending} onClick={() => doSave(!!review?.redeploy)}>
              {review?.redeploy ? "Save & Redeploy" : "Save"}
            </Button>
          </>
        }
      >
        <DiffList lines={draftDiff(effectiveRows)} />
        {groupsChanged && (
          <div className="mt-3 border-l-2 border-building-fg bg-building-bg px-3 py-2 text-[13px] text-building-fg">
            Groups: {origGroupIds.map((id) => groupsById.get(id)?.name ?? id).join(", ") || "none"} →{" "}
            {groupIds.map((id) => groupsById.get(id)?.name ?? id).join(", ") || "none"}
          </div>
        )}
      </Modal>
    </div>
  );
}

const DIFF_STYLE: Record<DiffLine["kind"], { cls: string; sign: string; label: string }> = {
  added: { cls: "bg-live-bg text-live-fg", sign: "+", label: "added" },
  changed: { cls: "bg-building-bg text-building-fg", sign: "~", label: "changed" },
  removed: { cls: "bg-failed-bg text-failed-fg", sign: "−", label: "removed" },
};

export function DiffList({ lines }: { lines: { key: string; kind: DiffLine["kind"] | "same"; before: string | null; after: string | null }[] }) {
  const shown = lines.filter((l) => l.kind !== "same");
  if (!shown.length) return <p className="text-[13px] text-muted">No variable changes.</p>;
  return (
    <ul className="max-h-[50vh] divide-y divide-line-soft overflow-y-auto border border-line-soft font-mono text-[12.5px]">
      {shown.map((l, i) => {
        const s = DIFF_STYLE[l.kind as DiffLine["kind"]];
        return (
          <li key={`${l.key}-${i}`} className={cn("flex gap-3 px-3 py-2", s.cls)}>
            <span aria-label={s.label} className="w-3 shrink-0 font-bold">
              {s.sign}
            </span>
            <span className="min-w-0 flex-1 break-all">
              <span className="font-medium">{l.key}</span>
              {l.kind === "changed" ? (
                <>
                  {" "}
                  <span className="line-through opacity-70">{l.before}</span> → {l.after}
                </>
              ) : (
                <> = {l.kind === "removed" ? l.before : l.after}</>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const STATUS_CLS: Record<string, string> = {
  added: "bg-live-bg/50",
  changed: "bg-building-bg/50",
  removed: "bg-failed-bg/50",
  same: "",
};

function VarRow({
  row: r,
  issue,
  autoFocus,
  onChange,
  onRemove,
  onPasteKey,
  reveal,
  onCopied,
}: {
  row: Row;
  issue?: string;
  autoFocus: boolean;
  onChange: (p: Partial<Row>) => void;
  onRemove: () => void;
  onPasteKey: (e: ClipboardEvent<HTMLInputElement>) => void;
  reveal: () => Promise<string>;
  onCopied: (ok: boolean) => void;
}) {
  const st = rowStatus(r);
  const [showValue, setShowValue] = useState(false);
  const known = r.value ?? r.revealed ?? null;
  const masked = r.isSecret && !showValue;
  /** The current value, loading a hidden one from the server when needed. */
  const current = async () => known ?? (r.orig ? await reveal() : "");
  const odd = known !== null ? edgeIssue(known) : null;

  return (
    <tr className={cn(STATUS_CLS[st], r.deleted && "text-muted")}>
      <td className="h-11 border-t border-line-soft px-1 align-top">
        <EditableCell
          value={r.key}
          mono
          autoFocus={autoFocus}
          placeholder="NEW_VARIABLE"
          disabled={r.deleted}
          strike={r.deleted}
          error={issue}
          onPaste={onPasteKey}
          onCommit={(key) => onChange({ key, ...(!r.orig && !r.secretTouched ? { isSecret: looksSecret(key) } : {}) })}
        />
      </td>
      <td className="h-11 border-t border-line-soft px-1 align-top">
        <EditableCell
          value={masked ? "" : (known ?? "")}
          display={masked || known === null ? SECRET_PLACEHOLDER : undefined}
          visibleEdges
          mono
          disabled={r.deleted}
          strike={r.deleted}
          placeholder="value"
          title={known !== null && !masked ? `${known.length} characters` : undefined}
          beforeEdit={current}
          onCommit={(v) => onChange({ value: v })}
        />
        {odd && !r.deleted && (
          <div className="flex items-center gap-1 px-2 pb-1 text-xs text-building-fg" title={`${known!.length} characters`}>
            <Icon name="alert" size={12} /> {odd}
          </div>
        )}
      </td>
      <td className="h-11 border-t border-line-soft px-2 text-right align-middle">
        <div className="inline-flex items-center gap-1">
          {!r.deleted && (r.orig || known) && (
            <button
              type="button"
              aria-label={`Copy ${r.key}`}
              title="Copy value"
              className="inline-flex size-8 cursor-pointer items-center justify-center hover:bg-hover"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(await current());
                  onCopied(true);
                } catch {
                  onCopied(false);
                }
              }}
            >
              <Icon name="copy" />
            </button>
          )}
          {r.isSecret && !r.deleted && (
            <button
              type="button"
              aria-label={showValue ? `Hide ${r.key}` : `Show ${r.key}`}
              title={showValue ? "Hide" : "Show"}
              className="inline-flex size-8 cursor-pointer items-center justify-center hover:bg-hover"
              onClick={async () => {
                if (!showValue && r.value === null && r.revealed === undefined && r.orig) await reveal();
                setShowValue((s) => !s);
              }}
            >
              <Icon name={showValue ? "eyeOff" : "eye"} />
            </button>
          )}
          <KebabMenu
            label={`Actions for ${r.key || "new variable"}`}
            actions={[
              {
                label: r.isSecret ? "Mark as plain" : "Mark as secret",
                icon: r.isSecret ? "eye" : "eyeOff",
                onSelect: () => onChange({ isSecret: !r.isSecret, secretTouched: true }),
                disabled: r.deleted,
              },
              r.deleted
                ? { label: "Undo delete", icon: "undo", onSelect: onRemove }
                : { label: "Delete", icon: "trash", danger: true, onSelect: onRemove, separatorBefore: true },
            ]}
          />
        </div>
      </td>
    </tr>
  );
}

/** Click to edit; Enter commits to the draft, Esc cancels, blur commits. */
function EditableCell({
  value,
  display,
  editValue,
  onCommit,
  placeholder,
  mono,
  autoFocus,
  disabled,
  strike,
  error,
  onPaste,
  beforeEdit,
  title,
  visibleEdges,
}: {
  value: string;
  display?: string;
  editValue?: string;
  /** Runs before editing starts; its result is the text to edit (e.g. a hidden value loaded on demand). */
  beforeEdit?: () => Promise<string>;
  title?: string;
  /** Show spaces, tabs and line breaks at the start and end of the value. */
  visibleEdges?: boolean;
  onCommit: (v: string) => void;
  placeholder?: string;
  mono?: boolean;
  autoFocus?: boolean;
  disabled?: boolean;
  strike?: boolean;
  error?: string;
  onPaste?: (e: ClipboardEvent<HTMLInputElement>) => void;
}) {
  const [editing, setEditing] = useState(!!autoFocus);
  const [draft, setDraft] = useState(editValue ?? value);
  const initial = useRef(editValue ?? value);
  const cancelled = useRef(false);
  const [loading, setLoading] = useState(false);

  const start = async () => {
    if (disabled || loading) return;
    cancelled.current = false;
    let text = editValue ?? value;
    if (beforeEdit) {
      setLoading(true);
      try {
        text = await beforeEdit();
      } catch {
        return; // could not load the value: stay read-only
      } finally {
        setLoading(false);
      }
    }
    initial.current = text;
    setDraft(text);
    setEditing(true);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      (e.target as HTMLInputElement).blur();
    } else if (e.key === "Escape") {
      cancelled.current = true;
      setEditing(false);
    }
  };

  if (editing) {
    return (
      <div className="py-1.5">
        <input
          autoFocus
          value={draft}
          placeholder={placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          onPaste={onPaste}
          onBlur={() => {
            setEditing(false);
            if (!cancelled.current && draft !== initial.current) onCommit(draft);
          }}
          aria-invalid={!!error}
          spellCheck={false}
          className={cn(
            "h-8 w-full rounded-xs border-[1.5px] border-accent bg-bg px-2 text-[13px] outline-none",
            mono && "font-mono",
          )}
        />
        {error && <div className="mt-1 px-1 text-xs text-danger">{error}</div>}
      </div>
    );
  }
  return (
    <div className="py-1.5">
      <button
        type="button"
        onClick={() => void start()}
        disabled={disabled}
        title={title}
        className={cn(
          "flex h-8 w-full cursor-text items-center rounded-xs px-2 text-left text-[13px] hover:bg-hover disabled:cursor-default disabled:hover:bg-transparent",
          mono && "font-mono",
          strike && "line-through",
          error && "outline outline-[1.5px] outline-danger",
        )}
      >
        <span className={cn("truncate whitespace-pre", !(display ?? value) && "text-muted", loading && "opacity-50")}>
          {display ?? (visibleEdges ? <VisibleEdges text={value} /> : value)}
          {!(display ?? value) && (placeholder ?? "")}
        </span>
      </button>
      {error && <div className="mt-1 px-2 text-xs text-danger">{error}</div>}
    </div>
  );
}

/** What looks wrong at the edges of a value: usually a paste that brought spaces or quotes along. */
export function edgeIssue(v: string): string | null {
  if (/^\s|\s$/.test(v)) return "Starts or ends with a space or line break";
  if (/^(["'`]).*\1$/s.test(v)) return "Wrapped in quotes: they are part of the value";
  return null;
}

/** Renders leading/trailing whitespace as visible marks (· space, → tab, ↵ line break). */
function VisibleEdges({ text }: { text: string }) {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)!;
  const mark = (ws: string) =>
    ws ? (
      <span className="rounded-xs bg-building-bg text-building-fg">{ws.replace(/ /g, "·").replace(/\t/g, "→").replace(/\r?\n/g, "↵")}</span>
    ) : null;
  return (
    <>
      {mark(m[1]!)}
      {m[2]!.replace(/\r?\n/g, "↵")}
      {mark(m[3]!)}
    </>
  );
}

function GroupPicker({ all, selected, onChange }: { all: { id: string; name: string; count: number }[]; selected: string[]; onChange: (ids: string[]) => void }) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger className="inline-flex h-9 cursor-pointer items-center gap-2 border-strong bg-bg px-3 text-sm font-medium hover:bg-hover">
        <Icon name="layers" /> Groups{selected.length > 0 && <span className="font-mono text-xs">({selected.length})</span>}
        <Icon name="chevronDown" size={12} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={6} className={menuContentClass}>
          <DropdownMenu.Label className="px-3.5 py-2 label-mono">Attach environment groups</DropdownMenu.Label>
          {all.length === 0 && <div className="px-3.5 py-2 text-[13px] text-muted">No groups yet.</div>}
          {all.map((g) => (
            <DropdownMenu.CheckboxItem
              key={g.id}
              checked={selected.includes(g.id)}
              onSelect={(e) => e.preventDefault()}
              onCheckedChange={(c) => onChange(c ? [...selected, g.id] : selected.filter((x) => x !== g.id))}
              className={menuItemClass}
            >
              <span className="inline-flex size-4 items-center justify-center border-[1.5px] border-line">
                <DropdownMenu.ItemIndicator>
                  <Icon name="check" size={12} />
                </DropdownMenu.ItemIndicator>
              </span>
              <span className="flex-1">{g.name}</span>
              <span className="font-mono text-xs text-muted">{g.count}</span>
            </DropdownMenu.CheckboxItem>
          ))}
          <DropdownMenu.Separator className="my-1 border-t border-line-soft" />
          <DropdownMenu.Item asChild className={menuItemClass}>
            <Link to="/env-groups" className="text-fg no-underline">
              <Icon name="plus" size={14} /> Manage groups
            </Link>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function KeysIllustration(): ReactNode {
  return (
    <svg width="120" height="72" viewBox="0 0 120 72" fill="none" stroke="var(--line)" strokeWidth="1.5" aria-hidden="true">
      <rect x="10" y="10" width="100" height="14" />
      <rect x="10" y="30" width="100" height="14" />
      <rect x="10" y="50" width="100" height="14" strokeDasharray="4 3" />
      <path d="M48 10v14M48 30v14M48 50v14" />
    </svg>
  );
}
