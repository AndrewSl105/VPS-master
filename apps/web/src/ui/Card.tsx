import type { HTMLAttributes, ReactNode } from "react";
import { Link } from "react-router";
import { cn } from "../lib/cn";
import { Icon } from "./Icon";

export function Card({
  interactive,
  className,
  ...rest
}: { interactive?: boolean } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("border-strong bg-bg", interactive && "transition-shadow hover:shadow-hard", className)}
      {...rest}
    />
  );
}

export function LinkCard({ to, className, children }: { to: string; className?: string; children: ReactNode }) {
  return (
    <Link
      to={to}
      className={cn("block border-strong bg-bg text-fg no-underline transition-shadow hover:shadow-hard", className)}
    >
      {children}
    </Link>
  );
}

/** "Create" affordance: dashed 1.5px frame with a centered plus. */
export function CreateCard({
  title,
  hint,
  onClick,
  className,
}: {
  title: string;
  hint?: string;
  onClick?: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex min-h-[150px] w-full cursor-pointer flex-col items-center justify-center gap-2 border-[1.5px] border-dashed border-line bg-bg p-5 text-fg transition-colors hover:bg-subtle",
        className,
      )}
    >
      <Icon name="plus" size={28} />
      <span className="font-medium">{title}</span>
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </button>
  );
}
