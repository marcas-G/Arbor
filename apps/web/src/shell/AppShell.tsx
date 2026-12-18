/**
 * W-02 / Studio V4 — the Global Studio App Shell: Collapsible Left Tree Rail
 * + Softened 44px Topbar + Clean Studio Outlet + Global Command Palette +
 * Centered Settings Modal + Attention Tab Notifications.
 */

import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  formatRoute,
  navigate,
  parseRoute,
  type Route,
} from "../api/router.js";
import { fetchNotificationSettings } from "../api/workspaceInteractions.js";
import type { CommandReceiptView } from "../commands/submitCommand.js";
import { Empty } from "../components/Empty.js";
import {
  publishNotificationPreferences,
  useNotificationPreferences,
} from "../conversation/notificationPreferences.js";
import { useAttentionNotifications } from "../conversation/useAttentionNotifications.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { BootstrapPage } from "../pages/bootstrap/BootstrapPage.js";
import { writeLastProjectId } from "../pages/bootstrap/lastProjectPreference.js";
import { usePath } from "../providers/AppProviders.js";
import { useSession } from "../session/SessionContext.js";
import { StudioCommandPalette } from "../studio/StudioCommandPalette.js";
import { StudioProvider, useStudio } from "../studio/StudioContext.js";
import { StudioSettingsModal } from "../studio/StudioSettingsModal.js";
import { DisconnectedBanner } from "./DisconnectedBanner.js";
import { MobileTabbar } from "./MobileTabbar.js";
import { ProjectPanel } from "./ProjectPanel.js";
import { ProjectRouteContent } from "./ProjectRouteContent.js";
import { SideRail } from "./SideRail.js";
import styles from "./shell.styles.js";
import { Topbar } from "./Topbar.js";
import { usePassiveCachedView } from "./usePassiveCachedView.js";
import { useShellProjectDirectory } from "./useShellProjectDirectory.js";

export interface ShellPageProps {
  readonly route: Route;
}

function StudioGlobalOverlays({
  route,
  projectUnavailable,
  token,
  projectPanelOpen,
  onOpenProjects,
  onCloseProjects,
}: {
  readonly route: Route | null;
  readonly projectUnavailable: boolean;
  readonly token: string | null;
  readonly projectPanelOpen: boolean;
  readonly onOpenProjects: () => void;
  readonly onCloseProjects: () => void;
}) {
  const studio = useStudio();
  const prevProjectPanelOpenRef = useRef(projectPanelOpen);
  const prevSettingsModalOpenRef = useRef(studio.settingsModalOpen);

  useEffect(() => {
    const openedProjects = !prevProjectPanelOpenRef.current && projectPanelOpen;
    const openedSettings =
      !prevSettingsModalOpenRef.current && studio.settingsModalOpen;
    prevProjectPanelOpenRef.current = projectPanelOpen;
    prevSettingsModalOpenRef.current = studio.settingsModalOpen;
    if (openedProjects && studio.settingsModalOpen) {
      studio.setSettingsModalOpen(false);
    } else if (openedSettings && projectPanelOpen) {
      onCloseProjects();
    }
  }, [
    onCloseProjects,
    projectPanelOpen,
    studio.setSettingsModalOpen,
    studio.settingsModalOpen,
  ]);
  const treeData = usePassiveCachedView(
    "responsibility-tree",
    route?.projectId ?? null,
  );
  const attentionData = usePassiveCachedView(
    "attention",
    route?.projectId ?? null,
  );
  const workspaces = treeData?.nodes ?? [];
  const rootNode = workspaces.find((node) => node.parentWorkspaceId === null);
  const actionRequiredCount = rootNode?.subtreeAttention.actionRequired ?? 0;
  const attentionRows = attentionData?.rows ?? [];
  const latestActionRequired = attentionRows.find(
    (row) => row.severity === "ActionRequired",
  )?.summaryRef;
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    void fetchNotificationSettings(token, controller.signal)
      .then((dto) => {
        if (dto !== null) publishNotificationPreferences(dto);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [token]);

  const notificationPrefs = useNotificationPreferences();
  useAttentionNotifications({
    pendingCount:
      actionRequiredCount > 0
        ? actionRequiredCount
        : attentionRows.filter((row) => row.severity === "ActionRequired")
            .length,
    tabBadgeEnabled: notificationPrefs.tabBadgeEnabled,
    browserNotificationsEnabled: notificationPrefs.browserNotificationsEnabled,
    soundEnabled: notificationPrefs.soundEnabled,
    ...(latestActionRequired !== undefined
      ? { latestSummary: latestActionRequired }
      : {}),
  });

  return (
    <>
      <StudioCommandPalette
        open={studio.commandPaletteOpen}
        onOpenChange={studio.setCommandPaletteOpen}
        route={route}
        projectUnavailable={projectUnavailable}
        token={token}
        workspaces={workspaces}
        onOpenProjects={() => {
          studio.setSettingsModalOpen(false);
          onOpenProjects();
        }}
        onOpenSettingsModal={() => {
          onCloseProjects();
          studio.setSettingsModalOpen(true);
        }}
        onSelectStudioMode={(mode) => {
          studio.setSettingsModalOpen(false);
          onCloseProjects();
          studio.setStudioMode(mode);
        }}
        onDiveWorkspace={(workspaceId) => {
          studio.setSettingsModalOpen(false);
          onCloseProjects();
          if (route !== null && route.name !== "workbench") {
            navigate({ name: "workbench", projectId: route.projectId });
          }
          studio.setStreamWorkspaceId(workspaceId);
          studio.setStudioMode("stream");
        }}
        onDismissOverlays={() => {
          studio.setSettingsModalOpen(false);
          onCloseProjects();
        }}
      />
      <StudioSettingsModal
        open={studio.settingsModalOpen}
        onOpenChange={studio.setSettingsModalOpen}
        projectId={route?.projectId ?? null}
        workspaceId={studio.streamWorkspaceId ?? rootNode?.workspaceId ?? null}
      />
    </>
  );
}

export function AppShell({
  pageFor,
}: {
  readonly pageFor: (route: Route) => ReactNode;
}) {
  const path = usePath();
  const route = parseRoute(path);
  const session = useSession();
  const queryClient = useQueryClient();
  const connected = session.token !== null;
  const { projectUnavailable } = useShellProjectDirectory(
    route?.projectId ?? null,
  );
  const [projectPanelOpen, setProjectPanelOpen] = useState(false);
  const mountedRef = useRef(true);
  const currentPathRef = useRef(path);
  currentPathRef.current = path;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const projectCreated = (
    receipt: CommandReceiptView,
    originPath?: string,
  ): void => {
    if (!mountedRef.current) return;
    if (originPath !== undefined && currentPathRef.current !== originPath) {
      return;
    }
    if (receipt.resolution !== "Committed") return;
    const result = receipt.result as
      | { readonly projectId?: string }
      | undefined;
    const projectId = result?.projectId;
    if (projectId === undefined) return;
    writeLastProjectId(projectId);
    session.setProjectId(projectId);
    void queryClient.invalidateQueries({ queryKey: ["project-directory"] });
    setProjectPanelOpen(false);
    navigate({ name: "workbench", projectId });
  };

  useEffect(() => {
    if (
      connected &&
      (path === "/" || path === "") &&
      session.projectId !== null &&
      session.projectId.trim() !== ""
    ) {
      navigate(
        { name: "workbench", projectId: session.projectId },
        { replace: true },
      );
    }
  }, [connected, path, session.projectId]);

  useEffect(() => {
    if (!connected) return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (
        event.defaultPrevented ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      if (event.key.toLowerCase() !== "o") return;
      if (
        typeof document !== "undefined" &&
        document.querySelector('[data-model-setup-gate="true"]') !== null
      ) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        !projectPanelOpen &&
        typeof document !== "undefined" &&
        document.querySelector(
          '[role="dialog"]:not([data-inspector-sheet="true"])',
        ) !== null
      ) {
        return;
      }
      event.preventDefault();
      setProjectPanelOpen((prev) => !prev);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [connected, projectPanelOpen]);

  const isWorkbenchFlush =
    connected &&
    route?.name === "workbench" &&
    session.unauthenticatedProblem === null;

  return (
    <StudioProvider
      projectScopeKey={route?.projectId ?? null}
      projectUnavailable={projectUnavailable}
    >
      <div
        className={styles.shell}
        data-workbench={isWorkbenchFlush ? "true" : undefined}
      >
        <SideRail
          route={route}
          projectPanelOpen={projectPanelOpen}
          onOpenProjects={() => setProjectPanelOpen(true)}
        />
        <div className={styles.main}>
          <Topbar
            route={route}
            projectPanelOpen={projectPanelOpen}
            onOpenProjects={() => setProjectPanelOpen(true)}
          />
          <DisconnectedBanner />
          <main
            className={isWorkbenchFlush ? styles.contentFlush : styles.content}
          >
            {!connected ? null : route === null ? (
              connected && (path === "/" || path === "") ? (
                <BootstrapPage
                  onSubmitted={(receipt) => projectCreated(receipt, path)}
                />
              ) : (
                <RouteNotFound
                  onOpenProjects={() => setProjectPanelOpen(true)}
                />
              )
            ) : session.unauthenticatedProblem !== null ? null : (
              <ProjectRouteContent
                key={routeScopeKey(route)}
                route={route}
                pageFor={pageFor}
              />
            )}
          </main>
        </div>
        <MobileTabbar
          route={route}
          projectPanelOpen={projectPanelOpen}
          onOpenProjects={() => setProjectPanelOpen(true)}
        />
        <ProjectPanel
          open={projectPanelOpen}
          route={route}
          onClose={() => setProjectPanelOpen(false)}
          onProjectCreated={projectCreated}
        />
        {connected ? (
          <StudioGlobalOverlays
            route={route}
            projectUnavailable={projectUnavailable}
            token={session.token}
            projectPanelOpen={projectPanelOpen}
            onOpenProjects={() => setProjectPanelOpen(true)}
            onCloseProjects={() => setProjectPanelOpen(false)}
          />
        ) : null}
      </div>
    </StudioProvider>
  );
}

const routeScopeKey = (route: Route): string =>
  route.name === "workspace" || route.name === "work"
    ? `${route.projectId}:${route.workspaceId}`
    : route.projectId;

function RouteNotFound({
  onOpenProjects,
}: {
  readonly onOpenProjects: () => void;
}) {
  const { t } = useI18n();
  const session = useSession();
  return (
    <Empty
      action={
        session.projectId === null
          ? { label: t("shell.route.selectProject"), onClick: onOpenProjects }
          : {
              label: t("shell.route.backToWorkbench"),
              onClick: () =>
                navigate({
                  name: "workbench",
                  projectId: session.projectId as string,
                }),
            }
      }
    >
      {t("shell.route.notFound")}
    </Empty>
  );
}

export const pathFor = formatRoute;
