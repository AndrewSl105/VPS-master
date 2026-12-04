import { useEffect, useState, type FormEvent } from "react";
import QRCode from "qrcode";
import { changePasswordSchema } from "@panel/shared";
import {
  useChangePassword,
  useGeneralSettings,
  useRevokeOtherSessions,
  useSaveGeneralSettings,
  useSessions,
  useTwoFactor,
  useTwoFactorMutations,
} from "../../api/hooks";
import { formatRelative } from "../../lib/format";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { CopyField, Section } from "../../ui/Controls";
import { Callout, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Field, Input } from "../../ui/Input";
import { Modal } from "../../ui/Modal";
import { SudoDialog } from "../../ui/SudoDialog";
import { Switch } from "../../ui/Controls";
import { useToast } from "../../ui/Toast";
import { downloadText } from "../projects/DeployLogView";
import { TerminalSetting } from "../docker/DockerPages";

export function SecurityPage() {
  return (
    <div className="max-w-[760px]">
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">Security</h1>
      <Section title="Two-factor authentication" className="mt-8" description="Require a code from an authenticator app (1Password, Authy, Google Authenticator…) at sign-in.">
        <TwoFactorSetting />
      </Section>
      <Section title="Password">
        <PasswordForm />
      </Section>
      <Section title="Sessions">
        <SessionsList />
      </Section>
      <Section title="Shell access">
        <div className="flex flex-col gap-3">
          <ServerShellSetting />
          <TerminalSetting />
        </div>
      </Section>
      <Section title="Time zone" description="Used for cleanup schedules.">
        <TimezoneSetting />
      </Section>
      <p className="mt-10 border-t border-line-soft pt-4 text-[13px] text-muted">
        Locked out? On the server run <span className="font-mono text-fg">sudo ./install.sh --reset-2fa</span> or{" "}
        <span className="font-mono text-fg">--reset-password</span> from the panel directory.
      </p>
    </div>
  );
}

function ServerShellSetting() {
  const { data } = useGeneralSettings();
  const save = useSaveGeneralSettings();
  const twoFa = useTwoFactor();
  const { toast } = useToast();
  const [confirming, setConfirming] = useState(false);
  const enable = () =>
    save.mutate(
      { hostTerminalEnabled: true },
      {
        onSuccess: () => toast("Server shell enabled"),
        onError: (e) => (e.code === "sudo_required" ? setConfirming(true) : toast(e.message, "error")),
      },
    );
  return (
    <div className="border-strong px-4 py-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-sm font-medium">
            Server shell <Badge tone="failed" icon="shield">root</Badge>
          </div>
          <div className="text-[13px] text-muted">
            A root terminal on the host from the browser (Terminal page). Each session asks for your password (valid 15 min), closes after 1 h idle, and is audited.
          </div>
        </div>
        <Switch
          label="Enable server shell"
          checked={!!data?.hostTerminalEnabled}
          disabled={!data || save.isPending}
          onChange={(v) => (v ? enable() : save.mutate({ hostTerminalEnabled: false }, { onSuccess: () => toast("Server shell disabled") }))}
        />
      </div>
      {data?.hostTerminalEnabled && twoFa.data && !twoFa.data.enabled && (
        <div className="mt-3">
          <Callout tone="warn">
            <Icon name="alert" className="mt-0.5 shrink-0" /> Turn on two-factor authentication: with the server shell enabled, your password alone guards root access.
          </Callout>
        </div>
      )}
      <SudoDialog open={confirming} onOpenChange={setConfirming} reason="Enabling root shell access to the server." onConfirmed={() => (setConfirming(false), enable())} />
    </div>
  );
}

function TwoFactorSetting() {
  const { data, isPending } = useTwoFactor();
  const m = useTwoFactorMutations();
  const { toast } = useToast();
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState<string[] | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [pw, setPw] = useState("");
  const [dCode, setDCode] = useState("");
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!setup) return;
    QRCode.toDataURL(setup.otpauthUrl, { margin: 1, width: 200, color: { dark: "#0a0a0a", light: "#ffffff" } }).then(setQr, () => setQr(null));
  }, [setup]);

  if (isPending || !data) return <Skeleton className="h-16" />;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4 border-strong px-4 py-4">
        <div className="flex items-center gap-3">
          {data.enabled ? <Badge tone="live">On</Badge> : <Badge tone="neutral">Off</Badge>}
          <span className="text-[13px] text-muted">
            {data.enabled ? `${data.recoveryCodesLeft} recovery code${data.recoveryCodesLeft === 1 ? "" : "s"} left` : "Only your password protects this panel."}
          </span>
        </div>
        {data.enabled ? (
          <Button onClick={() => (setError(undefined), setDisabling(true))}>Turn off</Button>
        ) : (
          <Button variant="primary" icon="shield" loading={m.setup.isPending} onClick={() => m.setup.mutate(undefined, { onSuccess: (s) => (setCode(""), setError(undefined), setSetup(s)), onError: (e) => toast(e.message, "error") })}>
            Set up
          </Button>
        )}
      </div>

      <Modal open={!!setup && !recovery} onOpenChange={(o) => !o && setSetup(null)} title="Set up two-factor authentication" description="Scan the QR code with your authenticator app, then enter the 6-digit code it shows.">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            m.enable.mutate(code.trim(), { onSuccess: (r) => setRecovery(r.recoveryCodes), onError: (err) => setError(err.message) });
          }}
        >
          <div className="flex flex-wrap items-start gap-5">
            {qr ? <img src={qr} alt="QR code for your authenticator app" width={180} height={180} className="border-strong" /> : <Skeleton className="size-[180px]" />}
            <div className="min-w-0 flex-1 space-y-2 text-[13px]">
              <p className="text-muted">Can’t scan? Enter this key manually:</p>
              {setup && <CopyField value={setup.secret} label="Setup key" multiline />}
            </div>
          </div>
          <Field label="Code from the app" error={error}>
            {(p) => <Input {...p} inputMode="numeric" autoComplete="one-time-code" className="w-40 font-mono tracking-[0.3em]" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoFocus />}
          </Field>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setSetup(null)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={code.length !== 6} loading={m.enable.isPending}>
              Turn on
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={!!recovery} onOpenChange={() => {}} title="Save your recovery codes" description="Each code signs you in once if you lose your phone. They won’t be shown again.">
        <div className="grid grid-cols-2 gap-2 border-strong bg-subtle p-4 font-mono text-sm">
          {recovery?.map((c) => (
            <span key={c}>{c}</span>
          ))}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button icon="download" onClick={() => recovery && downloadText(recovery.join("\n") + "\n", "panel-recovery-codes.txt")}>
            Download
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              setRecovery(null);
              setSetup(null);
              toast("Two-factor authentication is on");
            }}
          >
            I saved them
          </Button>
        </div>
      </Modal>

      <Modal open={disabling} onOpenChange={setDisabling} title="Turn off two-factor authentication?" description="Confirm with your password and a current code (or a recovery code).">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            m.disable.mutate(
              { password: pw, code: dCode },
              { onSuccess: () => (setDisabling(false), setPw(""), setDCode(""), toast("Two-factor authentication is off")), onError: (err) => setError(err.message) },
            );
          }}
        >
          {error && (
            <Callout tone="warn">
              <Icon name="alert" className="mt-0.5 shrink-0" /> {error}
            </Callout>
          )}
          <Field label="Password">{(p) => <Input {...p} type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />}</Field>
          <Field label="Code">{(p) => <Input {...p} autoComplete="one-time-code" className="font-mono" value={dCode} onChange={(e) => setDCode(e.target.value)} />}</Field>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setDisabling(false)}>Cancel</Button>
            <Button type="submit" variant="danger" loading={m.disable.isPending} disabled={!pw || !dCode}>
              Turn off
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}

function PasswordForm() {
  const change = useChangePassword();
  const { toast } = useToast();
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  return (
    <form
      className="grid gap-4 sm:grid-cols-3"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const parsed = changePasswordSchema.safeParse({ currentPassword: cur, newPassword: next });
        const errs: Record<string, string> = parsed.success ? {} : Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), i.message]));
        if (next !== confirm) errs.confirm = "Passwords do not match";
        setErrors(errs);
        if (!parsed.success || errs.confirm) return;
        change.mutate(parsed.data, {
          onSuccess: (r) => {
            setCur("");
            setNext("");
            setConfirm("");
            toast(`Password changed${r.revokedSessions ? `; ${r.revokedSessions} other session(s) signed out` : ""}`);
          },
          onError: (err) => setErrors({ currentPassword: err.message }),
        });
      }}
    >
      <Field label="Current password" error={errors.currentPassword}>
        {(p) => <Input {...p} type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />}
      </Field>
      <Field label="New password" error={errors.newPassword}>
        {(p) => <Input {...p} type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />}
      </Field>
      <Field label="Confirm" error={errors.confirm}>
        {(p) => <Input {...p} type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />}
      </Field>
      <div className="flex justify-end sm:col-span-3">
        <Button type="submit" variant="primary" loading={change.isPending}>
          Change password
        </Button>
      </div>
    </form>
  );
}

function SessionsList() {
  const { data, isPending } = useSessions();
  const revoke = useRevokeOtherSessions();
  const { toast } = useToast();
  if (isPending || !data) return <Skeleton className="h-24" />;
  const browser = (ua: string | null) => {
    if (!ua) return "Unknown client";
    const b = /Firefox|Edg|Chrome|Safari/.exec(ua)?.[0]?.replace("Edg", "Edge") ?? "Browser";
    const os = /Windows|Mac OS X|Linux|Android|iPhone|iPad/.exec(ua)?.[0]?.replace("Mac OS X", "macOS") ?? "";
    return `${b}${os ? ` on ${os}` : ""}`;
  };
  return (
    <>
      <ul className="divide-y divide-line-soft border-strong">
        {data.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[13px]">
            <span className="flex items-center gap-2">
              {browser(s.userAgent)}
              {s.current && <Badge tone="accent">This session</Badge>}
            </span>
            <span className="font-mono text-xs text-muted">
              {s.ip ?? "—"} · signed in {formatRelative(s.createdAt)}
            </span>
          </li>
        ))}
      </ul>
      {data.length > 1 && (
        <div className="mt-3 flex justify-end">
          <Button loading={revoke.isPending} onClick={() => revoke.mutate(undefined, { onSuccess: (r) => toast(`Signed out ${r.revoked} other session(s)`) })}>
            Sign out other sessions
          </Button>
        </div>
      )}
    </>
  );
}

function TimezoneSetting() {
  const { data } = useGeneralSettings();
  const save = useSaveGeneralSettings();
  const { toast } = useToast();
  const [tz, setTz] = useState<string | null>(null);
  const value = tz ?? data?.timezone ?? "";
  const zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  return (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ timezone: value }, { onSuccess: () => (setTz(null), toast(`Time zone set to ${value}`)), onError: (err) => toast(err.message, "error") });
      }}
    >
      <div className="w-72">
        <Field label="Time zone" hint={`Browser: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`}>
          {(p) => (
            <>
              <Input {...p} list="tz-list" className="font-mono" value={value} onChange={(e) => setTz(e.target.value)} />
              <datalist id="tz-list">
                {zones.map((z) => (
                  <option key={z} value={z} />
                ))}
              </datalist>
            </>
          )}
        </Field>
      </div>
      <Button type="submit" variant="primary" loading={save.isPending} disabled={!value || value === data?.timezone}>
        Save
      </Button>
    </form>
  );
}
