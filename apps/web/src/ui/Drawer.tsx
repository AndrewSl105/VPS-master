import type { ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Icon } from "./Icon";

/** Right-side panel (logs, inspect, terminal). Full width on phones. */
export function Drawer({
  open,
  onOpenChange,
  title,
  subtitle,
  children,
  width = "min(920px, 100vw)",
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  width?: string;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-fg/20" />
        <Dialog.Content
          style={{ width }}
          className="fixed top-0 right-0 bottom-0 z-50 flex flex-col border-l-[1.5px] border-line bg-bg focus:outline-none"
          aria-describedby={undefined}
        >
          <div className="flex items-start justify-between gap-4 border-b-[1.5px] border-line px-5 py-4">
            <div className="min-w-0">
              <Dialog.Title className="truncate text-lg font-semibold">{title}</Dialog.Title>
              {subtitle && <div className="mt-0.5 truncate font-mono text-xs text-muted">{subtitle}</div>}
            </div>
            <Dialog.Close aria-label="Close" className="cursor-pointer p-1 hover:bg-hover">
              <Icon name="x" />
            </Dialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
