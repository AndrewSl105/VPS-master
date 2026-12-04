import { useState, type FormEvent } from "react";
import { useGithubSettings, useSaveGithubToken } from "../../api/hooks";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Section } from "../../ui/Controls";
import { Skeleton } from "../../ui/Feedback";
import { Field, Input } from "../../ui/Input";
import { useToast } from "../../ui/Toast";

export function GithubSettingsPage() {
  const { data, isPending } = useGithubSettings();
  const save = useSaveGithubToken();
  const { toast } = useToast();
  const [token, setToken] = useState("");
  const [error, setError] = useState<string>();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    save.mutate(token, {
      onSuccess: (d) => {
        setToken("");
        toast(`Connected as @${d.login}`);
      },
      onError: (err) => setError(err.message),
    });
  };

  return (
    <div className="max-w-[760px]">
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">GitHub</h1>
      <p className="mt-2 text-muted">
        Optional. A token lets you pick repositories from a list. Deploy keys (per repository) need no token.
      </p>

      <Section
        title="Access token"
        className="mt-8"
        aside={
          isPending ? (
            <Skeleton className="h-6 w-32" />
          ) : data?.connected ? (
            <Badge tone="live">Connected as @{data.login}</Badge>
          ) : (
            <Badge tone="neutral">Not connected</Badge>
          )
        }
      >
        <ol className="mb-5 list-decimal space-y-1 pl-5 text-[13px] text-muted">
          <li>
            Create a{" "}
            <a className="text-accent" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">
              fine-grained personal access token
            </a>
            .
          </li>
          <li>Repository access: the repositories you want to deploy. Permissions: Contents → Read-only (Metadata is added automatically).</li>
          <li>Paste it below. It is stored encrypted and never shown again.</li>
        </ol>
        <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
          <Field label={data?.connected ? "Replace token" : "Token"} error={error}>
            {(p) => (
              <Input {...p} type="password" className="font-mono" value={token} onChange={(e) => setToken(e.target.value)} placeholder="github_pat_…" autoComplete="off" />
            )}
          </Field>
          <div className="flex justify-end gap-2">
            {data?.connected && (
              <Button
                variant="ghost"
                onClick={() => save.mutate(null, { onSuccess: () => toast("GitHub token removed") })}
                disabled={save.isPending}
              >
                Remove token
              </Button>
            )}
            <Button type="submit" variant="primary" loading={save.isPending} disabled={!token}>
              Save & verify
            </Button>
          </div>
        </form>
      </Section>
    </div>
  );
}
