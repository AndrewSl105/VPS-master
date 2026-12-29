import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ACTIVE_DEPLOY_STATUSES,
  type AuditEntryDto,
  type PanelUpdateStatus,
  type PasskeyDto,
  type SessionDto,
  type TwoFactorStatus,
  type CleanupPlan,
  type CleanupPolicyDto,
  type CleanupPolicyInput,
  type CleanupRunDto,
  type ComposeServiceInfo,
  type DomainDto,
  type DomainInput,
  type DomainUpdate,
  type DnsCheckResult,
  type ExposureReport,
  type ContainerAction,
  type ContainerSeries,
  type HostSeries,
  type MetricsRange,
  type TopConsumer,
  type ContainerDto,
  type DiskUsageDto,
  type GeneralSettings,
  type ImagesResponse,
  type NetworkDto,
  type PruneCategory,
  type VolumeDto,
  type CreateProjectInput,
  type DeploymentDto,
  type EnvDto,
  type EnvFileDto,
  type EnvFileImportResult,
  type EnvGroupDto,
  type EnvInputVar,
  type EnvSaveInput,
  type EnvVersionDetail,
  type EnvVersionDto,
  type GithubRepo,
  type GithubSettings,
  type LoginInput,
  type MeResponse,
  type OverviewResponse,
  type ProjectDto,
  type PreviousLogDto,
  type PreviousLogMetaDto,
  type SetupInput,
  type TestConnectionResult,
  type UpdateProjectInput,
} from "@panel/shared";
import { createPasskey, signWithPasskey } from "../lib/passkey";
import { serverApi, useServerId } from "./server-scope";
import { api, ApiError, setCsrfToken } from "./client";

export const meKey = ["auth", "me"] as const;

export function useMe() {
  return useQuery({
    queryKey: meKey,
    queryFn: async () => {
      const me = await api<MeResponse>("/auth/me");
      setCsrfToken(me.csrfToken);
      return me;
    },
    staleTime: 60_000,
  });
}

function useSessionMutation<T>(path: string) {
  const qc = useQueryClient();
  return useMutation<MeResponse, ApiError, T>({
    mutationFn: (body) => api<MeResponse>(path, { method: "POST", body }),
    onSuccess: (me) => {
      setCsrfToken(me.csrfToken);
      qc.setQueryData(meKey, me);
    },
  });
}

export const useLogin = () => useSessionMutation<LoginInput>("/auth/login");
export const useSetup = () => useSessionMutation<SetupInput>("/auth/setup");

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ ok: true }>("/auth/logout", { method: "POST" }),
    onSettled: () => {
      setCsrfToken(null);
      const prev = qc.getQueryData<MeResponse>(meKey);
      qc.clear();
      qc.setQueryData<MeResponse>(meKey, { user: null, setupRequired: false, csrfToken: null, version: prev?.version ?? "" });
    },
  });
}

export function useOverview() {
  return useQuery({
    queryKey: ["overview"],
    queryFn: () => api<OverviewResponse>("/overview"),
    refetchInterval: 5_000,
  });
}

// ───────────── Projects ─────────────

const isActive = (d: DeploymentDto | null | undefined) => !!d && ACTIVE_DEPLOY_STATUSES.includes(d.status);

export function useProjects() {
  return useQuery({ queryKey: ["projects"], queryFn: () => api<ProjectDto[]>("/projects") });
}

export function useProject(idOrSlug: string | undefined) {
  return useQuery({
    queryKey: ["project", idOrSlug],
    queryFn: () => api<ProjectDto>(`/projects/${encodeURIComponent(idOrSlug!)}`),
    enabled: !!idOrSlug,
    refetchInterval: (q) => (isActive(q.state.data?.latestDeployment) ? 2_000 : 10_000),
  });
}

/** Logs of containers that deploys replaced, newest first. */
export function usePreviousLogs(projectId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ["previous-logs", projectId],
    queryFn: () => api<PreviousLogMetaDto[]>(`/projects/${projectId}/previous-logs`),
    enabled: !!projectId && enabled,
  });
}

export function usePreviousLog(projectId: string | undefined, file: string | undefined) {
  return useQuery({
    queryKey: ["previous-logs", projectId, file],
    queryFn: () => api<PreviousLogDto>(`/projects/${projectId}/previous-logs/${encodeURIComponent(file!)}`),
    enabled: !!projectId && !!file,
    staleTime: Infinity, // a saved log never changes
  });
}

export function useDeployments(projectId: string | undefined) {
  return useQuery({
    queryKey: ["deployments", projectId],
    queryFn: () => api<DeploymentDto[]>(`/projects/${projectId}/deployments`),
    enabled: !!projectId,
    refetchInterval: (q) => (q.state.data?.some(isActive) ? 2_000 : 15_000),
  });
}

export function useDeployment(id: string | undefined) {
  return useQuery({
    queryKey: ["deployment", id],
    queryFn: () => api<DeploymentDto>(`/deployments/${id}`),
    enabled: !!id,
    refetchInterval: (q) => (isActive(q.state.data) ? 2_000 : false),
  });
}

/** Invalidate everything that shows project/deploy state. */
export function useInvalidateProjects() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ["projects"] });
    void qc.invalidateQueries({ queryKey: ["project"] });
    void qc.invalidateQueries({ queryKey: ["deployments"] });
    void qc.invalidateQueries({ queryKey: ["overview"] });
  };
}

export function useCreateProject() {
  const inv = useInvalidateProjects();
  return useMutation<ProjectDto, ApiError, CreateProjectInput>({
    mutationFn: (body) => api<ProjectDto>("/projects", { method: "POST", body }),
    onSuccess: inv,
  });
}

export function useUpdateProject(id: string) {
  const inv = useInvalidateProjects();
  return useMutation<ProjectDto, ApiError, UpdateProjectInput>({
    mutationFn: (body) => api<ProjectDto>(`/projects/${id}`, { method: "PATCH", body }),
    onSuccess: inv,
  });
}

export function useDeleteProject(id: string) {
  const inv = useInvalidateProjects();
  return useMutation<{ ok: boolean; warnings?: string[] }, ApiError, { confirmName: string; removeVolumes: boolean; removeImages: boolean }>({
    mutationFn: (body) => api(`/projects/${id}`, { method: "DELETE", body }),
    onSuccess: inv,
  });
}

export function useTestConnection(id: string) {
  return useMutation<TestConnectionResult, ApiError, void>({
    mutationFn: () => api<TestConnectionResult>(`/projects/${id}/test-connection`, { method: "POST" }),
  });
}

export function useDeploy() {
  const inv = useInvalidateProjects();
  return useMutation<DeploymentDto, ApiError, { projectId: string; mode: "latest" | "redeploy" }>({
    mutationFn: ({ projectId, mode }) => api<DeploymentDto>(`/projects/${projectId}/deploy`, { method: "POST", body: { mode } }),
    onSuccess: inv,
  });
}

export function useRollback() {
  const inv = useInvalidateProjects();
  return useMutation<DeploymentDto, ApiError, { projectId: string; deploymentId: string }>({
    mutationFn: ({ projectId, deploymentId }) =>
      api<DeploymentDto>(`/projects/${projectId}/rollback/${deploymentId}`, { method: "POST" }),
    onSuccess: inv,
  });
}

export function useCancelDeployment() {
  const inv = useInvalidateProjects();
  return useMutation<unknown, ApiError, string>({
    mutationFn: (id) => api(`/deployments/${id}/cancel`, { method: "POST" }),
    onSuccess: inv,
  });
}

export function useProjectAction() {
  const inv = useInvalidateProjects();
  return useMutation<unknown, ApiError, { projectId: string; action: "restart" | "stop" | "start" }>({
    mutationFn: ({ projectId, action }) => api(`/projects/${projectId}/actions`, { method: "POST", body: { action } }),
    onSettled: inv,
  });
}

export function useSaveEnv(projectId: string) {
  const inv = useInvalidateProjects();
  const qc = useQueryClient();
  return useMutation<
    { versionId: string | null; deploymentId: string | null },
    ApiError,
    { vars: EnvInputVar[]; groupIds?: string[]; redeploy?: boolean }
  >({
    mutationFn: (body) => api(`/projects/${projectId}/env`, { method: "PUT", body }),
    onSuccess: () => {
      inv();
      void qc.invalidateQueries({ queryKey: ["env", projectId] });
      void qc.invalidateQueries({ queryKey: ["env-versions", projectId] });
    },
  });
}

// ───────────── GitHub ─────────────

export function useGithubSettings() {
  return useQuery({ queryKey: ["github"], queryFn: () => api<GithubSettings>("/settings/github") });
}

export function useSaveGithubToken() {
  const qc = useQueryClient();
  return useMutation<GithubSettings, ApiError, string | null>({
    mutationFn: (token) =>
      token === null
        ? api<GithubSettings>("/settings/github", { method: "DELETE" })
        : api<GithubSettings>("/settings/github", { method: "PUT", body: { token } }),
    onSuccess: (data) => {
      qc.setQueryData(["github"], data);
      void qc.invalidateQueries({ queryKey: ["github-repos"] });
    },
  });
}

export function useGithubRepos(enabled: boolean) {
  return useQuery({
    queryKey: ["github-repos"],
    queryFn: () => api<GithubRepo[]>("/github/repos"),
    enabled,
    staleTime: 60_000,
  });
}

// ───────────── Environment ─────────────

/** `file`: a managed env file of the project; absent = the main .env. */
export type EnvScopeRef = { kind: "project"; id: string; file?: string } | { kind: "group"; id: string };
const scopeFile = (s: EnvScopeRef) => (s.kind === "project" ? (s.file ?? "") : "");
const envUrl = (s: EnvScopeRef, rest = "") =>
  `${s.kind === "project" ? `/projects/${s.id}` : `/env-groups/${s.id}`}/env${rest}${scopeFile(s) ? `?file=${encodeURIComponent(scopeFile(s))}` : ""}`;

export function useEnv(scope: EnvScopeRef) {
  return useQuery({ queryKey: ["env", scope.id, scopeFile(scope)], queryFn: () => api<EnvDto>(envUrl(scope)) });
}

export function useEnvVersions(scope: EnvScopeRef) {
  return useQuery({ queryKey: ["env-versions", scope.id, scopeFile(scope)], queryFn: () => api<EnvVersionDto[]>(envUrl(scope, "/versions")) });
}

export function useEnvVersion(scope: EnvScopeRef, versionId: string | null) {
  return useQuery({
    queryKey: ["env-version", scope.id, scopeFile(scope), versionId],
    queryFn: () => api<EnvVersionDetail>(envUrl(scope, `/versions/${versionId}`)),
    enabled: !!versionId,
  });
}

type EnvSaveResult = { versionId: string | null; deploymentId: string | null; summary: EnvVersionDto["summary"] };

function useEnvInvalidate(scope: EnvScopeRef) {
  const qc = useQueryClient();
  const inv = useInvalidateProjects();
  return () => {
    inv();
    void qc.invalidateQueries({ queryKey: ["env"] });
    void qc.invalidateQueries({ queryKey: ["env-versions", scope.id] });
    void qc.invalidateQueries({ queryKey: ["env-groups"] });
    void qc.invalidateQueries({ queryKey: ["env-files", scope.id] });
  };
}

/** Managed env files, from the panel's database. */
export function useEnvFiles(projectId: string) {
  return useQuery({ queryKey: ["env-files", projectId], queryFn: () => api<EnvFileDto[]>(`/projects/${projectId}/env-files`) });
}

/** Every env file the compose file names; asks the server, so it can be slow or fail. */
export function useEnvFilesScan(projectId: string) {
  return useQuery<EnvFileDto[], ApiError>({
    queryKey: ["env-files", projectId, "scan"],
    queryFn: () => api<EnvFileDto[]>(`/projects/${projectId}/env-files/scan`),
    retry: false,
  });
}

export function useEnvFileActions(projectId: string) {
  const inv = useEnvInvalidate({ kind: "project", id: projectId });
  const base = `/projects/${projectId}/env-files`;
  return {
    importFile: useMutation<EnvFileImportResult, ApiError, { path: string; confirmHash?: string }>({
      mutationFn: (body) => api<EnvFileImportResult>(`${base}/import`, { method: "POST", body }),
      onSuccess: inv,
    }),
    create: useMutation<unknown, ApiError, string>({ mutationFn: (path) => api(base, { method: "POST", body: { path } }), onSuccess: inv }),
    overwrite: useMutation<unknown, ApiError, string>({ mutationFn: (path) => api(`${base}/overwrite`, { method: "POST", body: { path } }), onSuccess: inv }),
    unmanage: useMutation<unknown, ApiError, string>({
      mutationFn: (path) => api(`${base}?path=${encodeURIComponent(path)}`, { method: "DELETE" }),
      onSuccess: inv,
    }),
  };
}

export function useSaveEnvScope(scope: EnvScopeRef) {
  const inv = useEnvInvalidate(scope);
  return useMutation<EnvSaveResult, ApiError, EnvSaveInput>({
    mutationFn: (body) => api<EnvSaveResult>(envUrl(scope), { method: "PUT", body }),
    onSuccess: inv,
  });
}

export function useRestoreEnv(scope: EnvScopeRef) {
  const inv = useEnvInvalidate(scope);
  return useMutation<EnvSaveResult, ApiError, { versionId: string; redeploy?: boolean }>({
    mutationFn: ({ versionId, redeploy }) =>
      api<EnvSaveResult>(envUrl(scope, `/restore/${versionId}`), { method: "POST", body: { redeploy: !!redeploy } }),
    onSuccess: inv,
  });
}

export function revealEnv(scope: EnvScopeRef, key: string, versionId?: string) {
  return api<{ value: string }>("/env/reveal", {
    method: "POST",
    body: { scope: scope.kind === "project" ? { projectId: scope.id, file: scope.file } : { envGroupId: scope.id }, key, versionId },
  }).then((r) => r.value);
}

export function useEnvGroups() {
  return useQuery({ queryKey: ["env-groups"], queryFn: () => api<EnvGroupDto[]>("/env-groups") });
}

export function useEnvGroup(id: string | undefined) {
  return useQuery({ queryKey: ["env-groups", id], queryFn: () => api<EnvGroupDto>(`/env-groups/${id}`), enabled: !!id });
}

export function useEnvGroupMutations() {
  const qc = useQueryClient();
  const inv = () => void qc.invalidateQueries({ queryKey: ["env-groups"] });
  return {
    create: useMutation<EnvGroupDto, ApiError, { name: string; description?: string }>({
      mutationFn: (body) => api<EnvGroupDto>("/env-groups", { method: "POST", body }),
      onSuccess: inv,
    }),
    update: useMutation<EnvGroupDto, ApiError, { id: string; name?: string; description?: string }>({
      mutationFn: ({ id, ...body }) => api<EnvGroupDto>(`/env-groups/${id}`, { method: "PATCH", body }),
      onSuccess: inv,
    }),
    remove: useMutation<unknown, ApiError, string>({
      mutationFn: (id) => api(`/env-groups/${id}`, { method: "DELETE" }),
      onSuccess: inv,
    }),
  };
}

// ───────────── Docker ─────────────

export function useContainers(project?: string) {
  const sid = useServerId();
  return useQuery({
    queryKey: ["containers", sid, project ?? "all"],
    queryFn: () => api<ContainerDto[]>(`${serverApi(sid)}/containers${project ? `?project=${encodeURIComponent(project)}` : ""}`),
    refetchInterval: 10_000,
  });
}

function useDockerInvalidate() {
  const qc = useQueryClient();
  const inv = useInvalidateProjects();
  return () => {
    inv();
    for (const k of ["containers", "images", "volumes", "networks", "disk"]) void qc.invalidateQueries({ queryKey: [k] });
  };
}

export function useContainerAction() {
  const inv = useDockerInvalidate();
  const sid = useServerId();
  return useMutation<unknown, ApiError, { ids: string[]; action: ContainerAction }>({
    mutationFn: async ({ ids, action }) => {
      const results = await Promise.allSettled(ids.map((id) => api(`${serverApi(sid)}/containers/${id}/${action}`, { method: "POST" })));
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed.length) throw failed[0]!.reason as ApiError;
    },
    onSettled: inv,
  });
}

export function useImages() {
  const sid = useServerId();
  return useQuery({ queryKey: ["images", sid], queryFn: () => api<ImagesResponse>(`${serverApi(sid)}/images`) });
}

export function useImageMutations() {
  const inv = useDockerInvalidate();
  const sid = useServerId();
  return {
    remove: useMutation<unknown, ApiError, { id: string; force?: boolean }>({
      mutationFn: ({ id, force }) => api(`${serverApi(sid)}/images/${encodeURIComponent(id)}${force ? "?force=true" : ""}`, { method: "DELETE" }),
      onSuccess: inv,
    }),
    pull: useMutation<unknown, ApiError, string>({
      mutationFn: (ref) => api(`${serverApi(sid)}/images/pull`, { method: "POST", body: { ref } }),
      onSuccess: inv,
    }),
  };
}

export function useVolumes() {
  const sid = useServerId();
  return useQuery({ queryKey: ["volumes", sid], queryFn: () => api<VolumeDto[]>(`${serverApi(sid)}/volumes`) });
}

export function useNetworks() {
  const sid = useServerId();
  return useQuery({ queryKey: ["networks", sid], queryFn: () => api<NetworkDto[]>(`${serverApi(sid)}/networks`) });
}

export function useDiskUsage() {
  const sid = useServerId();
  return useQuery({ queryKey: ["disk", sid], queryFn: () => api<DiskUsageDto>(`${serverApi(sid)}/system/df`) });
}

export function useDockerDelete() {
  const inv = useDockerInvalidate();
  const sid = useServerId();
  return useMutation<unknown, ApiError, { kind: "volumes" | "networks"; id: string }>({
    mutationFn: ({ kind, id }) => api(`${serverApi(sid)}/${kind}/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: inv,
  });
}

export function usePrune() {
  const inv = useDockerInvalidate();
  const sid = useServerId();
  return useMutation<{ removed: number; reclaimed: number }, ApiError, PruneCategory>({
    mutationFn: (category) => api(`${serverApi(sid)}/system/prune`, { method: "POST", body: { category } }),
    onSuccess: inv,
  });
}

export function useGeneralSettings() {
  return useQuery({ queryKey: ["settings-general"], queryFn: () => api<GeneralSettings>("/settings/general") });
}

export function useSaveGeneralSettings() {
  const qc = useQueryClient();
  return useMutation<GeneralSettings, ApiError, Partial<GeneralSettings>>({
    mutationFn: (body) => api<GeneralSettings>("/settings/general", { method: "PUT", body }),
    onSuccess: (d) => qc.setQueryData(["settings-general"], d),
  });
}

// ───────────── Metrics ─────────────

const serverQuery = (sid: string) => (sid === "local" ? "" : `server=${encodeURIComponent(sid)}`);

export function useHostMetrics(range: MetricsRange) {
  const sid = useServerId();
  return useQuery({
    queryKey: ["metrics-host", sid, range],
    queryFn: () => api<HostSeries>(`/metrics/host?range=${range}&${serverQuery(sid)}`),
    refetchInterval: range === "1h" ? false : 60_000,
  });
}

export function useProjectMetrics(projectId: string, range: MetricsRange) {
  return useQuery({
    queryKey: ["metrics-project", projectId, range],
    queryFn: () => api<ContainerSeries>(`/metrics/containers?project=${encodeURIComponent(projectId)}&range=${range}`),
    refetchInterval: range === "1h" ? 10_000 : 60_000,
  });
}

export function useTopConsumers() {
  const sid = useServerId();
  return useQuery({
    queryKey: ["metrics-top", sid],
    queryFn: () => api<{ cpu: TopConsumer[]; mem: TopConsumer[] }>(`/metrics/top?${serverQuery(sid)}`),
    refetchInterval: 10_000,
  });
}

// ───────────── Cleanup ─────────────

export function useCleanupPolicy() {
  return useQuery({ queryKey: ["cleanup-policy"], queryFn: () => api<CleanupPolicyDto>("/cleanup/policy") });
}

export function useSaveCleanupPolicy() {
  const qc = useQueryClient();
  return useMutation<CleanupPolicyDto, ApiError, CleanupPolicyInput>({
    mutationFn: (body) => api<CleanupPolicyDto>("/cleanup/policy", { method: "PUT", body }),
    onSuccess: (d) => qc.setQueryData(["cleanup-policy"], d),
  });
}

export function useCleanupDryRun() {
  const sid = useServerId();
  return useMutation<CleanupPlan, ApiError, CleanupPolicyInput | undefined>({
    mutationFn: (policy) => api<CleanupPlan>(`/cleanup/dry-run?${serverQuery(sid)}`, { method: "POST", body: policy ?? {} }),
  });
}

export function useCleanupRun() {
  const qc = useQueryClient();
  const sid = useServerId();
  return useMutation<CleanupRunDto, ApiError, void>({
    mutationFn: () => api<CleanupRunDto>(`/cleanup/run?${serverQuery(sid)}`, { method: "POST" }),
    onSuccess: () => {
      for (const k of ["cleanup-history", "images", "disk", "containers"]) void qc.invalidateQueries({ queryKey: [k] });
    },
  });
}

export function useCleanupHistory() {
  const sid = useServerId();
  return useQuery({ queryKey: ["cleanup-history", sid], queryFn: () => api<CleanupRunDto[]>(`/cleanup/history?server=${encodeURIComponent(sid)}`) });
}

export function useProjectCleanup(projectId: string) {
  const qc = useQueryClient();
  const key = ["project-cleanup", projectId];
  return {
    query: useQuery({
      queryKey: key,
      queryFn: () => api<{ keepSnapshots: number | null; globalKeepSnapshots: number | null }>(`/projects/${projectId}/cleanup-policy`),
    }),
    save: useMutation<unknown, ApiError, number | null>({
      mutationFn: (keepSnapshots) => api(`/projects/${projectId}/cleanup-policy`, { method: "PUT", body: { keepSnapshots } }),
      onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
    }),
  };
}

// ───────────── Domains ─────────────

type DomainsResponse = { publicIp: string | null; publicIpv6: string | null; domains: DomainDto[] };

const settling = (d?: DomainsResponse) => d?.domains.some((x) => x.status === "pending_dns" || (x.status === "active" && x.cert !== "issued"));

export function useProjectDomains(projectId: string) {
  return useQuery({
    queryKey: ["domains", projectId],
    queryFn: () => api<DomainsResponse>(`/projects/${projectId}/domains`),
    refetchInterval: (q) => (settling(q.state.data) ? 10_000 : 60_000),
  });
}

export function useAllDomains() {
  return useQuery({
    queryKey: ["domains", "all"],
    queryFn: () => api<DomainsResponse & { panelDomain: string | null }>("/domains"),
    refetchInterval: (q) => (settling(q.state.data) ? 10_000 : 60_000),
  });
}

export function useComposeServices(projectId: string) {
  return useQuery({ queryKey: ["compose-services", projectId], queryFn: () => api<ComposeServiceInfo[]>(`/projects/${projectId}/compose-services`) });
}

type DomainWriteResult = { domain: DomainDto; dns?: DnsCheckResult; proxyError: string | null };

export function useDomainMutations(projectId: string) {
  const qc = useQueryClient();
  const inv = () => void qc.invalidateQueries({ queryKey: ["domains"] });
  return {
    add: useMutation<DomainWriteResult, ApiError, DomainInput>({
      mutationFn: (body) => api(`/projects/${projectId}/domains`, { method: "POST", body }),
      onSuccess: inv,
    }),
    update: useMutation<DomainWriteResult, ApiError, { id: string } & DomainUpdate>({
      mutationFn: ({ id, ...body }) => api(`/domains/${id}`, { method: "PATCH", body }),
      onSuccess: inv,
    }),
    remove: useMutation<{ proxyError: string | null }, ApiError, string>({
      mutationFn: (id) => api(`/domains/${id}`, { method: "DELETE" }),
      onSuccess: inv,
    }),
    check: useMutation<{ dns: DnsCheckResult; activated: boolean }, ApiError, string>({
      mutationFn: (id) => api(`/domains/${id}/check`, { method: "POST" }),
      onSuccess: inv,
    }),
  };
}

export function useExposure(project?: string) {
  const sid = useServerId();
  return useQuery({
    queryKey: ["exposure", sid, project ?? "all"],
    queryFn: () => api<ExposureReport>(`${serverApi(sid)}/security/exposure${project ? `?project=${encodeURIComponent(project)}` : ""}`),
    refetchInterval: 60_000,
  });
}

// ───────────── Account security & audit ─────────────

export function useTwoFactor() {
  return useQuery({ queryKey: ["2fa"], queryFn: () => api<TwoFactorStatus>("/auth/2fa") });
}

export function useTwoFactorMutations() {
  const qc = useQueryClient();
  const inv = () => void qc.invalidateQueries({ queryKey: ["2fa"] });
  return {
    setup: useMutation<{ secret: string; otpauthUrl: string }, ApiError, void>({
      mutationFn: () => api("/auth/2fa/setup", { method: "POST" }),
    }),
    enable: useMutation<{ recoveryCodes: string[] }, ApiError, string>({
      mutationFn: (code) => api("/auth/2fa/enable", { method: "POST", body: { code } }),
      onSuccess: inv,
    }),
    disable: useMutation<unknown, ApiError, { password: string; code: string }>({
      mutationFn: (body) => api("/auth/2fa/disable", { method: "POST", body }),
      onSuccess: inv,
    }),
  };
}

export function useChangePassword() {
  const qc = useQueryClient();
  return useMutation<{ revokedSessions: number }, ApiError, { currentPassword: string; newPassword: string }>({
    mutationFn: (body) => api("/auth/password", { method: "POST", body }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["sessions"] }),
  });
}

export function useSessions() {
  return useQuery({ queryKey: ["sessions"], queryFn: () => api<SessionDto[]>("/auth/sessions") });
}

export function useRevokeOtherSessions() {
  const qc = useQueryClient();
  return useMutation<{ revoked: number }, ApiError, void>({
    mutationFn: () => api("/auth/sessions/revoke-others", { method: "POST" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["sessions"] }),
  });
}

export function useAuditLog(action: string) {
  return useInfiniteQuery({
    queryKey: ["audit", action],
    queryFn: ({ pageParam }) =>
      api<{ entries: AuditEntryDto[]; nextCursor: string | null }>(
        `/audit?limit=50${action ? `&action=${encodeURIComponent(action)}` : ""}${pageParam ? `&before=${pageParam}` : ""}`,
      ),
    initialPageParam: "" as string,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

// ───────────── Sudo mode ─────────────

export interface SudoState {
  active: boolean;
  until: string | null;
  requiresCode: boolean;
  /** The user has a passkey: sudo mode can be unlocked with a fingerprint instead of password + code. */
  hasPasskeys?: boolean;
}

/** Sudo mode with a passkey (fingerprint / Face ID / Windows Hello). */
export function useSudoPasskey() {
  const qc = useQueryClient();
  return useMutation<SudoState, ApiError, void>({
    mutationFn: () => signWithPasskey<SudoState>("/auth/sudo/passkey/options", "/auth/sudo/passkey"),
    onSuccess: (d) => qc.setQueryData(["sudo"], d),
  });
}

export function usePasskeyLogin() {
  const qc = useQueryClient();
  return useMutation<MeResponse, ApiError, void>({
    mutationFn: () => signWithPasskey<MeResponse>("/auth/passkey/login/options", "/auth/passkey/login"),
    onSuccess: (me) => {
      setCsrfToken(me.csrfToken);
      qc.setQueryData(meKey, me);
    },
  });
}

export function usePasskeys() {
  return useQuery({ queryKey: ["passkeys"], queryFn: () => api<PasskeyDto[]>("/auth/passkeys") });
}

export function usePasskeyMutations() {
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["passkeys"] });
    void qc.invalidateQueries({ queryKey: ["sudo"] });
  };
  return {
    add: useMutation<PasskeyDto, ApiError, string>({ mutationFn: (name) => createPasskey<PasskeyDto>(name), onSuccess: refresh }),
    rename: useMutation<PasskeyDto, ApiError, { id: string; name: string }>({
      mutationFn: ({ id, name }) => api<PasskeyDto>(`/auth/passkeys/${id}`, { method: "PATCH", body: { name } }),
      onSuccess: refresh,
    }),
    remove: useMutation<{ ok: true }, ApiError, string>({
      mutationFn: (id) => api<{ ok: true }>(`/auth/passkeys/${id}`, { method: "DELETE" }),
      onSuccess: refresh,
    }),
  };
}

// ───────────── Panel self-update ─────────────

/** Polls fast while an update runs; the panel itself restarts in the middle, so errors are expected. */
export function usePanelUpdate(watching: boolean) {
  return useQuery({
    queryKey: ["panel-update"],
    queryFn: () => api<PanelUpdateStatus>("/system/update"),
    refetchInterval: watching ? 3000 : false,
    retry: watching ? 100 : 1,
    retryDelay: 3000,
  });
}

export function useStartPanelUpdate() {
  const qc = useQueryClient();
  return useMutation<PanelUpdateStatus, ApiError, void>({
    mutationFn: () => api<PanelUpdateStatus>("/system/update", { method: "POST" }),
    onSuccess: (d) => qc.setQueryData(["panel-update"], d),
  });
}

export function useSudo() {
  return useQuery({ queryKey: ["sudo"], queryFn: () => api<SudoState>("/auth/sudo"), refetchInterval: 60_000 });
}

export function useGrantSudo() {
  const qc = useQueryClient();
  return useMutation<SudoState, ApiError, { password: string; code?: string }>({
    mutationFn: (body) => api<SudoState>("/auth/sudo", { method: "POST", body }),
    onSuccess: (d) => qc.setQueryData(["sudo"], d),
  });
}
