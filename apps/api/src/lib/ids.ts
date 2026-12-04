import crypto from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32

/** ULID: 48-bit ms timestamp + 80 bits randomness, lexicographically sortable. */
export function ulid(now = Date.now()): string {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rand = crypto.randomBytes(16);
  let random = "";
  for (let i = 0; i < 16; i++) random += ALPHABET[rand[i]! % 32];
  return time + random;
}
