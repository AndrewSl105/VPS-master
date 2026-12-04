import { useId, type InputHTMLAttributes, type ReactNode } from "react";
import { cn } from "../lib/cn";

export const inputClass =
  "h-10 w-full rounded-xs border-[1.5px] border-line-soft bg-bg px-3 text-sm text-fg transition-colors placeholder:text-muted hover:border-[#c4c4c4] focus:border-accent focus:outline-none aria-[invalid=true]:border-danger";

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  // An explicit width (w-20, w-[320px]…) replaces the default full width.
  const base = className && /(^|\s)w-/.test(className) ? inputClass.replace("w-full ", "") : inputClass;
  return <input className={cn(base, className)} {...rest} />;
}

/** Label + control + hint/error, wired with ids for screen readers. */
export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string;
  children: (props: { id: string; "aria-invalid": boolean; "aria-describedby"?: string }) => ReactNode;
}) {
  const id = useId();
  const descId = `${id}-desc`;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[13px] font-medium">
        {label}
      </label>
      {children({ id, "aria-invalid": !!error, "aria-describedby": error || hint ? descId : undefined })}
      {error ? (
        <p id={descId} className="text-xs text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={descId} className="text-xs text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
