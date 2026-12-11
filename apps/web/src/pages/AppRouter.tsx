/**
 * W-02 — route outlet wiring (W-03..W-07 own the page modules).
 */
import { useQuery } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useEffect } from "react";
import { navigate, type Route } from "../api/router.js";
import { fetchProjectDirectory } from "../api/transport.js";
import { Empty } from "../components/Empty.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { usePath } from "../providers/AppProviders.js";
import { useSession } from "../session/SessionContext.js";
import { AppShell } from "../shell/AppShell.js";
import { StudioSettingsModal } from "../studio/StudioSettingsModal.js";

const AttentionPage = lazy(() =>
  import("./attention/AttentionPage.js").then((module) => ({
    default: module.AttentionPage,
  })),
);
const QueuePage = lazy(() =>
  import("./queue/QueuePage.js").then((module) => ({
    default: module.QueuePage,
  })),
);
const SettingsPage = lazy(() =>
  import("./settings/SettingsPage.js").then((module) => ({
    default: module.SettingsPage,
  })),
);
const TreePage = lazy(() =>
  import("./tree/TreePage.js").then((module) => ({ default: module.TreePage })),
);
const UsagePage = lazy(() =>
  import("./usage/UsagePage.js").then((module) => ({
    default: module.UsagePage,
  })),
);
const WorkPage = lazy(() =>
  import("./work/WorkPage.js").then((module) => ({ default: module.WorkPage })),
);
const RootWorkbenchPage = lazy(() =>
  import("./workbench/RootWorkbenchPage.js").then((module) => ({
    default: module.RootWorkbenchPage,
  })),
);
const WorkspacePage = lazy(() =>
  import("./workspace/WorkspacePage.js").then((module) => ({
    default: module.WorkspacePage,
  })),
);

function ProjectPage({ route }: { readonly route: Route }): ReactNode {
  switch (route.name) {
    case "workbench":
      return <RootWorkbenchPage route={route} />;
    case "tree":
      return <TreePage route={route} />;
    case "workspace":
      return <WorkspacePage route={route} />;
    case "work":
      return <WorkPage route={route} />;
    case "queue":
      return <QueuePage route={route} />;
    case "attention":
      return <AttentionPage route={route} />;
    case "usage":
      return <UsagePage route={route} />;
    case "settings":
      return <SettingsPage route={route} />;
  }
}

const isBareSettingsPath = (path: string): boolean => {
  const clean = path.split(/[?#]/, 1)[0] ?? path;
  return clean === "/settings" || clean === "/settings/";
};

const navigateToRoot = (): void => {
  window.history.replaceState(null, "", "/");
  window.dispatchEvent(new PopStateEvent("popstate"));
};

function BareSettingsRedirect(): ReactNode {
  const { t } = useI18n();
  const session = useSession();

  const directoryQuery = useQuery({
    queryKey: ["project-directory"],
    queryFn: ({ signal }) =>
      fetchProjectDirectory({
        token: session.token,
        signal,
        onUnauthenticated: session.reportUnauthenticated,
      }),
    enabled: session.projectId === null && session.token !== null,
    retry: false,
  });

  const resolvedProjectId =
    session.projectId ??
    (directoryQuery.data?.ok === true
      ? (directoryQuery.data.dto.projects.find(
          (project) => project.lifecycle === "Open",
        )?.projectId ??
        directoryQuery.data.dto.projects[0]?.projectId ??
        null)
      : null);

  useEffect(() => {
    if (resolvedProjectId !== null) {
      navigate(
        { name: "settings", projectId: resolvedProjectId },
        { replace: true },
      );
    }
  }, [resolvedProjectId]);

  if (
    resolvedProjectId !== null ||
    (session.token !== null && directoryQuery.isPending)
  ) {
    return (
      <div role="status" aria-busy="true" className="p-6">
        <Empty>{t("shell.route.openingPage")}</Empty>
      </div>
    );
  }

  return (
    <StudioSettingsModal
      open
      projectId={null}
      initialSection="preferences"
      onOpenChange={(next) => {
        if (!next) {
          navigateToRoot();
        }
      }}
    />
  );
}

export function AppRouter(): ReactNode {
  const { t } = useI18n();
  const path = usePath();
  if (isBareSettingsPath(path)) {
    return <BareSettingsRedirect />;
  }
  return (
    <AppShell
      pageFor={(route) => (
        <Suspense
          fallback={
            <div role="status" aria-busy="true">
              <Empty>{t("shell.route.openingPage")}</Empty>
            </div>
          }
        >
          <ProjectPage route={route} />
        </Suspense>
      )}
    />
  );
}
