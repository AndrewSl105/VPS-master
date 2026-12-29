import type { ServerDto } from "@panel/shared";

/** One-line address of a server. Agent servers have no SSH host, only the public IP they reported. */
export function serverAddress(s: Pick<ServerDto, "transport" | "host" | "username" | "publicIpv4">): string {
  if (s.transport === "local") return ["the panel's own server", s.publicIpv4].filter(Boolean).join(" · ");
  if (!s.host) return s.publicIpv4 ?? "connected by agent";
  const ssh = s.username ? `${s.username}@${s.host}` : s.host;
  return s.publicIpv4 && s.publicIpv4 !== s.host ? `${ssh} · ${s.publicIpv4}` : ssh;
}
