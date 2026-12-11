import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "../../config";
import { authenticateToken, scopeAllows } from "../tokens/service";
import { TOOLS, type Tool } from "./tools";

/**
 * MCP server over Streamable HTTP (stateless: every POST is self-contained, responses are JSON).
 * Auth: `Authorization: Bearer pnl_…` (Settings → API & MCP). Tools are filtered by the token's scope.
 */

const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST = SUPPORTED_VERSIONS[0]!;

type JsonRpcId = string | number | null;
interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

const err = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0" as const, id, error: { code, message } });
const ok = (id: JsonRpcId, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });

const INSTRUCTIONS = [
  "This server controls VPS master, a self-hosted deploy panel: docker compose projects deployed from GitHub to one or more servers (list_servers). With several servers, pass `server` to container and host tools.",
  "Refer to projects by name or slug. Typical flow: list_projects → deploy_project → poll list_deployments / get_deployment_log until status is live or failed.",
  "Before rollback_project, pick a deployment with status 'live' and canRollback=true from list_deployments.",
  "Secret values are never returned. Prefer cleanup_dry_run before run_cleanup.",
  "Backups: get_backup_status first (storage and the backup key are set up in the UI); run_backup starts one in the background, poll list_backup_runs. Restores are done in the UI only.",
].join(" ");

const schemaCache = new Map<string, unknown>();
function inputSchema(t: Tool) {
  if (!schemaCache.has(t.name)) {
    const s = z.toJSONSchema(t.input, { io: "input" }) as Record<string, unknown>;
    delete s.$schema;
    schemaCache.set(t.name, s);
  }
  return schemaCache.get(t.name);
}

function unauthorized(reply: FastifyReply, message: string) {
  return reply
    .status(401)
    .header("WWW-Authenticate", 'Bearer realm="panel", error="invalid_token"')
    .send(err(null, -32001, message));
}

export async function mcpRoutes(app: FastifyInstance) {
  app.post("/mcp", { config: { rateLimit: { max: 240, timeWindow: "1 minute" } } }, async (req: FastifyRequest, reply) => {
    // DNS-rebinding guard: browsers send Origin; it must be this host.
    const origin = req.headers.origin;
    if (origin) {
      let host = "";
      try {
        host = new URL(origin).host;
      } catch {
        /* invalid */
      }
      if (host !== req.headers.host) return reply.status(403).send(err(null, -32002, "Origin not allowed"));
    }

    const auth = req.headers.authorization;
    const token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : null;
    if (!token) return unauthorized(reply, "Missing bearer token. Create one in Settings → API & MCP.");
    const tok = authenticateToken(token);
    if (!tok) return unauthorized(reply, "Invalid or expired token");

    const body = req.body as JsonRpcRequest | JsonRpcRequest[] | undefined;
    const batch = Array.isArray(body);
    const messages = (batch ? body : [body]).filter(Boolean) as JsonRpcRequest[];
    if (!messages.length) return reply.status(400).send(err(null, -32600, "Empty request"));

    const allowed = TOOLS.filter((t) => scopeAllows(tok.scope, t.scope));
    const responses: unknown[] = [];

    for (const m of messages) {
      if (m?.jsonrpc !== "2.0" || typeof m.method !== "string") {
        responses.push(err(m?.id ?? null, -32600, "Invalid JSON-RPC request"));
        continue;
      }
      const isNotification = m.id === undefined;
      if (isNotification) continue; // notifications/initialized, cancelled, …: nothing to answer
      const id = m.id ?? null;

      switch (m.method) {
        case "initialize": {
          const requested = String(m.params?.protocolVersion ?? "");
          responses.push(
            ok(id, {
              protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : LATEST,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "vps-master", title: "VPS master", version: config.PANEL_VERSION },
              instructions: INSTRUCTIONS,
            }),
          );
          break;
        }
        case "ping":
          responses.push(ok(id, {}));
          break;
        case "tools/list":
          responses.push(
            ok(id, {
              tools: allowed.map((t) => ({
                name: t.name,
                title: t.title,
                description: t.description,
                inputSchema: inputSchema(t),
                annotations: { title: t.title, ...t.annotations },
              })),
            }),
          );
          break;
        case "tools/call": {
          const name = String(m.params?.name ?? "");
          const t = TOOLS.find((x) => x.name === name);
          if (!t) {
            responses.push(err(id, -32602, `Unknown tool: ${name}`));
            break;
          }
          if (!scopeAllows(tok.scope, t.scope)) {
            responses.push(ok(id, { content: [{ type: "text", text: `This token has scope "${tok.scope}"; ${name} needs "${t.scope}".` }], isError: true }));
            break;
          }
          const parsed = t.input.safeParse(m.params?.arguments ?? {});
          if (!parsed.success) {
            responses.push(err(id, -32602, `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`));
            break;
          }
          try {
            const result = await t.run(parsed.data, { req, tokenName: tok.name });
            const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
            responses.push(
              ok(id, {
                content: [{ type: "text", text }],
                ...(result && typeof result === "object" && !Array.isArray(result) ? { structuredContent: result } : {}),
              }),
            );
          } catch (e) {
            // Tool failures are results (the model can read and react), not protocol errors.
            responses.push(ok(id, { content: [{ type: "text", text: `Error: ${(e as Error).message}` }], isError: true }));
          }
          break;
        }
        default:
          responses.push(err(id, -32601, `Method not found: ${m.method}`));
      }
    }

    if (!responses.length) return reply.status(202).send();
    return reply.header("Cache-Control", "no-store").send(batch ? responses : responses[0]);
  });

  // Stateless server: no server-initiated SSE stream and no sessions to delete.
  const notAllowed = (_req: FastifyRequest, reply: FastifyReply) => reply.status(405).header("Allow", "POST").send();
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);
}
