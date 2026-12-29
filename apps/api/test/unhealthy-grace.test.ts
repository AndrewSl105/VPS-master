import { describe, expect, it } from "vitest";
import { UNHEALTHY_GRACE_MS, unhealthyExpired } from "../src/modules/deploy/pipeline";

describe("unhealthy grace", () => {
  it("gives a briefly unhealthy container time to recover", () => {
    expect(unhealthyExpired(1_000, 1_000)).toBe(false);
    expect(unhealthyExpired(1_000, 1_000 + UNHEALTHY_GRACE_MS - 1)).toBe(false);
  });

  it("fails once the grace period is over", () => {
    expect(unhealthyExpired(1_000, 1_000 + UNHEALTHY_GRACE_MS)).toBe(true);
    expect(unhealthyExpired(0, 5_000, 5_000)).toBe(true);
  });
});
