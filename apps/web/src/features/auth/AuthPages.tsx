import { useState, type FormEvent, type ReactNode } from "react";
import { Navigate, useNavigate } from "react-router";
import { loginSchema, PASSWORD_MIN, setupSchema } from "@panel/shared";
import type { ApiError } from "../../api/client";
import { useLogin, useMe, usePasskeyLogin, useSetup } from "../../api/hooks";
import { isCancelled, passkeysSupported } from "../../lib/passkey";
import { Button } from "../../ui/Button";
import { Callout, Skeleton } from "../../ui/Feedback";
import { Icon, Logo } from "../../ui/Icon";
import { Field, Input } from "../../ui/Input";

type Errors = Partial<Record<"email" | "password" | "confirm" | "form", string>>;

function fieldErrors(issues: { path: PropertyKey[]; message: string }[]): Errors {
  const out: Errors = {};
  for (const i of issues) {
    const key = String(i.path[0] ?? "form") as keyof Errors;
    out[key] ??= i.message;
  }
  return out;
}

function errorFromApi(err: ApiError): Errors {
  if (err.issues?.length) return fieldErrors(err.issues.map((i) => ({ path: [i.path], message: i.message })));
  return { form: err.message };
}

function AuthLayout({ title, subtitle, children }: { title: string; subtitle: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-subtle">
      <header className="flex h-16 items-center gap-2.5 border-b-[1.5px] border-line bg-bg px-5 text-base font-semibold">
        <Logo /> VPS master
      </header>
      <main className="flex flex-1 items-start justify-center px-4 py-12 sm:items-center">
        <div className="w-full max-w-[420px] border-strong bg-bg p-8 shadow-hard">
          <h1 className="text-[32px] leading-tight font-semibold tracking-[-0.02em]">{title}</h1>
          <p className="mt-2 text-muted">{subtitle}</p>
          <div className="mt-7">{children}</div>
        </div>
      </main>
    </div>
  );
}

function AuthSkeleton() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-subtle px-4">
      <Skeleton className="h-[380px] w-full max-w-[420px]" />
    </div>
  );
}

export function SetupPage() {
  const me = useMe();
  const setup = useSetup();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [errors, setErrors] = useState<Errors>({});

  if (me.isPending) return <AuthSkeleton />;
  if (me.data && !me.data.setupRequired) return <Navigate to={me.data.user ? "/" : "/login"} replace />;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = setupSchema.safeParse({ email, password });
    const errs: Errors = parsed.success ? {} : fieldErrors(parsed.error.issues);
    if (password !== confirm) errs.confirm = "Passwords do not match";
    setErrors(errs);
    if (!parsed.success || errs.confirm) return;
    setup.mutate(parsed.data, {
      onSuccess: () => navigate("/", { replace: true }),
      onError: (err) => setErrors(errorFromApi(err)),
    });
  };

  return (
    <AuthLayout
      title="Create admin"
      subtitle="First run. This account is the only one. Registration closes once it exists."
    >
      <form onSubmit={onSubmit} className="flex flex-col gap-5" noValidate>
        {errors.form && (
          <Callout tone="warn">
            <Icon name="alert" className="mt-0.5 shrink-0" /> {errors.form}
          </Callout>
        )}
        <Field label="Email" error={errors.email}>
          {(p) => (
            <Input {...p} type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
          )}
        </Field>
        <Field label="Password" error={errors.password} hint={`At least ${PASSWORD_MIN} characters. Use a password manager.`}>
          {(p) => (
            <Input {...p} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          )}
        </Field>
        <Field label="Confirm password" error={errors.confirm}>
          {(p) => (
            <Input {...p} type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          )}
        </Field>
        <Button type="submit" variant="primary" loading={setup.isPending} className="mt-1 h-10 w-full">
          Create account
        </Button>
      </form>
    </AuthLayout>
  );
}

export function LoginPage() {
  const me = useMe();
  const login = useLogin();
  const passkeyLogin = usePasskeyLogin();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [needTotp, setNeedTotp] = useState(false);
  const [errors, setErrors] = useState<Errors & { totp?: string }>({});

  if (me.isPending) return <AuthSkeleton />;
  if (me.data?.setupRequired) return <Navigate to="/setup" replace />;
  if (me.data?.user) return <Navigate to="/" replace />;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = loginSchema.safeParse({ email, password, totp: needTotp ? totp : undefined });
    if (!parsed.success) return setErrors(fieldErrors(parsed.error.issues));
    setErrors({});
    login.mutate(parsed.data, {
      onSuccess: () => navigate("/", { replace: true }),
      onError: (err) => {
        if (err.code === "totp_required") {
          setNeedTotp(true);
          return;
        }
        if (err.code === "totp_invalid") return setErrors({ totp: err.message });
        setErrors(errorFromApi(err));
      },
    });
  };

  return (
    <AuthLayout title="Sign in" subtitle={needTotp ? "Enter the code from your authenticator app, or a recovery code." : "Sign in to manage this server."}>
      <form onSubmit={onSubmit} className="flex flex-col gap-5" noValidate>
        {errors.form && (
          <Callout tone="warn">
            <Icon name="alert" className="mt-0.5 shrink-0" /> {errors.form}
          </Callout>
        )}
        {!needTotp ? (
          <>
            <Field label="Email" error={errors.email}>
              {(p) => (
                <Input {...p} type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
              )}
            </Field>
            <Field label="Password" error={errors.password}>
              {(p) => (
                <Input {...p} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              )}
            </Field>
          </>
        ) : (
          <Field label="Authentication code" error={errors.totp}>
            {(p) => (
              <Input
                {...p}
                autoComplete="one-time-code"
                inputMode="text"
                className="font-mono tracking-[0.2em]"
                value={totp}
                onChange={(e) => setTotp(e.target.value)}
                autoFocus
                placeholder="123456"
              />
            )}
          </Field>
        )}
        <Button type="submit" variant="primary" loading={login.isPending} className="mt-1 h-10 w-full">
          {needTotp ? "Verify" : "Sign in"}
        </Button>
        {needTotp && (
          <button type="button" className="cursor-pointer text-[13px] text-muted hover:text-fg" onClick={() => (setNeedTotp(false), setTotp(""), setErrors({}))}>
            ← Back
          </button>
        )}
        {!needTotp && passkeysSupported() && (
          <>
            <div className="flex items-center gap-3 text-[12px] tracking-wide text-muted uppercase">
              <span className="h-px flex-1 bg-line-soft" /> or <span className="h-px flex-1 bg-line-soft" />
            </div>
            <Button
              type="button"
              className="h-10 w-full"
              loading={passkeyLogin.isPending}
              onClick={() =>
                passkeyLogin.mutate(undefined, {
                  onSuccess: () => navigate("/", { replace: true }),
                  onError: (err) => !isCancelled(err) && setErrors({ form: err.message }),
                })
              }
            >
              <Icon name="fingerprint" size={18} /> Sign in with a passkey
            </Button>
          </>
        )}
      </form>
    </AuthLayout>
  );
}

/** Gate for the app shell: setup → login → app. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const me = useMe();
  if (me.isPending) {
    return (
      <div className="flex min-h-screen flex-col">
        <div className="h-16 border-b-[1.5px] border-line" />
        <div className="flex flex-1">
          <div className="hidden w-[280px] border-r-[1.5px] border-line bg-subtle nav:block" />
          <div className="flex-1 space-y-6 p-12">
            <Skeleton className="h-12 w-64" />
            <Skeleton className="h-40" />
          </div>
        </div>
      </div>
    );
  }
  if (me.isError) {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        <Callout tone="warn">
          <Icon name="alert" className="mt-0.5 shrink-0" /> Cannot reach the panel API. Retrying…
        </Callout>
      </div>
    );
  }
  if (me.data.setupRequired) return <Navigate to="/setup" replace />;
  if (!me.data.user) return <Navigate to="/login" replace />;
  return <>{children}</>;
}
