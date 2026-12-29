import { z } from "zod";
import { isValidCron } from "../cron";
import { BRANCH_RE, ENV_KEY_RE, HOSTNAME_RE, SLUG_RE } from "../validators";

/** Relative path inside the repo: no leading slash, no "..", conservative charset. */
export const relPathSchema = z
  .string()
  .trim()
  .max(200)
  .regex(/^(?!\/)[A-Za-z0-9._\-/]+$/, "Use a relative path (letters, digits, . _ - /)")
  .refine((p) => !p.split("/").includes(".."), "Path must not contain ..");

export const repoUrlSchema = z
  .string()
  .trim()
  .max(500)
  .regex(
    /^(https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._\-/]+?(\.git)?|git@[A-Za-z0-9.-]+:[A-Za-z0-9._\-/]+?(\.git)?|ssh:\/\/git@[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._\-/]+?(\.git)?)\/?$/,
    "Use https://host/owner/repo or git@host:owner/repo.git",
  );

export const authTypeSchema = z.enum(["public", "deploy_key", "github_token"]);
export type AuthType = z.infer<typeof authTypeSchema>;

export const branchSchema = z.string().trim().regex(BRANCH_RE, "Invalid branch name");

export const envInputVarSchema = z.object({
  key: z.string().regex(ENV_KEY_RE, "Invalid variable name"),
  value: z.string().max(64 * 1024),
  isSecret: z.boolean(),
});
export type EnvInputVar = z.infer<typeof envInputVarSchema>;

/**
 * A variable in a save request. Secret values the client never saw are sent as
 * `{ keep: true }` (optionally under a new key via `fromKey`) instead of a value.
 */
export const envSaveVarSchema = z.union([
  envInputVarSchema,
  z.object({
    key: z.string().regex(ENV_KEY_RE, "Invalid variable name"),
    keep: z.literal(true),
    fromKey: z.string().regex(ENV_KEY_RE).optional(),
    isSecret: z.boolean(),
  }),
]);
export type EnvSaveVar = z.infer<typeof envSaveVarSchema>;

export const envSaveSchema = z.object({
  vars: z.array(envSaveVarSchema).max(1000),
  groupIds: z.array(z.string()).max(50).optional(),
  redeploy: z.boolean().default(false),
});
export type EnvSaveInput = z.input<typeof envSaveSchema>;

export const envGroupSchema = z.object({
  name: z.string().trim().min(1, "Required").max(60),
  description: z.string().trim().max(300).optional(),
});

/** A path as listed by GET /projects/:id/env-files/scan (never used as is: it must match a listed or managed file). */
export const envFileSchema = z.object({ path: z.string().min(1).max(500) });
export const envFileImportSchema = envFileSchema.extend({ confirmHash: z.string().max(64).optional() });

export const revealSchema = z.object({
  scope: z.union([z.object({ projectId: z.string(), file: z.string().max(500).optional() }), z.object({ envGroupId: z.string() })]),
  key: z.string().regex(ENV_KEY_RE),
  versionId: z.string().optional(),
});

export const createProjectSchema = z.object({
  name: z.string().trim().min(1, "Required").max(60),
  slug: z.string().trim().regex(SLUG_RE, "Lowercase letters, digits and dashes (max 40)").optional(),
  repoUrl: repoUrlSchema,
  branch: branchSchema.default("main"),
  composePath: relPathSchema.default("docker-compose.yml"),
  rootDir: relPathSchema.default("."),
  authType: authTypeSchema,
  /** Server to deploy to (default: the local server). */
  serverId: z.string().trim().min(1).max(64).optional(),
});
export type CreateProjectInput = z.input<typeof createProjectSchema>;

export const updateProjectSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    repoUrl: repoUrlSchema,
    branch: branchSchema,
    composePath: relPathSchema,
    rootDir: relPathSchema,
    autoDeploy: z.boolean(),
    cancelQueuedOnNewTrigger: z.boolean(),
    healthTimeoutSec: z.number().int().min(10).max(1800),
  })
  .partial();
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;

export const deployRequestSchema = z.object({
  mode: z.enum(["latest", "redeploy"]).default("latest"),
});

export const projectActionSchema = z.object({
  action: z.enum(["restart", "stop", "start"]),
});

export const deleteProjectSchema = z.object({
  confirmName: z.string(),
  removeVolumes: z.boolean().default(false),
  removeImages: z.boolean().default(false),
});

export const githubTokenSchema = z.object({
  token: z.string().trim().min(10, "Paste a GitHub token").max(500),
});

/** Turn a pasted repo name/URL into the form the auth method needs. */
export function normalizeRepoUrl(url: string, authType: AuthType): string {
  const u = url.trim().replace(/\/+$/, "");
  const gh = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?$/.exec(u);
  if (!gh) return u;
  const [, owner, repo] = gh;
  return authType === "deploy_key" ? `git@github.com:${owner}/${repo}.git` : `https://github.com/${owner}/${repo}.git`;
}

/** https web link for display, when we can derive one. */
export function repoWebUrl(url: string): string | null {
  const m = /^(?:https:\/\/|git@|ssh:\/\/git@)([^/:]+)[:/](.+?)(?:\.git)?$/.exec(url);
  return m ? `https://${m[1]}/${m[2]}` : null;
}

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "project"
  );
}

export const containerActionSchema = z.enum(["start", "stop", "restart", "kill", "remove"]);

export const pruneSchema = z.object({
  category: z.enum(["dangling-images", "stopped-containers", "build-cache", "unused-volumes"]),
});

export const generalSettingsSchema = z
  .object({
    terminalEnabled: z.boolean(),
    hostTerminalEnabled: z.boolean(),
    timezone: z.string().min(1).max(64),
  })
  .partial();

// ───────────── Cleanup ─────────────

const days = z.number().int().min(1).max(3650).nullable();

export const cleanupPolicySchema = z.object({
  /** cron, evaluated in Settings time zone; null = never runs on a schedule. */
  schedule: z
    .string()
    .trim()
    .max(100)
    .nullable()
    .refine((v) => v === null || isValidCron(v), "Invalid cron expression"),
  danglingImages: z.boolean(),
  keepSnapshots: z.number().int().min(1).max(100).nullable(),
  stoppedContainersOlderThanDays: days,
  buildCacheOlderThanDays: days,
  buildCacheMaxGb: z.number().min(0.1).max(10_000).nullable(),
  unusedImagesOlderThanDays: days,
});
export type CleanupPolicyInput = z.infer<typeof cleanupPolicySchema>;

export const projectCleanupSchema = z.object({
  keepSnapshots: z.number().int().min(1).max(100).nullable(),
});

// ───────────── Domains ─────────────

export const hostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(HOSTNAME_RE, "Enter a hostname like app.example.com");

/** Route options. null / false keep the default behaviour (no limit, Caddy default timeouts, no auth). */
export const domainOptionsSchema = z.object({
  maxBodyMb: z.number().positive().max(100_000).nullable().optional(),
  readTimeoutSec: z.number().int().min(1).max(86_400).nullable().optional(),
  writeTimeoutSec: z.number().int().min(1).max(86_400).nullable().optional(),
  redirectWww: z.boolean().optional(),
  /** Set credentials, or null to remove basic auth. Password is hashed (bcrypt) server-side. */
  basicAuth: z
    .object({
      username: z.string().trim().min(1).max(64).regex(/^[^:\s]+$/, "No spaces or colons"),
      password: z.string().min(8, "At least 8 characters").max(256),
    })
    .nullable()
    .optional(),
});
export type DomainOptions = z.infer<typeof domainOptionsSchema>;

/** Preset for object storage (S3 / MinIO): large uploads from browsers, long transfers. */
export const S3_DOMAIN_PRESET = { maxBodyMb: null, readTimeoutSec: 3600, writeTimeoutSec: 3600 } as const;

export const domainSchema = z
  .object({
    serviceName: z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, "Invalid service name"),
    containerPort: z.number().int().min(1).max(65535),
    hostname: hostnameSchema,
  })
  .extend(domainOptionsSchema.shape);
export type DomainInput = z.infer<typeof domainSchema>;

export const domainUpdateSchema = z
  .object({
    serviceName: z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, "Invalid service name"),
    containerPort: z.number().int().min(1).max(65535),
    enabled: z.boolean(),
  })
  .partial()
  .extend(domainOptionsSchema.shape);
export type DomainUpdate = z.infer<typeof domainUpdateSchema>;

// ───────────── API tokens ─────────────

export const apiTokenScopeSchema = z.enum(["read", "deploy", "admin"]);
export type ApiTokenScope = z.infer<typeof apiTokenScopeSchema>;

export const createApiTokenSchema = z.object({
  name: z.string().trim().min(1, "Required").max(60),
  scope: apiTokenScopeSchema,
  expiresInDays: z.number().int().min(1).max(3650).nullable(),
});

/** A container a deploy replaced, whose last log lines the panel kept (GET /projects/:id/previous-logs). */
export interface PreviousLogMetaDto {
  /** File id, used to read the lines. */
  id: string;
  service: string;
  containerName: string;
  containerId: string;
  image: string;
  /** The deploy that replaced it. */
  deploymentId: string;
  replacedAt: string;
  /** "running" if it was still up when replaced, otherwise its last state (exited, dead, …). */
  state: string;
  exitCode: number | null;
  lineCount: number;
}

export interface PreviousLogLineDto {
  /** ISO timestamp from Docker, when the line had one. */
  t: string | null;
  stream: "out" | "err";
  text: string;
}

export interface PreviousLogDto extends PreviousLogMetaDto {
  lines: PreviousLogLineDto[];
}
