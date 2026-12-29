import { db } from "../../db/client";
import { servers } from "../../db/schema";
import type { ServerRow } from "../../nodes/registry";

/** What identifies a machine: any of these matching another record means "the same server, added twice". */
export interface MachineIdentity {
  /** The record itself (never reported as its own duplicate). */
  id?: string;
  host?: string | null;
  publicIpv4?: string | null;
  publicIpv6?: string | null;
  hostKeyFingerprint?: string | null;
}

const norm = (v: string | null | undefined) => (v ? v.trim().toLowerCase() : null);

/** Pure: does `other` point at the same machine as `me`? Shared address (host or public IP) or SSH host key. */
export function isSameMachine(me: MachineIdentity, other: MachineIdentity): boolean {
  if (me.id && other.id && me.id === other.id) return false;
  const addrs = (m: MachineIdentity) =>
    new Set([norm(m.host), norm(m.publicIpv4), norm(m.publicIpv6)].filter((v): v is string => !!v));
  const mine = addrs(me);
  for (const a of addrs(other)) if (mine.has(a)) return true;
  const fp = norm(me.hostKeyFingerprint);
  return !!fp && fp === norm(other.hostKeyFingerprint);
}

/**
 * Other server records on the same machine. Two records on one machine share its node stack (one Caddy,
 * one /var/lib/panel-node): each would push its own Caddy config over the other's and "Stop and delete"
 * on one removes what the other runs on.
 */
export function sameMachineAs(me: MachineIdentity): ServerRow[] {
  return db
    .select()
    .from(servers)
    .all()
    .filter((s) => isSameMachine(me, s));
}

export function sameMachineMessage(others: Pick<ServerRow, "name">[]): string {
  const names = others.map((s) => `"${s.name}"`).join(", ");
  return `This machine is already in the panel as ${names}. Use that server instead (to move it to the agent, use "Switch to the agent…" in its settings).`;
}
