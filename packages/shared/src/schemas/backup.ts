import { z } from "zod";
import { isValidCron } from "../cron";

export const backupStorageSchema = z.object({
  endpoint: z.string().trim().url("Enter the S3 endpoint URL, e.g. https://s3.eu-central-1.amazonaws.com").max(300),
  region: z.string().trim().min(1).max(40).default("us-east-1"),
  bucket: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "Invalid bucket name"),
  /** Folder inside the bucket. */
  prefix: z
    .string()
    .trim()
    .max(200)
    .regex(/^[A-Za-z0-9._\-/]*$/, "Letters, digits, . _ - /")
    .transform((p) => p.replace(/^\/+|\/+$/g, ""))
    .default("panel"),
  pathStyle: z.boolean().default(true),
  accessKeyId: z.string().trim().min(1).max(200),
  /** Write-only: omitted = keep the stored one. */
  secretAccessKey: z.string().min(1).max(200).optional(),
});
export type BackupStorageInput = z.input<typeof backupStorageSchema>;

const cron = z
  .string()
  .trim()
  .refine((v) => isValidCron(v), "Invalid cron expression")
  .nullable();

export const panelBackupPolicySchema = z.object({
  schedule: cron,
  /** How many panel backups to keep (newest first). */
  keep: z.number().int().min(1).max(365),
});

export const BACKUP_TARGET_RE = /^(files|volume:[A-Za-z0-9][A-Za-z0-9_.-]*|postgres:[A-Za-z0-9][A-Za-z0-9_.-]*)$/;

export const projectBackupPolicySchema = z.object({
  enabled: z.boolean(),
  schedule: cron,
  targets: z.array(z.string().regex(BACKUP_TARGET_RE, "Invalid backup target")).max(50),
  keepDaily: z.number().int().min(0).max(365),
  keepWeekly: z.number().int().min(0).max(104),
  keepMonthly: z.number().int().min(0).max(120),
});
export type ProjectBackupPolicy = z.infer<typeof projectBackupPolicySchema>;

export const restoreSnapshotSchema = z.object({
  snapshotId: z.string().regex(/^[0-9a-f]{8,64}$/, "Invalid snapshot id"),
  target: z.string().regex(BACKUP_TARGET_RE),
  confirmName: z.string(),
});

export interface BackupSettingsDto {
  storage: (Omit<z.infer<typeof backupStorageSchema>, "secretAccessKey"> & { hasSecret: boolean }) | null;
  /** age recipient (public key) of the backup key; null = no key yet. */
  recipient: string | null;
  panel: { schedule: string | null; keep: number };
}

export interface BackupRunDto {
  id: string;
  kind: "panel" | "project" | "restore";
  projectId: string | null;
  serverId: string | null;
  trigger: "schedule" | "manual";
  status: "running" | "ok" | "failed";
  startedAt: string;
  finishedAt: string | null;
  bytes: number | null;
  objectKey: string | null;
  results: { target: string; snapshotId?: string; bytesAdded?: number; error?: string }[];
  log: string | null;
  error: string | null;
}

export interface PanelBackupDto {
  key: string;
  size: number;
  createdAt: string;
}

/** A target a project could back up, as found on its server. */
export interface BackupTargetDto {
  target: string;
  label: string;
  kind: "files" | "volume" | "postgres";
  note: string | null;
}

export interface SnapshotDto {
  id: string;
  shortId: string;
  time: string;
  target: string;
  host: string;
}
