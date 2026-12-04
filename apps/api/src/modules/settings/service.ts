import { eq } from "drizzle-orm";
import { db } from "../../db/client";
import { settings } from "../../db/schema";
import { decrypt, encrypt } from "../../lib/crypto";

export function getSetting<T>(key: string, fallback: T): T {
  const row = db.select().from(settings).where(eq(settings.key, key)).get();
  return row?.value === undefined || row.value === null ? fallback : (row.value as T);
}

export function setSetting(key: string, value: unknown) {
  db.insert(settings)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } })
    .run();
}

export function getSecretSetting(key: string): string | null {
  const row = db.select().from(settings).where(eq(settings.key, key)).get();
  return row?.valueEnc ? decrypt(row.valueEnc) : null;
}

export function setSecretSetting(key: string, value: string | null) {
  if (value === null) {
    db.delete(settings).where(eq(settings.key, key)).run();
    return;
  }
  const valueEnc = encrypt(value);
  db.insert(settings)
    .values({ key, valueEnc, updatedAt: new Date() })
    .onConflictDoUpdate({ target: settings.key, set: { valueEnc, updatedAt: new Date() } })
    .run();
}
