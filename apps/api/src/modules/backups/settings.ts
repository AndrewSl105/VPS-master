import { Encrypter, generateX25519Identity, identityToRecipient } from "age-encryption";
import { backupStorageSchema, panelBackupPolicySchema, type BackupSettingsDto } from "@panel/shared";
import { randomToken } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { S3Client, type S3Config } from "../../lib/s3/client";
import { getSecretSetting, getSetting, setSecretSetting, setSetting } from "../settings/service";

type Storage = Omit<ReturnType<typeof backupStorageSchema.parse>, "secretAccessKey">;

const K = {
  storage: "backup_storage",
  secret: "backup_storage_secret",
  recipient: "backup_recipient",
  restic: "backup_restic_password",
  /** Recipient the restic password escrow in S3 was last encrypted for. */
  escrow: "backup_restic_escrow_recipient",
  panel: "backup_panel_policy",
} as const;

export function backupSettings(): BackupSettingsDto {
  const storage = getSetting<Storage | null>(K.storage, null);
  return {
    storage: storage ? { ...storage, hasSecret: !!getSecretSetting(K.secret) } : null,
    recipient: getSetting<string | null>(K.recipient, null),
    panel: getSetting(K.panel, { schedule: "30 3 * * *", keep: 14 }),
  };
}

export function saveStorage(input: unknown) {
  const body = backupStorageSchema.parse(input);
  const { secretAccessKey, ...rest } = body;
  if (!secretAccessKey && !getSecretSetting(K.secret)) throw new HttpError(400, "validation", "Enter the secret access key");
  setSetting(K.storage, rest);
  if (secretAccessKey) setSecretSetting(K.secret, secretAccessKey);
  return backupSettings();
}

export function savePanelPolicy(input: unknown) {
  setSetting(K.panel, panelBackupPolicySchema.parse(input));
  return backupSettings();
}

/** Storage with its secret, for clients (S3, restic). Throws when not configured. */
export function storageConfig(): Storage & { secretAccessKey: string } {
  const storage = getSetting<Storage | null>(K.storage, null);
  const secretAccessKey = getSecretSetting(K.secret);
  if (!storage || !secretAccessKey) throw new HttpError(409, "no_storage", "Set up the backup storage first (Settings → Backups)");
  return { ...storage, secretAccessKey };
}

export function s3Client(): { client: S3Client; prefix: string } {
  const s = storageConfig();
  const cfg: S3Config = { endpoint: s.endpoint, region: s.region, bucket: s.bucket, accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey, pathStyle: s.pathStyle };
  return { client: new S3Client(cfg), prefix: s.prefix };
}

/** Write, read back and delete a test object. */
export async function testStorage(input?: unknown) {
  const body = input ? backupStorageSchema.parse(input) : null;
  const s = body ? { ...body, secretAccessKey: body.secretAccessKey ?? getSecretSetting(K.secret) ?? "" } : storageConfig();
  const client = new S3Client({ endpoint: s.endpoint, region: s.region, bucket: s.bucket, accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey, pathStyle: s.pathStyle }, { attempts: 2 });
  await client.probe(s.prefix);
}

/**
 * New backup key (age X25519). The secret identity is returned once and never stored: without it the
 * panel backups can't be decrypted. Only the public recipient is kept.
 */
export async function createBackupKey(opts: { replace?: boolean } = {}) {
  if (getSetting<string | null>(K.recipient, null) && !opts.replace) {
    throw new HttpError(409, "key_exists", "A backup key already exists. Replacing it means backups made so far need the old key to restore.");
  }
  const identity = await generateX25519Identity();
  const recipient = await identityToRecipient(identity);
  setSetting(K.recipient, recipient);
  // The restic password escrow follows the key: re-encrypt it for the new one (best effort; the next
  // project backup retries).
  if (getSecretSetting(K.restic) && getSetting(K.storage, null)) await resticPassword().catch(() => undefined);
  return { identity, recipient };
}

export function backupRecipient(): string {
  const r = getSetting<string | null>(K.recipient, null);
  if (!r) throw new HttpError(409, "no_key", "Create the backup key first (Settings → Backups)");
  return r;
}

/** Object holding the restic password, age-encrypted for the backup key. */
export const resticEscrowKey = (prefix: string) => `${prefix ? `${prefix}/` : ""}restic/password.age`;

/**
 * Password of the restic repositories (one per server), generated once. It lives in panel.db AND, so
 * that the backup key alone recovers project backups even if the panel died before its first own
 * backup, in S3 as <prefix>/restic/password.age encrypted for the backup key (re-uploaded when the key
 * changes). Recover it with: age -d -i key.txt password.age
 */
export async function resticPassword(): Promise<string> {
  const recipient = backupRecipient();
  let p = getSecretSetting(K.restic);
  if (!p) {
    p = randomToken(32);
    setSecretSetting(K.restic, p);
  }
  if (getSetting<string | null>(K.escrow, null) !== recipient) {
    const { client, prefix } = s3Client();
    const e = new Encrypter();
    e.addRecipient(recipient);
    await client.putObject(resticEscrowKey(prefix), Buffer.from(await e.encrypt(`RESTIC_PASSWORD=${p}\n`)));
    setSetting(K.escrow, recipient);
  }
  return p;
}
