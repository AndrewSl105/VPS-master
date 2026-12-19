import { useState, type FormEvent } from "react";
import { useGrantSudo, useSudo, useSudoPasskey } from "../api/hooks";
import { isCancelled, passkeysSupported } from "../lib/passkey";
import { Button } from "./Button";
import { Callout } from "./Feedback";
import { Icon } from "./Icon";
import { Field, Input } from "./Input";
import { Modal } from "./Modal";

/**
 * Unlock privileged actions for 15 minutes: with a passkey (fingerprint / Face ID / Windows Hello) when
 * the user has one, or by re-entering the password (+ 2FA code).
 */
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
  const passkey = useSudoPasskey();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const canPasskey = !!sudo.data?.hasPasskeys && passkeysSupported();
  const [usePassword, setUsePassword] = useState(false);
  const showPassword = !canPasskey || usePassword;

  const done = () => {
    setPassword("");
    setCode("");
    setError(undefined);
    setUsePassword(false);
    onConfirmed();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    grant.mutate(
      { password, code: code || undefined },
      { onSuccess: done, onError: (err) => setError(err.message) },
    );
  };
  const withPasskey = () =>
    passkey.mutate(undefined, {
      onSuccess: done,
      onError: (err) => setError(isCancelled(err) ? undefined : err.message),
    });

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Confirm it’s you"
      description={`${reason} Allowed for 15 minutes after confirming.`}
    >
      <div className="flex flex-col gap-4">
        {error && (
          <Callout tone="warn">
            <Icon name="alert" className="mt-0.5 shrink-0" /> {error}
          </Callout>
        )}
        {canPasskey && !usePassword && (
          <>
            <Button
              variant="primary"
              className="h-11 w-full"
              loading={passkey.isPending}
              onClick={withPasskey}
              autoFocus
            >
              <Icon name="fingerprint" size={18} /> Confirm with a passkey
            </Button>
            <p className="-mt-2 text-center text-[13px] text-muted">
              Touch ID, Face ID, Windows Hello or your phone.
            </p>
            <div className="flex justify-between gap-2">
              <button
                type="button"
                className="cursor-pointer text-[13px] text-muted hover:text-fg"
                onClick={() => (setUsePassword(true), setError(undefined))}
              >
                Use the password instead
              </button>
              <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            </div>
          </>
        )}
        {showPassword && (
          <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
            <Field label="Password">
              {(p) => (
                <Input
                  {...p}
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoFocus
                />
              )}
            </Field>
            {sudo.data?.requiresCode && (
              <Field label="Authentication code">
                {(p) => (
                  <Input
                    {...p}
                    autoComplete="one-time-code"
                    className="w-40 font-mono tracking-[0.2em]"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                )}
              </Field>
            )}
            <div className="flex items-center justify-between gap-2">
              {canPasskey ? (
                <button
                  type="button"
                  className="cursor-pointer text-[13px] text-muted hover:text-fg"
                  onClick={() => (setUsePassword(false), setError(undefined))}
                >
                  ← Use a passkey
                </button>
              ) : (
                <span />
              )}
              <div className="flex gap-2">
                <Button onClick={() => onOpenChange(false)}>Cancel</Button>
                <Button type="submit" variant="primary" loading={grant.isPending} disabled={!password}>
                  Confirm
                </Button>
              </div>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
