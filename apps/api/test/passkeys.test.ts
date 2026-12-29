import crypto from "node:crypto";
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import type { FastifyRequest } from "fastify";
import { beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations } from "../src/db/client";
import { passkeys, users } from "../src/db/schema";
import {
  authenticationOptions,
  deletePasskey,
  listPasskeys,
  registerPasskey,
  registrationOptions,
  relyingParty,
  verifyPasskey,
} from "../src/modules/auth/passkeys";

// PANEL_DOMAIN is panel.example.com in test/setup.ts.
const ORIGIN = "https://panel.example.com";
const req = (origin = ORIGIN, host = new URL(origin).host) =>
  ({ headers: { origin, host } }) as unknown as FastifyRequest;
const b64u = (b: Uint8Array | Buffer) => isoBase64URL.fromBuffer(new Uint8Array(b));
type Cbor = Parameters<typeof isoCBOR.encode>[0];
const sha256 = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest();

/** A software authenticator (P-256, "none" attestation) that always verifies the user, like Touch ID. */
class SoftAuthenticator {
  private key = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  readonly credentialId = crypto.randomBytes(16);
  private count = 0;
  constructor(private rpId = "panel.example.com") {}

  private cosePublicKey(): Uint8Array {
    const jwk = this.key.publicKey.export({ format: "jwk" }) as { x: string; y: string };
    return isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, isoBase64URL.toBuffer(jwk.x)],
        [-3, isoBase64URL.toBuffer(jwk.y)],
      ]),
    );
  }

  private authData(flags: number, attested: boolean): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(++this.count);
    const parts = [sha256(this.rpId), Buffer.from([flags]), counter];
    if (attested) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(this.credentialId.length);
      parts.push(Buffer.alloc(16), len, this.credentialId, Buffer.from(this.cosePublicKey()));
    }
    return Buffer.concat(parts);
  }

  register(challenge: string, origin = ORIGIN) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin }));
    const attestationObject = isoCBOR.encode(
      new Map<string | number, Cbor>([
        ["fmt", "none"],
        ["attStmt", new Map<string | number, Cbor>()],
        ["authData", new Uint8Array(this.authData(0x45, true))],
      ]),
    );
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(clientDataJSON),
        attestationObject: b64u(attestationObject),
        transports: ["internal"],
      },
    };
  }

  sign(challenge: string, origin = ORIGIN, flags = 0x05) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin }));
    const authData = this.authData(flags, false);
    const signature = crypto.sign(
      "sha256",
      Buffer.concat([authData, sha256(clientDataJSON)]),
      this.key.privateKey,
    );
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(clientDataJSON),
        authenticatorData: b64u(authData),
        signature: b64u(signature),
      },
    };
  }
}

const alice = { id: "u-alice", email: "alice@example.com" };
const bob = { id: "u-bob", email: "bob@example.com" };

describe("relyingParty", () => {
  it("is the panel's domain, from the request's origin", () => {
    expect(relyingParty(req())).toEqual({ rpID: "panel.example.com", origin: ORIGIN });
  });
  it("refuses plain HTTP, another domain, a mismatched Host and a missing Origin", () => {
    expect(() => relyingParty(req("http://panel.example.com"))).toThrow(/HTTPS/);
    expect(() => relyingParty(req("https://evil.example.net"))).toThrow(/panel\.example\.com/);
    expect(() => relyingParty(req(ORIGIN, "other.example.com"))).toThrow(/Cross-origin/);
    expect(() =>
      relyingParty({ headers: { host: "panel.example.com" } } as unknown as FastifyRequest),
    ).toThrow(/Origin/);
  });
  it("allows localhost for development", () => {
    expect(relyingParty(req("http://localhost:5173")).rpID).toBe("localhost");
  });
});

describe("passkeys: register, sign in, sudo", () => {
  const device = new SoftAuthenticator();

  beforeAll(() => {
    runMigrations();
    db.insert(users)
      .values([
        { ...alice, passwordHash: "x" },
        { ...bob, passwordHash: "x" },
      ])
      .run();
  });

  it("registers a passkey after a fresh challenge", async () => {
    const opts = await registrationOptions(req(), alice);
    expect(opts.authenticatorSelection).toMatchObject({
      residentKey: "required",
      userVerification: "required",
    });
    const p = await registerPasskey(
      req(),
      alice.id,
      "MacBook · Safari",
      device.register(opts.challenge) as never,
    );
    expect(p.name).toBe("MacBook · Safari");
    expect(listPasskeys(alice.id)).toHaveLength(1);
  });

  it("signs in with it (no email, no password) and remembers the use", async () => {
    const opts = await authenticationOptions(req(), "login", null);
    expect(opts.allowCredentials ?? []).toEqual([]); // discoverable: the device picks the account
    const user = await verifyPasskey(req(), "login", null, device.sign(opts.challenge) as never);
    expect(user).toMatchObject({ id: alice.id, email: alice.email, passkeyName: "MacBook · Safari" });
    const row = db.select().from(passkeys).all()[0]!;
    expect(row.lastUsedAt).not.toBeNull();
    expect(row.counter).toBeGreaterThan(0);
  });

  it("a challenge works once", async () => {
    const opts = await authenticationOptions(req(), "login", null);
    await verifyPasskey(req(), "login", null, device.sign(opts.challenge) as never);
    await expect(
      verifyPasskey(req(), "login", null, device.sign(opts.challenge) as never),
    ).rejects.toMatchObject({ code: "passkey_invalid" });
  });

  it("a sign-in challenge can't unlock sudo, and sudo needs the user's own passkey", async () => {
    const login = await authenticationOptions(req(), "login", null);
    await expect(
      verifyPasskey(req(), "sudo", alice.id, device.sign(login.challenge) as never),
    ).rejects.toMatchObject({ code: "passkey_invalid" });
    await expect(authenticationOptions(req(), "sudo", bob.id)).rejects.toMatchObject({ code: "no_passkeys" });
    const sudo = await authenticationOptions(req(), "sudo", alice.id);
    expect(sudo.allowCredentials?.map((c) => c.id)).toEqual([b64u(device.credentialId)]);
    await expect(
      verifyPasskey(req(), "sudo", bob.id, device.sign(sudo.challenge) as never),
    ).rejects.toMatchObject({ code: "passkey_invalid" });
    const ok = await authenticationOptions(req(), "sudo", alice.id);
    await expect(
      verifyPasskey(req(), "sudo", alice.id, device.sign(ok.challenge) as never),
    ).resolves.toMatchObject({ id: alice.id });
  });

  it("requires user verification (the fingerprint), not just presence", async () => {
    const opts = await authenticationOptions(req(), "login", null);
    await expect(
      verifyPasskey(req(), "login", null, device.sign(opts.challenge, ORIGIN, 0x01) as never),
    ).rejects.toMatchObject({ code: "passkey_invalid" });
  });

  it("rejects a response made for another site", async () => {
    const opts = await authenticationOptions(req(), "login", null);
    await expect(
      verifyPasskey(req(), "login", null, device.sign(opts.challenge, "https://phish.example.net") as never),
    ).rejects.toMatchObject({ code: "passkey_invalid" });
  });

  it("an unknown or removed passkey can't sign in", async () => {
    const stranger = new SoftAuthenticator();
    const opts = await authenticationOptions(req(), "login", null);
    await expect(
      verifyPasskey(req(), "login", null, stranger.sign(opts.challenge) as never),
    ).rejects.toMatchObject({ code: "passkey_invalid" });
    deletePasskey(alice.id, listPasskeys(alice.id)[0]!.id);
    const again = await authenticationOptions(req(), "login", null);
    await expect(
      verifyPasskey(req(), "login", null, device.sign(again.challenge) as never),
    ).rejects.toMatchObject({ code: "passkey_invalid" });
  });
});
