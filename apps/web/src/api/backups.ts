import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BackupRunDto, BackupSettingsDto, BackupStorageInput, BackupTargetDto, PanelBackupDto, ProjectBackupPolicy, SnapshotDto } from "@panel/shared";
import { api, type ApiError } from "./client";

const enc = encodeURIComponent;

export function useBackupSettings() {
  return useQuery({ queryKey: ["backups", "settings"], queryFn: () => api<BackupSettingsDto>("/backups/settings") });
}

export function useBackupMutations() {
  const qc = useQueryClient();
  const inv = () => void qc.invalidateQueries({ queryKey: ["backups"] });
  return {
    saveStorage: useMutation<BackupSettingsDto, ApiError, BackupStorageInput>({ mutationFn: (body) => api("/backups/storage", { method: "PUT", body }), onSuccess: inv }),
    testStorage: useMutation<{ ok: boolean; error: string | null }, ApiError, BackupStorageInput | undefined>({
      mutationFn: (body) => api("/backups/storage/test", { method: "POST", body: body ?? {} }),
    }),
    createKey: useMutation<{ identity: string; recipient: string }, ApiError, { replace?: boolean }>({
      mutationFn: (body) => api("/backups/key", { method: "POST", body }),
      onSuccess: inv,
    }),
    savePanelPolicy: useMutation<BackupSettingsDto, ApiError, { schedule: string | null; keep: number }>({
      mutationFn: (body) => api("/backups/panel/policy", { method: "PUT", body }),
      onSuccess: inv,
    }),
    runPanel: useMutation<{ started: boolean }, ApiError, void>({ mutationFn: () => api("/backups/panel/run", { method: "POST" }), onSuccess: inv }),
  };
}

export function usePanelBackups(enabled: boolean) {
  return useQuery({ queryKey: ["backups", "panel"], queryFn: () => api<PanelBackupDto[]>("/backups/panel"), enabled, retry: false });
}

/** Runs; polls while one is running. */
export function useBackupRuns(opts: { projectId?: string; kind?: "panel" | "project" | "restore" } = {}) {
  const q = new URLSearchParams();
  if (opts.projectId) q.set("projectId", opts.projectId);
  if (opts.kind) q.set("kind", opts.kind);
  return useQuery({
    queryKey: ["backups", "runs", opts.projectId ?? "", opts.kind ?? ""],
    queryFn: () => api<BackupRunDto[]>(`/backups/runs?${q}`),
    refetchInterval: (query) => (query.state.data?.some((r) => r.status === "running") ? 3000 : 30_000),
  });
}

export function useBackupProjects() {
  return useQuery({
    queryKey: ["backups", "projects"],
    queryFn: () => api<{ id: string; name: string; slug: string; serverId: string; policy: ProjectBackupPolicy; lastRun: BackupRunDto | null }[]>("/backups/projects"),
  });
}

export function useProjectBackup(projectId: string) {
  return useQuery({
    queryKey: ["backups", "project", projectId],
    queryFn: () => api<{ policy: ProjectBackupPolicy; targets: BackupTargetDto[] | null; runs: BackupRunDto[] }>(`/projects/${enc(projectId)}/backup`),
    refetchInterval: (q) => (q.state.data?.runs.some((r) => r.status === "running") ? 3000 : false),
  });
}

export function useProjectBackupMutations(projectId: string) {
  const qc = useQueryClient();
  const inv = () => void qc.invalidateQueries({ queryKey: ["backups"] });
  return {
    save: useMutation<ProjectBackupPolicy, ApiError, ProjectBackupPolicy>({ mutationFn: (body) => api(`/projects/${enc(projectId)}/backup`, { method: "PUT", body }), onSuccess: inv }),
    run: useMutation<{ started: boolean }, ApiError, void>({ mutationFn: () => api(`/projects/${enc(projectId)}/backup/run`, { method: "POST" }), onSuccess: inv }),
    restore: useMutation<{ started: boolean }, ApiError, { snapshotId: string; target: string; confirmName: string }>({
      mutationFn: (body) => api(`/projects/${enc(projectId)}/backup/restore`, { method: "POST", body }),
      onSuccess: inv,
    }),
  };
}

export function useSnapshots(projectId: string, enabled: boolean) {
  return useQuery({ queryKey: ["backups", "snapshots", projectId], queryFn: () => api<SnapshotDto[]>(`/projects/${enc(projectId)}/backup/snapshots`), enabled, retry: false });
}
