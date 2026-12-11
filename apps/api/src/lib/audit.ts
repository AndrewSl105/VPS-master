import type { FastifyRequest } from "fastify";
import { db } from "../db/client";
import { auditLog } from "../db/schema";
import { ulid } from "./ids";

export interface AuditEntry {
  action: string;
  targetType?: string;
  targetId?: string;
  /** Must never contain secret values. */
  meta?: Record<string, unknown>;
  userId?: string | null;
}

export function audit(req: FastifyRequest, entry: AuditEntry) {
  try {
    db.insert(auditLog)
      .values({
        id: ulid(),
        userId: entry.userId ?? req.auth?.user.id ?? null,
        ip: req.ip,
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId,
        meta: entry.meta,
      })
      .run();
  } catch (err) {
    req.log.error({ err }, "failed to write audit log");
  }
}

/** Audit entry written by the panel itself (background jobs), without a request. */
export function auditSystem(entry: AuditEntry) {
  try {
    db.insert(auditLog)
      .values({ id: ulid(), userId: entry.userId ?? null, ip: null, action: entry.action, targetType: entry.targetType, targetId: entry.targetId, meta: entry.meta })
      .run();
  } catch {
    /* never let auditing break the job */
  }
}
