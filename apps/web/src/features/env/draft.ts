import { ENV_KEY_RE, looksSecret, parseDotenv, quoteDotenvValue, type EnvSaveVar, type EnvVarDto } from "@panel/shared";

/** Placeholder for a secret whose value the client never saw (Raw mode + diff). */
export const SECRET_PLACEHOLDER = "••••••";

export interface Row {
  uid: string;
  key: string;
  /** null = secret with unknown, unchanged value. */
  value: string | null;
  isSecret: boolean;
  orig: { key: string; value: string | null; isSecret: boolean } | null;
  deleted: boolean;
  /** Value fetched via reveal (display only; not a change). */
  revealed?: string;
  /** Secret flag was set explicitly by the user (don't auto-guess from key). */
  secretTouched?: boolean;
}

let seq = 0;
export const uid = () => `r${++seq}`;

export function rowsFromServer(vars: EnvVarDto[]): Row[] {
  return vars.map((v) => ({
    uid: uid(),
    key: v.key,
    value: v.value,
    isSecret: v.isSecret,
    orig: { key: v.key, value: v.value, isSecret: v.isSecret },
    deleted: false,
  }));
}

export type RowStatus = "added" | "changed" | "removed" | "same";

export function rowStatus(r: Row): RowStatus {
  if (!r.orig) return r.deleted ? "same" : "added";
  if (r.deleted) return "removed";
  if (r.key !== r.orig.key || r.isSecret !== r.orig.isSecret || (r.value !== null && r.value !== r.orig.value)) return "changed";
  return "same";
}

export function countChanges(rows: Row[], groupsChanged: boolean): number {
  return rows.filter((r) => rowStatus(r) !== "same" && !(r.orig === null && r.deleted)).length + (groupsChanged ? 1 : 0);
}

export interface RowIssue {
  uid: string;
  message: string;
}

export function validateRows(rows: Row[]): RowIssue[] {
  const live = rows.filter((r) => !r.deleted);
  const issues: RowIssue[] = [];
  const seen = new Map<string, string>();
  for (const r of live) {
    if (!r.key) issues.push({ uid: r.uid, message: "Name is required" });
    else if (!ENV_KEY_RE.test(r.key)) issues.push({ uid: r.uid, message: "Letters, digits and _ only; can’t start with a digit" });
    else if (seen.has(r.key)) issues.push({ uid: r.uid, message: `Duplicate of ${r.key}` });
    seen.set(r.key, r.uid);
  }
  return issues;
}

export function toSavePayload(rows: Row[]): EnvSaveVar[] {
  return rows
    .filter((r) => !r.deleted)
    .map((r) =>
      r.value === null && r.orig
        ? { key: r.key, keep: true as const, fromKey: r.orig.key !== r.key ? r.orig.key : undefined, isSecret: r.isSecret }
        : { key: r.key, value: r.value ?? "", isSecret: r.isSecret },
    );
}

/** Add or overwrite variables from pasted .env text. Returns new rows + how many were parsed. */
export function mergePasted(rows: Row[], text: string, replaceUid?: string): { rows: Row[]; count: number } {
  const parsed = parseDotenv(text);
  if (!parsed.entries.length) return { rows, count: 0 };
  let next = replaceUid ? rows.filter((r) => !(r.uid === replaceUid && !r.orig)) : [...rows];
  for (const e of parsed.entries) {
    const existing = next.find((r) => r.key === e.key && !r.deleted);
    if (existing) {
      next = next.map((r) => (r === existing ? { ...r, value: e.value } : r));
    } else {
      next.push({ uid: uid(), key: e.key, value: e.value, isSecret: looksSecret(e.key), orig: null, deleted: false });
    }
  }
  return { rows: next, count: parsed.entries.length };
}

export function rowsToRaw(rows: Row[]): string {
  return rows
    .filter((r) => !r.deleted)
    .map((r) => `${r.key}=${r.value === null ? SECRET_PLACEHOLDER : quoteDotenvValue(r.value)}`)
    .join("\n");
}

/** Apply edited raw text to the rows, keeping identity (and unknown secrets) where keys match. */
export function rawToRows(rows: Row[], text: string): Row[] {
  const parsed = parseDotenv(text);
  const byKey = new Map(rows.filter((r) => !r.deleted).map((r) => [r.key, r]));
  const used = new Set<string>();
  const next: Row[] = [];
  for (const e of parsed.entries) {
    const r = byKey.get(e.key);
    if (r) {
      used.add(r.uid);
      const keepUnknown = e.value === SECRET_PLACEHOLDER && r.value === null;
      next.push({ ...r, value: keepUnknown ? null : e.value });
    } else {
      next.push({ uid: uid(), key: e.key, value: e.value, isSecret: looksSecret(e.key), orig: null, deleted: false });
    }
  }
  // Rows removed from the raw text: originals become deletions, new ones disappear.
  for (const r of rows) {
    if (used.has(r.uid) || r.deleted) {
      if (r.deleted) next.push(r);
      continue;
    }
    if (r.orig) next.push({ ...r, deleted: true });
  }
  return next;
}

export interface DiffLine {
  key: string;
  kind: Exclude<RowStatus, "same">;
  before: string | null;
  after: string | null;
  isSecret: boolean;
}

const show = (v: string | null, secret: boolean) => (v === null || secret ? SECRET_PLACEHOLDER : v);

export function draftDiff(rows: Row[]): DiffLine[] {
  const out: DiffLine[] = [];
  for (const r of rows) {
    const st = rowStatus(r);
    if (st === "same" || (r.deleted && !r.orig)) continue;
    const secret = r.isSecret || !!r.orig?.isSecret;
    if (st === "added") out.push({ key: r.key, kind: st, before: null, after: show(r.value, secret), isSecret: secret });
    else if (st === "removed") out.push({ key: r.orig!.key, kind: st, before: show(r.orig!.value, secret), after: null, isSecret: secret });
    else {
      const valueChanged = r.value !== null && r.value !== r.orig!.value;
      const before = secret ? SECRET_PLACEHOLDER : r.orig!.value;
      let after = secret ? (valueChanged ? `${SECRET_PLACEHOLDER} (new value)` : SECRET_PLACEHOLDER) : r.value;
      if (r.isSecret !== r.orig!.isSecret) after = `${after ?? ""}  [${r.isSecret ? "now secret" : "now plain"}]`;
      out.push({ key: r.key !== r.orig!.key ? `${r.orig!.key} → ${r.key}` : r.key, kind: st, before, after, isSecret: secret });
    }
  }
  const order = { added: 0, changed: 1, removed: 2 };
  return out.sort((a, b) => order[a.kind] - order[b.kind] || a.key.localeCompare(b.key));
}
