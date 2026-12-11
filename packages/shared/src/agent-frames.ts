import { FrameType, MAX_FRAME_PAYLOAD_BYTES } from "./agent-protocol.gen";

/** A binary channel frame: `[u32 channelId BE][u8 type][payload]`. Same layout in the Go agent. */
export interface Frame {
  channel: number;
  type: FrameType;
  payload: Uint8Array;
}

const KNOWN = new Set<number>(Object.values(FrameType));

export function encodeFrame(channel: number, type: FrameType, payload: Uint8Array = new Uint8Array()): Uint8Array {
  if (!Number.isInteger(channel) || channel < 0 || channel > 0xffffffff) throw new Error(`Bad channel id ${channel}`);
  if (payload.length > MAX_FRAME_PAYLOAD_BYTES) throw new Error(`Frame payload too large (${payload.length} bytes)`);
  const out = new Uint8Array(5 + payload.length);
  new DataView(out.buffer).setUint32(0, channel, false);
  out[4] = type;
  out.set(payload, 5);
  return out;
}

export function decodeFrame(buf: Uint8Array): Frame {
  if (buf.length < 5) throw new Error("Frame too short");
  const type = buf[4]!;
  if (!KNOWN.has(type)) throw new Error(`Unknown frame type ${type}`);
  if (buf.length - 5 > MAX_FRAME_PAYLOAD_BYTES) throw new Error("Frame payload too large");
  return {
    channel: new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0, false),
    type: type as FrameType,
    payload: buf.subarray(5),
  };
}

/** Credit frames carry a u32 BE byte count. */
export function creditPayload(bytes: number): Uint8Array {
  const p = new Uint8Array(4);
  new DataView(p.buffer).setUint32(0, bytes, false);
  return p;
}

export function readCredit(payload: Uint8Array): number {
  if (payload.length !== 4) throw new Error("Bad credit payload");
  return new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, false);
}
