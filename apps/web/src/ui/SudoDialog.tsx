import { useState, type FormEvent } from "react";
import { useGrantSudo, useSudo } from "../api/hooks";
import { Button } from "./Button";
import { Callout } from "./Feedback";
import { Icon } from "./Icon";
import { Field, Input } from "./Input";
import { Modal } from "./Modal";

/** Re-enter password (+ 2FA code) to unlock privileged actions for 15 minutes. */
export function SudoDialog({
  open,
  onOpenChange,
  onConfirmed,
  reason,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onConfirmed: () => void;
  reason: string;
}) {
  const sudo = useSudo();
  const grant = useGrantSudo();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    grant.mutate(
      { password, code: code || undefined },
      {
        onSuccess: () => {
          setPassword("");
          setCode("");
          setError(undefined);
          onConfirmed();
        },
        onError: (err) => setError(err.message),
      },
    );
  };
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Confirm it’s you" description={`${reason} Allowed for 15 minutes after confirming.`}>
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        {error && (
          <Callout tone="warn">
            <Icon name="alert" className="mt-0.5 shrink-0" /> {error}
          </Callout>
        )}
        <Field label="Password">
          {(p) => <Input {...p} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />}
        </Field>
        {sudo.data?.requiresCode && (
          <Field label="Authentication code">
            {(p) => <Input {...p} autoComplete="one-time-code" className="w-40 font-mono tracking-[0.2em]" value={code} onChange={(e) => setCode(e.target.value)} />}
          </Field>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="submit" variant="primary" loading={grant.isPending} disabled={!password}>
            Confirm
          </Button>
        </div>
      </form>
    </Modal>
  );
}
