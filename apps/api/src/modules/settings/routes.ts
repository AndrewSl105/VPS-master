import type { FastifyInstance } from "fastify";
import { generalSettingsSchema, type GeneralSettings } from "@panel/shared";
import { audit } from "../../lib/audit";
import { HttpError } from "../../lib/errors";
import { hasSudo } from "../auth/sudo";
import { getSetting, setSetting } from "./service";

export function generalSettings(): GeneralSettings {
  return {
    terminalEnabled: getSetting<boolean>("terminal_enabled", false),
    hostTerminalEnabled: getSetting<boolean>("host_terminal_enabled", false),
    timezone: getSetting<string>("timezone", process.env.TZ || "UTC"),
  };
}

function validTimezone(tz: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export async function settingsRoutes(app: FastifyInstance) {
  app.get("/settings/general", async () => generalSettings());

  app.put("/settings/general", async (req) => {
    const body = generalSettingsSchema.parse(req.body);
    if (body.timezone !== undefined) {
      if (!validTimezone(body.timezone)) throw new HttpError(400, "validation", "Unknown timezone");
      setSetting("timezone", body.timezone);
    }
    if (body.terminalEnabled !== undefined) setSetting("terminal_enabled", body.terminalEnabled);
    if (body.hostTerminalEnabled !== undefined) {
      // Turning the host shell ON is itself a privileged action.
      if (body.hostTerminalEnabled && !hasSudo(req.auth!.session.id)) {
        throw new HttpError(403, "sudo_required", "Confirm your password to enable the server shell");
      }
      setSetting("host_terminal_enabled", body.hostTerminalEnabled);
    }
    audit(req, { action: "settings.update", meta: body });
    return generalSettings();
  });
}
