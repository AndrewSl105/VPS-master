import { z } from "zod";
import type { HostKpi } from "../types";

/** IPv4, IPv6 or a DNS name. */
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\d{1,3}(?:\.\d{1,3}){3}|[0-9A-Fa-f:]{2,39})$/;

export const serverNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a name")
  .max(60)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, "Letters, digits, space, . _ -");

export const ONBOARDING_STEPS = ["connect", "inspect", "ports", "key", "docker", "dirs", "stack", "agent", "ips", "verify", "ready", "projects"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/** Start onboarding over SSH. Exactly one of password / privateKey. Never stored. */
export const addServerSchema = z
  .object({
    name: serverNameSchema.optional(),
    host: z.string().trim().min(1, "Enter the IP or hostname").max(253).regex(HOST_RE, "Enter an IP address or hostname"),
    port: z.coerce.number().int().min(1).max(65535).default(22),
    username: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[a-z_][a-z0-9_.-]*\$?$/i, "Invalid user name")
      .default("root"),
    password: z.string().min(1).max(1024).optional(),
    privateKey: z.string().min(1).max(16 * 1024).optional(),
    passphrase: z.string().max(1024).optional(),
    /** Continue on an OS other than Ubuntu 22.04/24.04 or Debian 12. */
    allowUnsupportedOs: z.boolean().default(false),
    /** Continue although ports 80/443 are taken (the server then can't serve domains). */
    allowBusyPorts: z.boolean().default(false),
    /** How the panel reaches the server afterwards: SSH, or install the agent (outgoing connection). */
    transport: z.enum(["ssh", "agent"]).default("ssh"),
  })
  .refine((v) => !!v.password !== !!v.privateKey, { message: "Enter a password or a private key", path: ["password"] });
export type AddServerInput = z.input<typeof addServerSchema>;

export const confirmHostKeySchema = z.object({ fingerprint: z.string().startsWith("SHA256:"), accept: z.boolean() });

/** Retry a failed onboarding. Credentials are only needed when the panel's key isn't installed yet. */
export const retryOnboardingSchema = z.object({
  fromStep: z.enum(ONBOARDING_STEPS).optional(),
  password: z.string().min(1).max(1024).optional(),
  privateKey: z.string().min(1).max(16 * 1024).optional(),
  passphrase: z.string().max(1024).optional(),
  allowUnsupportedOs: z.boolean().optional(),
  allowBusyPorts: z.boolean().optional(),
  transport: z.enum(["ssh", "agent"]).optional(),
});

export const switchTransportSchema = z.object({
  transport: z.enum(["ssh", "agent"]),
  /** agent → ssh: also uninstall the agent from the server. */
  removeAgent: z.boolean().default(true),
});

const ipOrNull = z
  .string()
  .trim()
  .max(39)
  .regex(/^(\d{1,3}(\.\d{1,3}){3}|[0-9a-fA-F:]{2,39})$/, "Enter an IP address")
  .nullable();

export const updateServerSchema = z.object({
  name: serverNameSchema.optional(),
  publicIpv4: ipOrNull.optional(),
  publicIpv6: ipOrNull.optional(),
});

export const removeServerSchema = z.object({
  confirmName: z.string(),
  /** detach: forget the server, everything on it keeps running. purge: stop and remove the node stack and /var/lib/panel-node. */
  mode: z.enum(["detach", "purge"]),
  removeVolumes: z.boolean().default(false),
});

/**
 * Rebuild a reinstalled server: set it up again and redeploy all its projects. Over SSH this needs the
 * password or a key again (a reinstall wipes the panel's key); "agent" returns a one-time install command.
 */
export const reprovisionSchema = z
  .object({
    via: z.enum(["ssh", "agent"]).default("ssh"),
    password: z.string().min(1).max(1024).optional(),
    privateKey: z.string().min(1).max(16 * 1024).optional(),
    passphrase: z.string().max(1024).optional(),
    allowBusyPorts: z.boolean().default(false),
  })
  .refine((v) => v.via === "agent" || !!v.password !== !!v.privateKey, { message: "Enter the password or a private key", path: ["password"] });

export const acceptHostKeySchema = z.object({ fingerprint: z.string().startsWith("SHA256:") });

export type ServerTransport = "local" | "ssh" | "agent";
export type ServerStatus = "onboarding" | "online" | "offline" | "error" | "host_key_mismatch";

export interface ServerDto {
  id: string;
  name: string;
  transport: ServerTransport;
  status: ServerStatus;
  statusMessage: string | null;
  host: string | null;
  port: number | null;
  username: string | null;
  useSudo: boolean;
  hostKeyFingerprint: string | null;
  publicIpv4: string | null;
  publicIpv6: string | null;
  os: string | null;
  arch: string | null;
  dockerVersion: string | null;
  cpuCount: number | null;
  memTotal: number | null;
  lastSeenAt: string | null;
  createdAt: string;
  projectCount: number;
  kpi: HostKpi | null;
  agentVersion: string | null;
  /** Agent version this panel ships, when the server runs an older one. */
  agentUpdate: string | null;
  /** The agent's connection is up right now. */
  agentConnected: boolean;
  /** The panel has an SSH key for this server (SSH transport, or fallback for the agent). */
  hasSshAccess: boolean;
  /** A rebuild was requested and waits for the agent to connect (agent path). */
  reprovisionPending: boolean;
  /**
   * Names of other server records on the same machine (same address or SSH host key). They share one
   * node stack (Caddy, /var/lib/panel-node), so "Stop and delete" on one would take down the others.
   */
  sameMachineAs: string[];
  /** Present while onboarding runs or after it failed. */
  onboarding: OnboardingState | null;
}

export type OnboardingStepStatus = "pending" | "running" | "ok" | "failed" | "skipped";

export interface OnboardingState {
  serverId: string;
  status: "running" | "awaiting_confirmation" | "failed" | "done";
  steps: { step: OnboardingStep; status: OnboardingStepStatus; durationMs: number | null; error: string | null }[];
  /** Host key to confirm (status awaiting_confirmation). */
  hostKey: { fingerprint: string; type: string } | null;
  failedStep: OnboardingStep | null;
  error: string | null;
  /** Whether a retry needs the password/key again (the panel's key isn't installed yet). */
  needsCredentials: boolean;
}

export type OnboardingEvent =
  | { type: "state"; state: OnboardingState }
  | { type: "line"; t: number; step: OnboardingStep | null; stream: "out" | "err" | "info"; text: string };

/** One setup run from a server's setup log (GET /servers/:id/setup-log). */
export interface SetupRunDto {
  startedAt: string;
  finishedAt: string | null;
  /** The step the run started from (retries start later) and, for rebuilds, the steps it ran. */
  from: OnboardingStep;
  onlySteps: OnboardingStep[] | null;
  /** interrupted = no final state (the panel restarted, or the run is still going). */
  status: "done" | "failed" | "interrupted";
  state: OnboardingState | null;
  lines: Extract<OnboardingEvent, { type: "line" }>[];
}

export interface HostKeyProbe {
  stored: string | null;
  presented: string | null;
  keyType: string | null;
  matches: boolean;
  error: string | null;
}
