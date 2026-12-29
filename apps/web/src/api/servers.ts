import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AddServerInput, HostKeyProbe, OnboardingEvent, OnboardingState, OnboardingStep, ServerDto, SetupRunDto } from "@panel/shared";
import { api, type ApiError } from "./client";
import { wsUrl } from "./ws";

const enc = encodeURIComponent;

export function useServers() {
  return useQuery({ queryKey: ["servers"], queryFn: () => api<ServerDto[]>("/servers"), refetchInterval: 10_000 });
}

export function useServer(id: string | undefined) {
  const qc = useQueryClient();
  return useQuery({
    // Switching servers shows the list's copy at once: no skeleton, and open terminals stay mounted.
    placeholderData: () => qc.getQueryData<ServerDto[]>(["servers"])?.find((s) => s.id === id),
    queryKey: ["servers", id],
    queryFn: () => api<ServerDto>(`/servers/${enc(id!)}`),
    enabled: !!id,
    refetchInterval: 10_000,
  });
}

/** Setup runs saved by the panel, newest first. */
export function useSetupLog(id: string, enabled = true) {
  return useQuery({ queryKey: ["servers", id, "setup-log"], queryFn: () => api<SetupRunDto[]>(`/servers/${enc(id)}/setup-log`), enabled });
}

function useInvalidateServers() {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: ["servers"] });
}

export function useAddServer() {
  const inv = useInvalidateServers();
  return useMutation<ServerDto, ApiError, AddServerInput>({
    mutationFn: (body) => api("/servers", { method: "POST", body }),
    onSuccess: inv,
  });
}

export function useServerMutations(id: string) {
  const inv = useInvalidateServers();
  const base = `/servers/${enc(id)}`;
  return {
    update: useMutation<ServerDto, ApiError, { name?: string; publicIpv4?: string | null; publicIpv6?: string | null }>({
      mutationFn: (body) => api(base, { method: "PATCH", body }),
      onSuccess: inv,
    }),
    confirm: useMutation<unknown, ApiError, { fingerprint: string; accept: boolean }>({
      mutationFn: (body) => api(`${base}/onboarding/confirm`, { method: "POST", body }),
    }),
    retry: useMutation<
      ServerDto,
      ApiError,
      { fromStep?: OnboardingStep; password?: string; privateKey?: string; passphrase?: string; allowUnsupportedOs?: boolean; allowBusyPorts?: boolean }
    >({
      mutationFn: (body) => api(`${base}/onboarding/retry`, { method: "POST", body }),
      onSuccess: inv,
    }),
    check: useMutation<{ ok: boolean; error?: string }, ApiError, void>({
      mutationFn: () => api(`${base}/check`, { method: "POST" }),
      onSuccess: inv,
    }),
    rekey: useMutation<ServerDto, ApiError, void>({
      mutationFn: () => api(`${base}/rekey`, { method: "POST" }),
      onSuccess: inv,
    }),
    acceptHostKey: useMutation<ServerDto, ApiError, string>({
      mutationFn: (fingerprint) => api(`${base}/host-key/accept`, { method: "POST", body: { fingerprint } }),
      onSuccess: inv,
    }),
    switchTransport: useMutation<ServerDto, ApiError, { transport: "ssh" | "agent"; removeAgent?: boolean }>({
      mutationFn: (body) => api(`${base}/transport`, { method: "POST", body }),
      onSuccess: inv,
    }),
    restartDocker: useMutation<{ ok: boolean; version?: string; error?: string }, ApiError, void>({
      mutationFn: () => api(`${base}/docker/restart`, { method: "POST" }),
      onSuccess: inv,
    }),
    reprovision: useMutation<
      { via: "ssh" } | { via: "agent"; command: string; expiresAt: string },
      ApiError,
      { via: "ssh" | "agent"; password?: string; privateKey?: string; passphrase?: string; allowBusyPorts?: boolean }
    >({
      mutationFn: (body) => api(`${base}/reprovision`, { method: "POST", body }),
      onSuccess: inv,
    }),
    updateAgent: useMutation<{ from: string; to: string }, ApiError, void>({
      mutationFn: () => api(`${base}/agent/update`, { method: "POST" }),
      onSuccess: inv,
    }),
    remove: useMutation<{ ok: boolean; warnings: string[] }, ApiError, { confirmName: string; mode: "detach" | "purge"; removeVolumes: boolean }>({
      mutationFn: (body) => api(base, { method: "DELETE", body }),
      onSuccess: inv,
    }),
  };
}

export function useCreateJoinToken() {
  return useMutation<{ id: string; command: string; expiresAt: string }, ApiError, void>({
    mutationFn: () => api("/servers/join-tokens", { method: "POST" }),
  });
}

/** Poll a join token until an agent used it (then serverId is set). */
export function useJoinTokenState(id: string | undefined) {
  return useQuery({
    queryKey: ["join-token", id],
    queryFn: () => api<{ id: string; usedAt: string | null; serverId: string | null; expiresAt: string }>(`/servers/join-tokens/${enc(id!)}`),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data?.serverId ? false : 2000),
  });
}

export function useHostKeyProbe(id: string, enabled: boolean) {
  return useQuery({ queryKey: ["servers", id, "host-key"], queryFn: () => api<HostKeyProbe>(`/servers/${enc(id)}/host-key`), enabled });
}

export type OnboardingLine = Extract<OnboardingEvent, { type: "line" }>;

/**
 * Live onboarding of a server: state + log lines over WebSocket. Reconnects while setup runs; `generation`
 * restarts the stream (after a retry).
 */
export function useOnboarding(serverId: string | undefined, generation = 0) {
  const [state, setState] = useState<OnboardingState | null>(null);
  const [lines, setLines] = useState<OnboardingLine[]>([]);
  const qc = useQueryClient();

  useEffect(() => {
    if (!serverId) return;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    let finished = false;
    const connect = () => {
      setLines([]);
      ws = new WebSocket(wsUrl(`/ws/servers/${enc(serverId)}/onboarding`));
      ws.onmessage = (m) => {
        const ev = JSON.parse(String(m.data)) as OnboardingEvent;
        if (ev.type === "line") setLines((xs) => [...xs, ev].slice(-3000));
        else {
          setState(ev.state);
          if (ev.state.status === "done" || ev.state.status === "failed") {
            finished = true;
            void qc.invalidateQueries({ queryKey: ["servers"] });
          }
        }
      };
      ws.onclose = (e) => {
        if (!cancelled && !finished && e.code !== 4404) retry = setTimeout(connect, 2000);
      };
    };
    connect();
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
      ws?.close();
    };
  }, [serverId, generation, qc]);

  return { state, lines };
}
