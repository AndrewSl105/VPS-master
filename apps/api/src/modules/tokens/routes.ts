import type { FastifyInstance } from "fastify";
import { createApiTokenSchema } from "@panel/shared";
import { audit } from "../../lib/audit";
import { HttpError } from "../../lib/errors";
import { createToken, listTokens, revokeToken } from "./service";

/** Token management (session + CSRF only; tokens can't manage tokens). */
export async function tokenRoutes(app: FastifyInstance) {
  app.get("/tokens", async () => listTokens());

  app.post("/tokens", async (req) => {
    const body = createApiTokenSchema.parse(req.body);
    const { token, dto } = createToken(body.name, body.scope, body.expiresInDays);
    audit(req, { action: "token.create", targetType: "token", targetId: dto.id, meta: { name: dto.name, scope: dto.scope } });
    return { token, ...dto };
  });

  app.delete<{ Params: { id: string } }>("/tokens/:id", async (req) => {
    const row = revokeToken(req.params.id);
    if (!row) throw new HttpError(404, "not_found", "Token not found");
    audit(req, { action: "token.revoke", targetType: "token", targetId: row.id, meta: { name: row.name } });
    return { ok: true };
  });
}
