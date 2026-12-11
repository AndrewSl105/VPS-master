import { Duplex } from "node:stream";
import { CHANNEL_WINDOW_BYTES, creditPayload, decodeFrame, encodeFrame, FrameType, MAX_FRAME_PAYLOAD_BYTES, readCredit, type ExecExit } from "@panel/shared";

export type SendBinary = (frame: Uint8Array) => Promise<void>;

/**
 * A multiplexed byte channel to the agent, as a Node Duplex (pipe-able into dockerode, tar, xterm).
 * Mirrors agent/internal/mux: we may send at most the credit the agent granted; we grant credit back
 * as our consumer reads (so a slow reader slows the agent down instead of buffering without bound).
 *
 * Events besides the Duplex ones: "stderr" (Buffer), "exit" (ExecExit).
 */
export class AgentChannel extends Duplex {
  private window = CHANNEL_WINDOW_BYTES;
  private waiting: (() => void) | null = null;
  private uncredited = 0;
  private finished = false;

  constructor(
    readonly id: number,
    private readonly sendFrame: SendBinary,
    private readonly onGone: (id: number) => void,
  ) {
    super({ highWaterMark: CHANNEL_WINDOW_BYTES / 4 });
    // A lost connection destroys every channel with an error; one nobody listens to must not crash the panel.
    this.on("error", () => {});
  }

  /** Incoming frame for this channel (called by the session). */
  handle(type: FrameType, payload: Uint8Array) {
    switch (type) {
      case FrameType.Data:
        this.uncredited += payload.length;
        this.push(Buffer.from(payload));
        if (this.uncredited >= CHANNEL_WINDOW_BYTES / 4 && this.readableLength < this.readableHighWaterMark) this.grant();
        break;
      case FrameType.Stderr:
        this.uncredited += payload.length;
        this.emit("stderr", Buffer.from(payload));
        this.grant(); // stderr is consumed on emit
        break;
      case FrameType.End:
        this.push(null);
        break;
      case FrameType.Exit:
        this.emit("exit", JSON.parse(Buffer.from(payload).toString("utf8")) as ExecExit);
        break;
      case FrameType.Credit:
        this.window += readCredit(payload);
        this.waiting?.();
        break;
      case FrameType.Error:
        this.destroy(new Error(Buffer.from(payload).toString("utf8") || "Channel error on the server"));
        break;
    }
  }

  private grant() {
    if (this.uncredited <= 0 || this.destroyed) return;
    const n = this.uncredited;
    this.uncredited = 0;
    void this.sendFrame(encodeFrame(this.id, FrameType.Credit, creditPayload(n))).catch(() => {});
  }

  override _read() {
    this.grant();
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void) {
    void this.writeAll(chunk).then(() => cb(), (err: Error) => cb(err));
  }

  private async writeAll(chunk: Buffer) {
    let off = 0;
    while (off < chunk.length) {
      while (this.window <= 0) {
        if (this.destroyed) throw new Error("Channel closed");
        await new Promise<void>((r) => (this.waiting = r));
        this.waiting = null;
      }
      const n = Math.min(chunk.length - off, this.window, MAX_FRAME_PAYLOAD_BYTES);
      this.window -= n;
      await this.sendFrame(encodeFrame(this.id, FrameType.Data, chunk.subarray(off, off + n)));
      off += n;
    }
  }

  override _final(cb: (err?: Error | null) => void) {
    this.sendFrame(encodeFrame(this.id, FrameType.End)).then(() => cb(), (err: Error) => cb(err));
  }

  resize(cols: number, rows: number) {
    void this.sendFrame(encodeFrame(this.id, FrameType.Resize, Buffer.from(JSON.stringify({ cols, rows })))).catch(() => {});
  }

  signal(sig: "TERM" | "KILL") {
    void this.sendFrame(encodeFrame(this.id, FrameType.Signal, Buffer.from(sig))).catch(() => {});
  }

  /** Connection gone: end the stream with an error. */
  lost() {
    if (!this.destroyed) this.destroy(new Error("Lost connection to the server"));
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void) {
    this.waiting?.();
    if (!this.finished) {
      this.finished = true;
      // Tell the agent to drop its side (socket, PTY, tar) unless it ended normally.
      if (!this.readableEnded || !this.writableFinished) {
        void this.sendFrame(encodeFrame(this.id, FrameType.Error, Buffer.from("closed by the panel"))).catch(() => {});
      }
      this.onGone(this.id);
    }
    cb(err);
  }
}

/** Routes binary frames of one session to its channels. */
export class AgentMux {
  private channels = new Map<number, AgentChannel>();
  private nextId = 1;

  constructor(private readonly send: SendBinary) {}

  open(): AgentChannel {
    const id = this.nextId++;
    if (this.nextId > 0xfffffff0) this.nextId = 1;
    const ch = new AgentChannel(id, this.send, (gone) => this.channels.delete(gone));
    this.channels.set(id, ch);
    return ch;
  }

  dispatch(buf: Uint8Array) {
    const f = decodeFrame(buf);
    this.channels.get(f.channel)?.handle(f.type, f.payload);
  }

  closeAll() {
    for (const ch of [...this.channels.values()]) ch.lost();
    this.channels.clear();
  }

  get size() {
    return this.channels.size;
  }
}
