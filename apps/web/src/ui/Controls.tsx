import { useState, type ReactNode, type TextareaHTMLAttributes } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { cn } from "../lib/cn";
import { buttonClass } from "./Button";
import { Icon, type IconName } from "./Icon";
import { inputClass } from "./Input";
import { useToast } from "./Toast";

export function Switch({
  checked,
  onChange,
  label,
  disabled,
  id,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center border-strong transition-colors disabled:opacity-50",
        checked ? "bg-fg" : "bg-bg",
      )}
    >
      <span
        className={cn("absolute top-0.5 size-4 transition-transform", checked ? "translate-x-[22px] bg-bg" : "translate-x-0.5 bg-fg")}
      />
    </button>
  );
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(inputClass, "h-auto min-h-[120px] py-2 font-mono text-[13px] leading-relaxed", className)} {...rest} />;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Read-only value with a Copy button. Mono, wraps long values (keys, URLs). */
export function CopyField({ value, label, multiline }: { value: string; label: string; multiline?: boolean }) {
  const { toast } = useToast();
  return (
    <div className="flex items-stretch border-[1.5px] border-line-soft">
      <code
        className={cn(
          "min-w-0 flex-1 bg-subtle px-3 py-2 font-mono text-xs",
          multiline ? "break-all whitespace-pre-wrap" : "truncate leading-5",
        )}
        aria-label={label}
      >
        {value}
      </code>
      <button
        type="button"
        className="flex shrink-0 cursor-pointer items-center gap-1.5 border-l-[1.5px] border-line-soft px-3 text-[13px] font-medium hover:bg-hover"
        onClick={async () => toast((await copyText(value)) ? `${label} copied` : "Copy failed: select and copy manually")}
      >
        <Icon name="copy" size={14} /> Copy
      </button>
    </div>
  );
}

/** Masked secret; reveal() is called (and audited server-side) only when the eye is clicked. */
export function SecretField({ label, reveal }: { label: string; reveal: () => Promise<string | null> }) {
  const [value, setValue] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  if (value !== null) return <CopyField value={value} label={label} />;
  return (
    <div className="flex items-stretch border-[1.5px] border-line-soft">
      <code className="flex-1 bg-subtle px-3 py-2 font-mono text-xs tracking-widest text-muted">••••••••••••••••</code>
      <button
        type="button"
        disabled={loading}
        className="flex shrink-0 cursor-pointer items-center gap-1.5 border-l-[1.5px] border-line-soft px-3 text-[13px] font-medium hover:bg-hover"
        onClick={async () => {
          setLoading(true);
          try {
            setValue(await reveal());
          } finally {
            setLoading(false);
          }
        }}
      >
        <Icon name="eye" size={14} /> Reveal
      </button>
    </div>
  );
}

export interface MenuAction {
  label: string;
  icon?: IconName;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
}

export const menuContentClass = "z-50 min-w-[220px] border-strong bg-bg py-1 shadow-hard";
export const menuItemClass =
  "flex cursor-pointer items-center gap-2 px-3.5 py-2 text-sm outline-none data-[disabled]:cursor-default data-[disabled]:opacity-40 data-[highlighted]:bg-accent-soft";

export function ActionMenuItems({ actions }: { actions: MenuAction[] }) {
  return (
    <>
      {actions.map((a) => (
        <div key={a.label}>
          {a.separatorBefore && <DropdownMenu.Separator className="my-1 border-t border-line-soft" />}
          <DropdownMenu.Item
            disabled={a.disabled}
            onSelect={a.onSelect}
            className={cn(menuItemClass, a.danger && "text-danger")}
          >
            {a.icon && <Icon name={a.icon} size={14} />}
            {a.label}
          </DropdownMenu.Item>
        </div>
      ))}
    </>
  );
}

/** Primary action + chevron menu with related actions. */
export function SplitButton({
  label,
  icon,
  onClick,
  loading,
  disabled,
  actions,
  menuLabel,
}: {
  label: ReactNode;
  icon?: IconName;
  onClick: () => void;
  loading?: boolean;
  disabled?: boolean;
  actions: MenuAction[];
  menuLabel: string;
}) {
  return (
    <div className="inline-flex">
      <button type="button" className={buttonClass("primary")} onClick={onClick} disabled={disabled || loading} aria-busy={loading || undefined}>
        {loading ? <span className="inline-block size-3.5 animate-pulse bg-current" aria-hidden /> : icon && <Icon name={icon} />}
        {label}
      </button>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger
          aria-label={menuLabel}
          className={buttonClass("primary", "md", "border-l-bg/40 px-2.5")}
          disabled={disabled}
        >
          <Icon name="chevronDown" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="end" sideOffset={6} className={menuContentClass}>
            <ActionMenuItems actions={actions} />
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}

export function KebabMenu({ actions, label }: { actions: MenuAction[]; label: string }) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger
        aria-label={label}
        className="inline-flex size-8 cursor-pointer items-center justify-center border border-line-soft bg-bg hover:border-line"
      >
        <Icon name="more" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={4} className={menuContentClass}>
          <ActionMenuItems actions={actions} />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** Section with H2 title + full-width divider; optional right-side slot. */
export function Section({
  title,
  description,
  aside,
  children,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("mt-10 first:mt-0", className)}>
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-line-soft pb-3">
        <div>
          <h2 className="text-lg font-semibold">{title}</h2>
          {description && <p className="mt-0.5 text-[13px] text-muted">{description}</p>}
        </div>
        {aside}
      </div>
      <div className="mt-5">{children}</div>
    </section>
  );
}
