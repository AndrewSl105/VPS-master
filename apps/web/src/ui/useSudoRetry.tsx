import { useState } from "react";
import type { ApiError } from "../api/client";
import { SudoDialog } from "./SudoDialog";

/** Call a privileged mutation; on "sudo_required" ask for the password and run it again. */
export function useSudoRetry(reason: string) {
  const [pending, setPending] = useState<(() => void) | null>(null);
  const run = (fn: (onError: (e: ApiError) => void) => void, fail: (e: ApiError) => void) => {
    const attempt = () =>
      fn((e) => {
        if (e.code === "sudo_required") setPending(() => attempt);
        else fail(e);
      });
    attempt();
  };
  const dialog = (
    <SudoDialog
      open={!!pending}
      onOpenChange={(o) => !o && setPending(null)}
      reason={reason}
      onConfirmed={() => {
        const p = pending;
        setPending(null);
        p?.();
      }}
    />
  );
  return { run, dialog };
}

