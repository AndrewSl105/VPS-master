import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.string().default("production"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().default(8080),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  DATA_DIR: z.string().default("/var/lib/panel"),
  MIGRATIONS_DIR: z.string().optional(),
  WEB_DIST: z.string().optional(),
  HOST_ROOT: z.string().default("/host/root"),
  HOST_PROC: z.string().default("/host/proc"),
  PANEL_VERSION: z.string().default("0.1.0"),
  PANEL_MASTER_KEY: z
    .string()
    .refine((v) => Buffer.from(v, "base64").length === 32, "PANEL_MASTER_KEY must be 32 bytes, base64"),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 chars"),
  COOKIE_SECURE: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(24 * 7),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid panel configuration:");
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join(".")}: ${issue.message}`);
  process.exit(1);
}

export const config = parsed.data;
export const masterKey = Buffer.from(config.PANEL_MASTER_KEY, "base64");
