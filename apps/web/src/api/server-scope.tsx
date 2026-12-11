import { createContext, useContext, type ReactNode } from "react";
import { useCurrentServer } from "../lib/current-server";

/** Server the Docker pages, logs and terminals act on. "local" = the machine the panel runs on. */
const ServerCtx = createContext("local");
/** Pages rendered inside a server's tabs (they show a smaller heading). */
const EmbeddedCtx = createContext(false);

export function ServerScope({ serverId, embedded = false, children }: { serverId: string; embedded?: boolean; children: ReactNode }) {
  return (
    <ServerCtx.Provider value={serverId}>
      <EmbeddedCtx.Provider value={embedded}>{children}</EmbeddedCtx.Provider>
    </ServerCtx.Provider>
  );
}

export const useServerId = () => useContext(ServerCtx);
export const useEmbeddedInServer = () => useContext(EmbeddedCtx);

/** API prefix of a server's Docker routes. */
export const serverApi = (serverId: string) => `/servers/${encodeURIComponent(serverId)}`;

/** Add ?server= to a WebSocket path (the local server is the default and needs none). */
export function withServer(path: string, serverId: string | undefined) {
  if (!serverId || serverId === "local") return path;
  return `${path}${path.includes("?") ? "&" : "?"}server=${encodeURIComponent(serverId)}`;
}

/** Scope children to the server picked in the sidebar (pages outside /servers/:id, e.g. Terminal). */
export function CurrentServerScope({ children }: { children: ReactNode }) {
  const { id } = useCurrentServer();
  return <ServerScope serverId={id}>{children}</ServerScope>;
}
