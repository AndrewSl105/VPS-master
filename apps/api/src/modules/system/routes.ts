import type { FastifyInstance } from "fastify";
import type { PanelUpdateStatus } from "@panel/shared";
import { audit } from "../../lib/audit";
import { requireSudo } from "../auth/sudo";
import { startUpdate, updateStatus } from "./self-update";

export async function systemRoutes(app: FastifyInstance) {
  app.get("/system/update", async (): Promise<PanelUpdateStatus> => updateStatus());

  /** git pull + rebuild + restart of the panel itself (install.sh --update on the host). */
  app.post("/system/update", async (req): Promise<PanelUpdateStatus> => {
    requireSudo(req, "Confirm it's you to update the panel");
    const s = await startUpdate();
    audit(req, {
      action: "panel.update",
      meta: { fromCommit: s.last?.fromCommit ?? null, branch: s.branch },
    });
    return s;
  });
}
