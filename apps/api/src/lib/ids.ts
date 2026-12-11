import crypto from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32

let lastTime = -1;
let lastRandom: number[] = [];

/**
 * ULID: 48-bit ms timestamp + 80 bits randomness, lexicographically sortable. Monotonic within a
 * millisecond (the random part is incremented), so ids created in order also sort in order.
 */
export function ulid(now = Date.now()): string {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let digits: number[];
  if (now === lastTime) {
    digits = [...lastRandom];
    let i = digits.length - 1;
    while (i >= 0 && digits[i] === 31) digits[i--] = 0;
    if (i >= 0) digits[i]!++;
  } else {
    const rand = crypto.randomBytes(16);
    digits = Array.from(rand, (b) => b % 32);
    // Leave headroom so increments within the same ms never wrap.
    digits[0] = digits[0]! & 0x0f;
  }
  lastTime = now;
  lastRandom = digits;
  return time + digits.map((d) => ALPHABET[d]).join("");
}
