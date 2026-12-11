import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations } from "../src/db/client";
import { serverJoinTokens } from "../src/db/schema";
import { consumeJoinToken, createJoinToken, JOIN_TOKEN_TTL_MS } from "../src/modules/agents/tokens";
import { verifyAgentSignature } from "../src/nodes/agent/hub";
import crypto from "node:crypto";

beforeAll(() => runMigrations());

describe("join tokens", () => {
  it("are single use and stored only as a hash", () => {
    const t = createJoinToken();
    const row = db.select().from(serverJoinTokens).where(eq(serverJoinTokens.id, t.id)).get()!;
    expect(row.tokenHash).not.toContain(t.token);
    expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(JOIN_TOKEN_TTL_MS - 5000);
    expect(consumeJoinToken(t.token)?.id).toBe(t.id);
    expect(consumeJoinToken(t.token)).toBeNull();
  });

  it("expire after an hour", () => {
    const t = createJoinToken();
    db.update(serverJoinTokens).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(serverJoinTokens.id, t.id)).run();
    expect(consumeJoinToken(t.token)).toBeNull();
  });

  it("can be bound to an existing server", () => {
    const t = createJoinToken("srv-1");
    expect(consumeJoinToken(t.token)?.serverId).toBe("srv-1");
  });
});

describe("agent challenge-response", () => {
  it("accepts only a signature of the nonce by the enrolled key", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    const nonce = crypto.randomBytes(32);
    const sig = crypto.sign(null, nonce, privateKey).toString("base64");
    expect(verifyAgentSignature(raw, nonce, sig)).toBe(true);
    expect(verifyAgentSignature(raw, crypto.randomBytes(32), sig)).toBe(false); // other nonce (replay)
    const other = crypto.generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    expect(verifyAgentSignature(other, nonce, sig)).toBe(false); // other key
    expect(verifyAgentSignature("not-a-key", nonce, sig)).toBe(false);
  });
});
