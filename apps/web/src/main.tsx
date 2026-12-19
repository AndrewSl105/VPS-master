import { StrictMode, Suspense, type ReactNode } from "react";
import { lazyNamed } from "./lib/lazy";
import { RouteError } from "./features/placeholder/RouteError";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, Navigate, RouterProvider, useLocation } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "./api/client";
import { CurrentServerScope } from "./api/server-scope";
import { LoginPage, RequireAuth, SetupPage } from "./features/auth/AuthPages";
import { OverviewPage } from "./features/overview/OverviewPage";
import { NotFoundPage, PlaceholderPage } from "./features/placeholder/PlaceholderPage";
import { NewProjectPage } from "./features/projects/NewProjectPage";
import { ProjectLayout } from "./features/projects/ProjectLayout";
import { ProjectSettingsTab } from "./features/projects/ProjectSettingsTab";
import { DeployDetailPage, DeploysTab, ProjectOverviewTab } from "./features/projects/ProjectTabs";
import { GithubSettingsPage } from "./features/settings/GithubSettingsPage";
import { EnvGroupPage, EnvGroupsPage, ProjectEnvironmentTab } from "./features/env/EnvPages";
import {
  ContainersPage,
  DiskUsagePage,
  ImagesPage,
  NetworksPage,
  ProjectContainersTab,
  VolumesPage,
} from "./features/docker/DockerPages";
import { SecurityPage } from "./features/settings/SecurityPage";
import {
  AddServerPage,
  ServerLayout,
  ServerOverviewTab,
  ServerSettingsTab,
  ServerTerminalTab,
  ServersPage,
} from "./features/servers/ServerPages";
import { ProjectLogsTab } from "./features/logs/ProjectLogsTab";
import { Skeleton } from "./ui/Feedback";

// Chart pages (uPlot) load on demand: smaller initial bundle, and a chart-library failure can't blank the app.
const MetricsPage = lazyNamed(() => import("./features/metrics/MetricsPages"), "MetricsPage");
const ProjectMetricsTab = lazyNamed(() => import("./features/metrics/MetricsPages"), "ProjectMetricsTab");
const TerminalPage = lazyNamed(() => import("./features/terminal/TerminalPages"), "TerminalPage");
const TerminalWindow = lazyNamed(() => import("./features/terminal/TerminalPages"), "TerminalWindow");
const Lazy = ({ children }: { children: ReactNode }) => <Suspense fallback={<Skeleton className="h-96" />}>{children}</Suspense>;

/** Old top-level Docker/Server URLs keep working: they open the local server's page (query string kept). */
function ToLocalServer({ page }: { page: string }) {
  const { search } = useLocation();
  return <Navigate to={`/servers/local/${page}${search}`} replace />;
}
import { CleanupPage } from "./features/cleanup/CleanupPage";
import { DomainsSettingsPage, ProjectDomainsTab } from "./features/domains/DomainPages";
import { AuditPage } from "./features/settings/AuditPage";
import { BackupsSettingsPage, ProjectBackupsTab } from "./features/backups/BackupPages";
import { ApiPage } from "./features/settings/ApiPage";
import { UpdatePage } from "./features/settings/UpdatePage";
import { AppShell } from "./layout/AppShell";
import { ALL_NAV_ITEMS } from "./layout/nav";
import { ToastProvider } from "./ui/Toast";
import "./styles/index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
      refetchOnWindowFocus: false,
    },
  },
});

// Any 401 from a protected endpoint means the session expired: refresh /me so the gate redirects.
queryClient.getQueryCache().subscribe((event) => {
  const err = event.query.state.error;
  if (event.type === "updated" && err instanceof ApiError && err.status === 401 && event.query.queryKey[0] !== "auth") {
    void queryClient.invalidateQueries({ queryKey: ["auth", "me"] });
  }
});

const router = createBrowserRouter([
  { path: "/setup", element: <SetupPage />, errorElement: <RouteError /> },
  { path: "/login", element: <LoginPage />, errorElement: <RouteError /> },
  {
    path: "/terminal/window",
    errorElement: <RouteError />,
    element: (
      <RequireAuth>
        <Suspense fallback={<div className="h-screen bg-[#0A0A0A]" />}>
          <TerminalWindow />
        </Suspense>
      </RequireAuth>
    ),
  },
  {
    errorElement: <RouteError />,
    element: (
      <RequireAuth>
        <AppShell />
      </RequireAuth>
    ),
    children: [
      { index: true, element: <OverviewPage /> },
      { path: "projects/new", element: <NewProjectPage /> },
      {
        path: "projects/:slug",
        element: <ProjectLayout />,
        children: [
          { index: true, element: <ProjectOverviewTab /> },
          { path: "deploys", element: <DeploysTab /> },
          { path: "deploys/:deployId", element: <DeployDetailPage /> },
          { path: "containers", element: <ProjectContainersTab /> },
          { path: "environment", element: <ProjectEnvironmentTab /> },
          { path: "logs", element: <ProjectLogsTab /> },
          {
            path: "metrics",
            element: (
              <Lazy>
                <ProjectMetricsTab />
              </Lazy>
            ),
          },
          { path: "domains", element: <ProjectDomainsTab /> },
          { path: "backups", element: <ProjectBackupsTab /> },
          { path: "settings", element: <ProjectSettingsTab /> },
          { path: "*", element: <NotFoundPage /> },
        ],
      },
      { path: "servers", element: <ServersPage /> },
      { path: "servers/new", element: <AddServerPage /> },
      {
        path: "servers/:serverId",
        element: <ServerLayout />,
        children: [
          { index: true, element: <ServerOverviewTab /> },
          { path: "containers", element: <ContainersPage /> },
          { path: "images", element: <ImagesPage /> },
          { path: "volumes", element: <VolumesPage /> },
          { path: "networks", element: <NetworksPage /> },
          { path: "disk", element: <DiskUsagePage /> },
          {
            path: "metrics",
            element: (
              <Lazy>
                <MetricsPage />
              </Lazy>
            ),
          },
          { path: "cleanup", element: <CleanupPage /> },
          { path: "terminal", element: <ServerTerminalTab /> },
          { path: "settings", element: <ServerSettingsTab /> },
          { path: "*", element: <NotFoundPage /> },
        ],
      },
      { path: "settings/github", element: <GithubSettingsPage /> },
      { path: "env-groups", element: <EnvGroupsPage /> },
      // Pre-0.11 URLs: the local server's pages.
      ...["containers", "images", "volumes", "networks", "disk", "metrics", "cleanup"].map((p) => ({ path: p, element: <ToLocalServer page={p} /> })),
      { path: "settings/security", element: <SecurityPage /> },
      {
        path: "terminal",
        element: (
          <Lazy>
            <CurrentServerScope>
              <TerminalPage />
            </CurrentServerScope>
          </Lazy>
        ),
      },
      { path: "settings/domains", element: <DomainsSettingsPage /> },
      { path: "settings/audit", element: <AuditPage /> },
      { path: "settings/backups", element: <BackupsSettingsPage /> },
      { path: "settings/api", element: <ApiPage /> },
      { path: "settings/updates", element: <UpdatePage /> },
      { path: "env-groups/:groupId", element: <EnvGroupPage /> },
      ...ALL_NAV_ITEMS.filter((i) => i.phase).map((i) => ({ path: i.to.slice(1), element: <PlaceholderPage /> })),
      { path: "*", element: <NotFoundPage /> },
    ],
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
