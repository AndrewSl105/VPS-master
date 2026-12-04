import { useRef, type ReactNode } from "react";
import type { DotenvResult } from "@panel/shared";
import { Icon } from "../../ui/Icon";
import { SECRET_PLACEHOLDER } from "./draft";

/** Highlight one .env line. */
function highlightLine(line: string, bad: boolean): ReactNode {
  if (bad) return <span className="bg-failed-bg text-failed-fg underline decoration-wavy">{line || " "}</span>;
  if (/^\s*#/.test(line)) return <span className="text-muted">{line}</span>;
  const m = /^(\s*(?:export\s+)?)([^=\s]+)(\s*=\s*)(.*)$/.exec(line);
  if (!m) return line;
  const [, pre, key, eq, value] = m;
  return (
    <>
      {pre}
      <span className="font-semibold text-fg">{key}</span>
      <span className="text-muted">{eq}</span>
      <span className={value === SECRET_PLACEHOLDER ? "text-muted" : "text-accent"}>{value}</span>
    </>
  );
}

/**
 * Textarea with a syntax-highlighted mirror underneath (same font metrics, transparent text on top).
 * Secrets whose value is hidden appear as ••••••; leave them as-is to keep the stored value.
 */
export function RawEditor({ value, onChange, parsed }: { value: string; onChange: (v: string) => void; parsed: DotenvResult }) {
  const mirror = useRef<HTMLPreElement>(null);
  const badLines = new Set(parsed.errors.map((e) => e.line));
  const dupLines = new Set(
    parsed.duplicates.flatMap((k) =>
      value
        .split("\n")
        .map((l, i) => (new RegExp(`^\\s*(export\\s+)?${k}\\s*=`).test(l) ? i + 1 : 0))
        .filter(Boolean),
    ),
  );
  const lines = value.split("\n");
  const shared = "m-0 p-3 font-mono text-[13px] leading-6 whitespace-pre-wrap break-all";

  return (
    <div>
      <div className="relative border-strong bg-bg focus-within:border-accent">
        <pre ref={mirror} aria-hidden="true" className={`${shared} pointer-events-none absolute inset-0 overflow-hidden text-fg`}>
          {lines.map((l, i) => (
            <span key={i}>
              {highlightLine(l, badLines.has(i + 1) || dupLines.has(i + 1))}
              {"\n"}
            </span>
          ))}
        </pre>
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onScroll={(e) => mirror.current && (mirror.current.scrollTop = e.currentTarget.scrollTop)}
          spellCheck={false}
          aria-label="Environment variables in .env format"
          rows={Math.min(28, Math.max(10, lines.length + 2))}
          className={`${shared} relative block w-full resize-y bg-transparent text-transparent caret-[var(--fg)] outline-none selection:bg-accent-soft selection:text-transparent`}
        />
      </div>
      <div className="mt-2 flex flex-col gap-1 text-xs">
        {parsed.errors.map((e) => (
          <span key={e.line} className="flex items-center gap-1.5 text-danger">
            <Icon name="alert" size={12} /> Line {e.line}: {e.message}
          </span>
        ))}
        {parsed.duplicates.map((k) => (
          <span key={k} className="flex items-center gap-1.5 text-danger">
            <Icon name="alert" size={12} /> Duplicate key {k}
          </span>
        ))}
        {!parsed.errors.length && !parsed.duplicates.length && (
          <span className="text-muted">
            {parsed.entries.length} variable(s). Hidden secrets show as {SECRET_PLACEHOLDER}; leave them unchanged to keep the stored value.
          </span>
        )}
      </div>
    </div>
  );
}
