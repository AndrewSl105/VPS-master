import { PassThrough } from "node:stream";
import { eq } from "drizzle-orm";
import type Docker from "dockerode";
import type { FastifyInstance } from "fastify";
import {
  ContainerLogParser,
  lifecycleEntry,
  tsKey,
  type LifecycleEvent,
  type LogEntry,
  type ProjectLogMessage,
} from "@panel/shared";
import { db } from "../../db/client";
import { projects } from "../../db/schema";
import {
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  containersOfProject,
  demuxDockerLogs,
  dockerOf,
  listAllContainers,
} from "../../lib/docker";
import { maskText } from "../deploy/log";
import { secretValuesFor } from "./routes";

/** Lines per container loaded up front. */
const TAILS = new Set([100, 500, 2000, 5000]);
/** Lifecycle events replayed on connect. */
const EVENTS_WINDOW_SEC = 30 * 60;
/** A held-back entry is emitted once its container has been quiet this long (lets stack traces merge). */
const IDLE_FLUSH_MS = 250;
const TS_LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*)$/;

type Stream = NodeJS.ReadableStream & { destroy?: () => void };

interface Attached {
  parser: ContainerLogParser;
  secrets: string[];
  lastPushAt: number;
  stream: Stream | null;
}

const short = (id: string) => id.slice(0, 12);

/**
 * One merged, parsed log stream for every container of a compose project:
 *  1. hello (viewer IP), 2. backlog of `tail` lines per container, sorted by time,
 *  3. live lines + Docker lifecycle events (last 30 min replayed, then live).
 * Containers started later (deploys recreate them) are attached when their `start` event arrives,
 * and a container whose stream ends (exited, init steps) never closes the socket.
 * Every line is masked with the project's known secrets before parsing.
 */
export async function projectLogsWsRoutes(app: FastifyInstance) {
  app.get<{ Params: { slug: string }; Querystring: { tail?: string } }>(
    "/ws/projects/:slug/logs",
    { websocket: true },
    async (socket, req) => {
      const tailN = Number(req.query.tail);
      const tail = TAILS.has(tailN) ? tailN : 500;
      const slug = req.params.slug;
      const project = db.select({ slug: projects.slug, serverId: projects.serverId }).from(projects).where(eq(projects.slug, slug)).get();
      if (!project) {
        socket.close(4404, "project not found");
        return;
      }
      let docker: Docker;
      try {
        docker = dockerOf(project.serverId);
      } catch {
        socket.close(4503, "server unavailable");
        return;
      }

      let closed = false;
      // Ids never repeat across connections (reconnect, Tail change), so a stale selection can't hit another entry.
      let id = Date.now() * 1000;
      const nextId = () => ++id;
      const attached = new Map<string, Attached>();
      const attaching = new Set<string>();
      let outbox: LogEntry[] = [];
      let events: Stream | null = null;

      const send = (msg: ProjectLogMessage) => {
        if (!closed && socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
      };
      send({ type: "hello", viewerIp: req.ip ?? null, tail });

      const apply = (ops: ReturnType<ContainerLogParser["push"]>) => {
        for (const op of ops) {
          if (op.kind === "entry") outbox.push(op.entry);
          else send({ type: "append", id: op.id, stack: op.lines });
        }
      };
      const flushOutbox = () => {
        if (!outbox.length) return;
        const batch = outbox;
        outbox = [];
        send({ type: "entries", entries: batch });
      };

      let live = false; // until the backlog is sent, entries collect in `outbox` without being flushed
      const timer = setInterval(() => {
        const now = Date.now();
        for (const a of attached.values()) {
          if (now - a.lastPushAt >= IDLE_FLUSH_MS) {
            const op = a.parser.flush();
            if (op) apply([op]);
          }
        }
        if (live) flushOutbox();
      }, 100);

      const lineSink = (a: Attached, stream: "out" | "err", after: string | null) => {
        let partial = "";
        return (chunk: Buffer | string) => {
          const lines = (partial + chunk.toString()).split("\n");
          partial = lines.pop() ?? "";
          for (const raw of lines) {
            const m = TS_LINE.exec(raw);
            const t = m?.[1] ?? null;
            if (after && t && tsKey(t) <= after) continue; // already sent in the backlog
            a.lastPushAt = Date.now();
            apply(a.parser.push({ t, stream, text: maskText(m ? m[2]! : raw, a.secrets) }));
          }
          if (outbox.length > 500 && live) flushOutbox();
        };
      };

      /** Loads the backlog (when `backlog`), then follows a running container from where the backlog ended. */
      const attach = async (containerId: string, opts: { backlog: boolean; sinceSec?: number }) => {
        if (closed || attached.has(containerId) || attaching.has(containerId)) return;
        attaching.add(containerId);
        let info: Docker.ContainerInspectInfo;
        try {
          info = await docker.getContainer(containerId).inspect();
        } catch {
          return;
        } finally {
          attaching.delete(containerId);
        }
        if (closed || attached.has(info.Id)) return;
        const service = info.Config.Labels?.[COMPOSE_SERVICE_LABEL] ?? info.Name.replace(/^\//, "");
        const a: Attached = {
          parser: new ContainerLogParser(service, short(info.Id), nextId),
          secrets: secretValuesFor(info),
          lastPushAt: 0,
          stream: null,
        };
        attached.set(info.Id, a);
        const c = docker.getContainer(info.Id);
        const startedAt = Date.now() / 1000;
        let lastTs: string | null = null;

        if (opts.backlog) {
          try {
            const buf = (await c.logs({
              follow: false,
              stdout: true,
              stderr: true,
              timestamps: true,
              tail,
            })) as unknown as Buffer;
            const frames = info.Config.Tty
              ? [{ stream: "out" as const, text: buf.toString("utf8") }]
              : demuxDockerLogs(buf);
            const sinks = { out: lineSink(a, "out", null), err: lineSink(a, "err", null) };
            for (const f of frames) sinks[f.stream](f.text.endsWith("\n") ? f.text : `${f.text}\n`);
            const op = a.parser.flush();
            if (op) apply([op]);
            // Remember the newest backlog timestamp to skip duplicates when following.
            for (const f of frames) {
              const lines = f.text.split("\n");
              for (let i = lines.length - 1; i >= 0; i--) {
                const m = TS_LINE.exec(lines[i]!);
                if (m && (!lastTs || tsKey(m[1]!) > lastTs)) {
                  lastTs = tsKey(m[1]!);
                  break;
                }
              }
            }
          } catch {
            /* container vanished: no backlog */
          }
        }

        if (closed || !info.State.Running) {
          if (!info.State.Running) attached.delete(info.Id); // a later `start` event re-attaches it
          return;
        }
        let since = opts.sinceSec ?? startedAt;
        if (lastTs) since = Math.min(since, Date.parse(lastTs) / 1000);
        try {
          const stream = (await c.logs({
            follow: true,
            stdout: true,
            stderr: true,
            timestamps: true,
            since: Math.floor(since) as unknown as number,
          })) as unknown as Stream;
          if (closed) {
            stream.destroy?.();
            return;
          }
          a.stream = stream;
          const out = lineSink(a, "out", lastTs);
          if (info.Config.Tty) stream.on("data", out);
          else {
            const o = new PassThrough();
            const e = new PassThrough();
            docker.modem.demuxStream(stream, o, e);
            o.on("data", out);
            e.on("data", lineSink(a, "err", lastTs));
          }
          stream.on("end", () => {
            const op = a.parser.flush();
            if (op) apply([op]);
            if (attached.get(info.Id) === a) attached.delete(info.Id);
          });
          stream.on("error", () => attached.delete(info.Id));
        } catch {
          attached.delete(info.Id);
        }
      };

      const onEvent = (ev: {
        Action?: string;
        status?: string;
        id?: string;
        time?: number;
        timeNano?: number;
        Actor?: { ID?: string; Attributes?: Record<string, string> };
      }) => {
        const action = ev.Action ?? ev.status ?? "";
        const cid = ev.Actor?.ID ?? ev.id;
        if (!cid) return;
        const attrs = ev.Actor?.Attributes ?? {};
        let le: LifecycleEvent | null = null;
        if (action === "start") le = { action: "start", exitCode: null };
        else if (action === "die")
          le = { action: "die", exitCode: attrs.exitCode !== undefined ? Number(attrs.exitCode) : null };
        else if (action === "oom") le = { action: "oom", exitCode: null };
        else if (action.startsWith("health_status:"))
          le = { action: "health", exitCode: null, detail: action.split(":")[1]!.trim() };
        if (!le) return;
        const ts = ev.timeNano
          ? new Date(ev.timeNano / 1e6).toISOString()
          : new Date((ev.time ?? Date.now() / 1000) * 1000).toISOString();
        const service = attrs[COMPOSE_SERVICE_LABEL] ?? attrs.name ?? short(cid);
        outbox.push(lifecycleEntry(nextId(), ts, service, short(cid), le));
        if (le.action === "start" && !attached.has(cid))
          void attach(cid, { backlog: false, sinceSec: (ev.time ?? Date.now() / 1000) - 1 });
      };

      socket.on("close", () => {
        closed = true;
        clearInterval(timer);
        events?.destroy?.();
        for (const a of attached.values()) a.stream?.destroy?.();
        attached.clear();
      });

      try {
        const all = await listAllContainers(project.serverId, true);
        const list = containersOfProject(all, slug);
        // Subscribe to events first so a container started meanwhile is not missed.
        try {
          events = (await docker.getEvents({
            since: Math.floor(Date.now() / 1000) - EVENTS_WINDOW_SEC,
            filters: { type: ["container"], label: [`${COMPOSE_PROJECT_LABEL}=${slug}`] },
          } as Docker.GetEventsOptions)) as unknown as Stream;
          if (closed) events.destroy?.();
          let buf = "";
          events.on("data", (chunk: Buffer) => {
            const parts = (buf + chunk.toString("utf8")).split("\n");
            buf = parts.pop() ?? "";
            for (const p of parts) {
              if (!p.trim()) continue;
              try {
                onEvent(JSON.parse(p));
              } catch {
                /* ignore malformed event */
              }
            }
          });
        } catch {
          /* events are optional */
        }
        await Promise.all(list.map((c) => attach(c.Id, { backlog: true })));
        if (closed) return;
        const backlog = outbox.sort((x, y) => (x.ts ?? "").localeCompare(y.ts ?? "") || x.id - y.id);
        outbox = [];
        for (let i = 0; i < backlog.length; i += 2000)
          send({ type: "entries", entries: backlog.slice(i, i + 2000), backlog: true });
        if (!backlog.length) send({ type: "entries", entries: [], backlog: true });
        live = true;
      } catch (err) {
        send({ type: "error", message: err instanceof Error ? err.message : "could not read logs" });
        socket.close(4500, "logs unavailable");
      }
    },
  );
}
