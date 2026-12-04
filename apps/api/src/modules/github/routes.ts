import type { FastifyInstance } from "fastify";
import { githubTokenSchema, type GithubRepo, type GithubSettings } from "@panel/shared";
import { audit } from "../../lib/audit";
import { HttpError } from "../../lib/errors";
import { getSecretSetting, getSetting, setSecretSetting, setSetting } from "../settings/service";

async function gh<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "self-hosted-panel",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401) throw new HttpError(400, "github_auth", "GitHub rejected the token");
  if (!res.ok) throw new HttpError(502, "github_error", `GitHub API error (${res.status})`);
  return (await res.json()) as T;
}

export async function githubRoutes(app: FastifyInstance) {
  app.get("/settings/github", async (): Promise<GithubSettings> => {
    const connected = !!getSecretSetting("github_token");
    return { connected, login: connected ? getSetting<string | null>("github_login", null) : null };
  });

  app.put("/settings/github", async (req): Promise<GithubSettings> => {
    const { token } = githubTokenSchema.parse(req.body);
    const user = await gh<{ login: string }>(token, "/user");
    setSecretSetting("github_token", token);
    setSetting("github_login", user.login);
    audit(req, { action: "settings.github_token_set", meta: { login: user.login } });
    return { connected: true, login: user.login };
  });

  app.delete("/settings/github", async (req): Promise<GithubSettings> => {
    setSecretSetting("github_token", null);
    setSetting("github_login", null);
    audit(req, { action: "settings.github_token_removed" });
    return { connected: false, login: null };
  });

  app.get("/github/repos", async (): Promise<GithubRepo[]> => {
    const token = getSecretSetting("github_token");
    if (!token) throw new HttpError(400, "github_not_connected", "Add a GitHub token in Settings → GitHub");
    type R = { full_name: string; private: boolean; default_branch: string; clone_url: string; updated_at: string };
    const repos: R[] = [];
    for (let page = 1; page <= 5; page++) {
      const batch = await gh<R[]>(token, `/user/repos?per_page=100&sort=updated&page=${page}`);
      repos.push(...batch);
      if (batch.length < 100) break;
    }
    return repos.map((r) => ({
      fullName: r.full_name,
      private: r.private,
      defaultBranch: r.default_branch,
      cloneUrl: r.clone_url,
      updatedAt: r.updated_at,
    }));
  });
}
