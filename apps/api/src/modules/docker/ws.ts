import { PassThrough } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { ContainerLogLine } from "@panel/shared";
import { audit } from "../../lib/audit";
import { dockerOf, SYSTEM_LABEL } from "../../lib/docker";
import { LOCAL_SERVER_ID } from "../../nodes/registry";

/** `?server=` of a container WebSocket (default: the local node). */
function dockerFor(query: { server?: string }) {
  return dockerOf(query.server || LOCAL_SERVER_ID);
}
import { maskText } from "../deploy/log";
import { getSetting } from "../settings/service";
import { secretValuesFor } from "./routes";

const TAILS = new Set([100, 500, 2000]);

export async function dockerWsRoutes(app: FastifyInstance) {
  /** Live container logs: initial tail, then follow. Lines are batched every 100ms; known secrets masked. */
  app.get<{ Params: { id: string }; Querystring: { tail?: string; server?: string } }>("/ws/containers/:id/logs", { websocket: true }, async (socket, req) => {
    const tailN = Number(req.query.tail);
    const tail = TAILS.has(tailN) ? tailN : 500;
    let info;
    let docker;
    try {
      docker = dockerFor(req.query);
      info = await docker.getContainer(req.params.id).inspect();
    } catch {
      socket.close(4404, "not found");
      return;
    }
    const secrets = secretValuesFor(info);
    let batch: ContainerLogLine[] = [];
    const flush = () => {
      if (batch.length && socket.readyState === socket.OPEN) socket.send(JSON.stringify({ lines: batch }));
      batch = [];
    };
    const timer = setInterval(flush, 100);
    const partial = { out: "", err: "" };
    const push = (stream: "out" | "err") => (chunk: Buffer) => {
      const lines = (partial[stream] + chunk.toString("utf8")).split("\n");
      partial[stream] = lines.pop() ?? "";
      for (const raw of lines) {
        const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$/.exec(raw);
        batch.push({ t: m?.[1] ?? null, stream, text: maskText((m?.[2] ?? raw).replace(/\r$/, ""), secrets) });
      }
      if (batch.length > 500) flush();
    };

    let logStream: NodeJS.ReadableStream & { destroy?: () => void };
    try {
      logStream = (await docker
        .getContainer(info.Id)
        .logs({ follow: true, stdout: true, stderr: true, timestamps: true, tail })) as unknown as NodeJS.ReadableStream & { destroy?: () => void };
    } catch {
      clearInterval(timer);
      socket.close(4500, "logs unavailable");
      return;
    }
    if (info.Config.Tty) {
      logStream.on("data", push("out"));
    } else {
      const out = new PassThrough();
      const err = new PassThrough();
      docker.modem.demuxStream(logStream, out, err);
      out.on("data", push("out"));
      err.on("data", push("err"));
    }
    logStream.on("end", () => {
      flush();
      socket.send(JSON.stringify({ ended: true }));
    });
    socket.on("close", () => {
      clearInterval(timer);
      logStream.destroy?.();
    });
  });

  /**
   * Interactive shell (xterm.js). Disabled unless enabled in Settings → Security.
   * Client → server: JSON {type:"input",data} | {type:"resize",cols,rows}. Server → client: raw output.
   */
  app.get<{ Params: { id: string }; Querystring: { server?: string } }>("/ws/containers/:id/exec", { websocket: true }, async (socket, req) => {
    // Attach the listener immediately: the client may type before the exec session is ready.
    type Msg = { type: string; data?: string; cols?: number; rows?: number };
    const pending: Msg[] = [];
    let handle: ((m: Msg) => void) | null = null;
    let closed = false;
    socket.on("message", (raw: Buffer) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as Msg;
        if (handle) handle(msg);
        else if (pending.length < 1000) pending.push(msg);
      } catch {
        /* ignore malformed */
      }
    });
    socket.on("close", () => (closed = true));
    if (!getSetting<boolean>("terminal_enabled", false)) {
      socket.close(4403, "terminal disabled");
      return;
    }
    let info;
    let docker;
    try {
      docker = dockerFor(req.query);
      info = await docker.getContainer(req.params.id).inspect();
    } catch {
      socket.close(4404, "not found");
      return;
    }
    if (!info.State.Running) {
      socket.close(4409, "container not running");
      return;
    }
    if (info.Config.Labels?.[SYSTEM_LABEL] === "system") {
      socket.close(4403, "system container");
      return;
    }
    const exec = await docker.getContainer(info.Id).exec({
      Cmd: ["/bin/sh", "-c", "if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi"],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Env: ["TERM=xterm-256color"],
    });
    const stream = await exec.start({ hijack: true, stdin: true, Tty: true });
    audit(req, { action: "container.exec", targetType: "container", targetId: info.Id.slice(0, 12), meta: { name: info.Name.replace(/^\//, "") } });

    stream.on("data", (d: Buffer) => socket.readyState === socket.OPEN && socket.send(d));
    stream.on("end", () => socket.close(1000, "exited"));
    handle = (msg) => {
      if (msg.type === "input" && typeof msg.data === "string") stream.write(msg.data);
      else if (msg.type === "resize" && msg.cols && msg.rows) {
        void exec.resize({ w: Math.min(500, msg.cols), h: Math.min(200, msg.rows) }).catch(() => {});
      }
    };
    for (const m of pending.splice(0)) handle(m);
    if (closed) stream.end();
    socket.on("close", () => stream.end());
  });
}
