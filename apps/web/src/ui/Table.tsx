import type { HTMLAttributes, TdHTMLAttributes, ThHTMLAttributes } from "react";
import { cn } from "../lib/cn";

/** Dense table (44px rows) in a strong frame; scrolls horizontally inside its own box. */
export function Table({ className, ...rest }: HTMLAttributes<HTMLTableElement>) {
  return (
    <div className="overflow-x-auto border-strong">
      <table className={cn("w-full border-collapse text-[13px]", className)} {...rest} />
    </div>
  );
}

export function THead(props: HTMLAttributes<HTMLTableSectionElement>) {
  return <thead {...props} />;
}

export function TBody(props: HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody {...props} />;
}

export function TR({ className, selected, ...rest }: { selected?: boolean } & HTMLAttributes<HTMLTableRowElement>) {
  return <tr className={cn(selected ? "bg-accent-soft" : "hover:bg-subtle", className)} {...rest} />;
}

export function TH({ className, ...rest }: ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th
      className={cn("h-9 bg-subtle px-3 text-left font-medium whitespace-nowrap label-mono", className)}
      {...rest}
    />
  );
}

export function TD({ className, ...rest }: TdHTMLAttributes<HTMLTableCellElement>) {
  return <td className={cn("h-11 border-t border-line-soft px-3 whitespace-nowrap", className)} {...rest} />;
}
