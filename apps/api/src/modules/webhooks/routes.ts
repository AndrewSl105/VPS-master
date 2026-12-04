import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { db } from "../../db/client";
import { projects } from "../../db/schema";
import { audit } from "../../lib/audit";
import { decrypt } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { deployQueue } from "../deploy/queue";

interface PushEvent {
  ref?: string;
  after?: string;
  deleted?: boolean;
  head_commit?: { message?: string; author?: { name?: string } } | null;
}

/** Encapsulated plugin: keeps the raw body so the HMAC is computed over exactly what GitHub signed. */
export async function webhookRoutes(app: FastifyInstance) {
  // Replace the inherited JSON parser in this scope only.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: 5 * 1024 * 1024 }, (_req, body, done) =>
    done(null, body),
  );

  app.post<{ Params: { projectId: string } }>(
    "/webhooks/github/:projectId",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const project = db.select().from(projects).where(eq(projects.id, req.params.projectId)).get();
      // Same response for unknown project and bad signature: don't reveal which ids exist.
      const deny = () => new HttpError(401, "bad_signature", "Invalid signature");
      if (!project?.webhookSecretEnc) throw deny();

      const raw = req.body as Buffer;
      if (!Buffer.isBuffer(raw)) throw new HttpError(415, "unsupported", "Set the webhook content type to application/json");
      const sig = req.headers["x-hub-signature-256"];
      if (typeof sig !== "string" || !sig.startsWith("sha256=")) throw deny();
      const expected = "sha256=" + crypto.createHmac("sha256", decrypt(project.webhookSecretEnc)).update(raw).digest("hex");
      const a = Buffer.from(sig);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw deny();

      const event = req.headers["x-github-event"];
      if (event === "ping") return { ok: true, message: "pong" };
      if (event !== "push") return reply.status(202).send({ ok: true, ignored: `event ${String(event)}` });

      const payload = JSON.parse(raw.toString("utf8")) as PushEvent;
      if (payload.ref !== `refs/heads/${project.branch}`) {
        return reply.status(202).send({ ok: true, ignored: `ref ${payload.ref} is not ${project.branch}` });
      }
      if (payload.deleted || !payload.after || /^0+$/.test(payload.after)) {
        return reply.status(202).send({ ok: true, ignored: "branch deleted" });
      }
      if (!project.autoDeploy) return reply.status(202).send({ ok: true, ignored: "auto-deploy is off" });

      const dep = deployQueue.enqueue({
        projectId: project.id,
        trigger: "webhook",
        mode: "latest",
        commitSha: /^[0-9a-f]{40}$/.test(payload.after) ? payload.after : null,
        commitMessage: payload.head_commit?.message?.split("\n")[0]?.slice(0, 500) ?? null,
        commitAuthor: payload.head_commit?.author?.name?.slice(0, 200) ?? null,
      });
      audit(req, { action: "deploy", userId: null, targetType: "project", targetId: project.id, meta: { trigger: "webhook", sha: payload.after } });
      return reply.status(202).send({ ok: true, deploymentId: dep.id });
    },
  );
}
