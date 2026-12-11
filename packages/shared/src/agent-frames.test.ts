import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { creditPayload, decodeFrame, encodeFrame, readCredit } from "./agent-frames";
import { FrameType, MAX_FRAME_PAYLOAD_BYTES } from "./agent-protocol.gen";

const fixtures = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../proto/fixtures/frames.json"), "utf8")) as {
  frames: { name: string; channel: number; type: number; payloadHex: string; frameHex: string }[];
  invalid: { name: string; frameHex: string }[];
};
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

describe("agent binary frames (shared fixtures with the Go agent)", () => {
  for (const f of fixtures.frames) {
    it(`encodes and decodes: ${f.name}`, () => {
      expect(hex(encodeFrame(f.channel, f.type as FrameType, bytes(f.payloadHex)))).toBe(f.frameHex);
      const d = decodeFrame(bytes(f.frameHex));
      expect(d.channel).toBe(f.channel);
      expect(d.type).toBe(f.type);
      expect(hex(d.payload)).toBe(f.payloadHex);
    });
  }
  for (const f of fixtures.invalid) {
    it(`rejects: ${f.name}`, () => expect(() => decodeFrame(bytes(f.frameHex))).toThrow());
  }
  it("limits payload size and round-trips credits", () => {
    expect(() => encodeFrame(1, FrameType.Data, new Uint8Array(MAX_FRAME_PAYLOAD_BYTES + 1))).toThrow(/too large/);
    expect(readCredit(creditPayload(1 << 20))).toBe(1 << 20);
  });
});
