import { and, desc, eq, like, lt } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AuditEntryDto } from "@panel/shared";
import { db } from "../../db/client";
import { auditLog, envGroups, projects, users } from "../../db/schema";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.string().optional(), // cursor: id of the last entry seen (ULIDs sort by time)
  action: z.string().regex(/^[a-z0-9_.]*$/).optional(), // prefix, e.g. "deploy" or "auth."
});

export async function auditRoutes(app: FastifyInstance) {
  app.get("/audit", async (req): Promise<{ entries: AuditEntryDto[]; nextCursor: string | null }> => {
    const q = querySchema.parse(req.query);
    const where = and(q.before ? lt(auditLog.id, q.before) : undefined, q.action ? like(auditLog.action, `${q.action}%`) : undefined);
    const rows = db
      .select({ a: auditLog, actor: users.email })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.userId))
      .where(where)
      .orderBy(desc(auditLog.id))
      .limit(q.limit + 1)
      .all();
    const projectNames = new Map(db.select({ id: projects.id, name: projects.name }).from(projects).all().map((p) => [p.id, p.name]));
    const groupNames = new Map(db.select({ id: envGroups.id, name: envGroups.name }).from(envGroups).all().map((g) => [g.id, g.name]));
    const page = rows.slice(0, q.limit);
    return {
      entries: page.map(({ a, actor }) => ({
        id: a.id,
        at: a.at.toISOString(),
        action: a.action,
        targetType: a.targetType,
        targetId: a.targetId,
        targetName:
          (a.targetType === "project" && a.targetId ? projectNames.get(a.targetId) : undefined) ??
          (a.targetType === "env_group" && a.targetId ? groupNames.get(a.targetId) : undefined) ??
          ((a.meta as { name?: string } | null)?.name ?? null),
        ip: a.ip,
        actor: actor ?? (a.userId ? "(deleted user)" : a.action.startsWith("deploy") ? "GitHub webhook" : null),
        meta: a.meta ?? null,
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.a.id ?? null) : null,
    };
  });
}
