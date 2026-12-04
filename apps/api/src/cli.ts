/**
 * Recovery CLI, run inside the panel container:
 *   docker exec panel node dist/cli.js users
 *   docker exec panel node dist/cli.js reset-2fa [email]
 *   docker exec -it panel node dist/cli.js reset-password <email>
 * (install.sh --reset-2fa / --reset-password wrap these.)
 */
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { db, runMigrations } from "./db/client";
import { auditLog, sessions, users } from "./db/schema";
import { ulid } from "./lib/ids";
import { disableTotp, hashPassword } from "./modules/auth/service";

function logAudit(action: string, userId: string) {
  db.insert(auditLog).values({ id: ulid(), userId, ip: "cli", action, meta: { via: "cli" } }).run();
}

function pickUser(email?: string) {
  const all = db.select().from(users).all();
  const u = email ? all.find((x) => x.email === email.toLowerCase()) : all.length === 1 ? all[0] : undefined;
  if (!u) {
    console.error(email ? `No user ${email}` : `Specify an email (users: ${all.map((x) => x.email).join(", ")})`);
    process.exit(1);
  }
  return u;
}

async function main() {
  runMigrations();
  const [cmd, arg] = process.argv.slice(2);
  switch (cmd) {
    case "users":
      for (const u of db.select().from(users).all()) console.log(`${u.email}\t2fa=${u.totpSecretEnc ? "on" : "off"}`);
      break;
    case "reset-2fa": {
      const u = pickUser(arg);
      disableTotp(u.id);
      logAudit("auth.2fa_disabled", u.id);
      console.log(`Two-factor authentication disabled for ${u.email}. Sign in with the password, then set it up again.`);
      break;
    }
    case "reset-password": {
      const u = pickUser(arg);
      const password = crypto.randomBytes(18).toString("base64url");
      db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, u.id)).run();
      db.delete(sessions).where(eq(sessions.userId, u.id)).run();
      logAudit("auth.password_changed", u.id);
      console.log(`New password for ${u.email}: ${password}\nAll sessions were signed out. Change it in Settings → Security after signing in.`);
      break;
    }
    default:
      console.log("Usage: node dist/cli.js users | reset-2fa [email] | reset-password <email>");
      process.exit(cmd ? 1 : 0);
  }
}

void main();
