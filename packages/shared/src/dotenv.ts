import { ENV_KEY_RE } from "./validators";

export interface DotenvEntry {
  key: string;
  value: string;
  line: number; // 1-based line where the entry starts
}

export interface DotenvIssue {
  line: number;
  message: string;
}

export interface DotenvResult {
  entries: DotenvEntry[];
  errors: DotenvIssue[];
  /** Keys defined more than once (last value wins in `entries`). */
  duplicates: string[];
}

/**
 * Parses .env text: `KEY=value`, `export KEY=value`, comments, blank lines,
 * 'single' (literal) and "double" (escapes \n \t \" \\), both may span lines, and inline `# comments`
 * after unquoted values.
 */
export function parseDotenv(text: string): DotenvResult {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const byKey = new Map<string, DotenvEntry>();
  const errors: DotenvIssue[] = [];
  const duplicates = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const m = /^(?:export\s+)?([^=\s]+)\s*=\s*(.*)$/.exec(trimmed);
    if (!m) {
      errors.push({ line: lineNo, message: "Expected KEY=value" });
      continue;
    }
    const key = m[1]!;
    let rest = m[2]!;
    if (!ENV_KEY_RE.test(key)) {
      errors.push({ line: lineNo, message: `Invalid key "${key}" (letters, digits, _; not starting with a digit)` });
      continue;
    }

    let value: string;
    if (rest.startsWith('"')) {
      // Double-quoted, possibly multi-line.
      let body = rest.slice(1);
      let j = i;
      let closed = findClosingQuote(body);
      while (closed === -1 && j + 1 < lines.length) {
        j++;
        body += "\n" + lines[j];
        closed = findClosingQuote(body);
      }
      if (closed === -1) {
        errors.push({ line: lineNo, message: "Unterminated double quote" });
        i = j;
        continue;
      }
      const after = body.slice(closed + 1).trim();
      if (after && !after.startsWith("#")) errors.push({ line: lineNo, message: "Unexpected text after closing quote" });
      value = body
        .slice(0, closed)
        .replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c));
      i = j;
    } else if (rest.startsWith("'")) {
      // Single-quoted, possibly multi-line. Without a closing quote only this line is an error.
      let body = rest.slice(1);
      let j = i;
      while (!body.includes("'") && j + 1 < lines.length) body += "\n" + lines[++j];
      const end = body.indexOf("'");
      if (end === -1) {
        errors.push({ line: lineNo, message: "Unterminated single quote" });
        continue;
      }
      value = body.slice(0, end);
      i = j;
    } else {
      const hash = rest.search(/\s#/);
      if (hash !== -1) rest = rest.slice(0, hash);
      value = rest.trim();
    }

    if (byKey.has(key)) duplicates.add(key);
    byKey.set(key, { key, value, line: lineNo });
  }

  return { entries: [...byKey.values()], errors, duplicates: [...duplicates] };
}

function findClosingQuote(s: string): number {
  for (let k = 0; k < s.length; k++) {
    if (s[k] === "\\") {
      k++;
      continue;
    }
    if (s[k] === '"') return k;
  }
  return -1;
}

/**
 * Quote a value so docker compose reads it back literally. Compose expands $VAR in unquoted and
 * double-quoted values, and lets a trailing backslash escape a closing single quote.
 */
export function quoteDotenvValue(value: string): string {
  if (/^[A-Za-z0-9_\-.:/@+,=%]*$/.test(value)) return value;
  // Single quotes: literal, no interpolation. Not usable with ', newlines or a trailing backslash.
  if (!/['\n\r]/.test(value) && !value.endsWith("\\")) return `'${value}'`;
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
  return `"${escaped}"`;
}

export function serializeDotenv(entries: { key: string; value: string }[]): string {
  return entries.map((e) => `${e.key}=${quoteDotenvValue(e.value)}`).join("\n") + (entries.length ? "\n" : "");
}

const SECRET_HINT = /(SECRET|TOKEN|PASSWORD|PASSWD|PASS|PRIVATE|_KEY|^KEY|APIKEY|API_KEY|CREDENTIAL|DSN|DATABASE_URL|_URL_WITH_AUTH|AUTH)/i;

/** Default for `is_secret` when a variable is added without an explicit choice. */
export function looksSecret(key: string): boolean {
  return SECRET_HINT.test(key);
}
