/**
 * W-02 — the Global App Shell (frozen §2.1): Rail + Topbar + route outlet.
 * Project-scoped routes only (/p/:projectId/**, §2.1A); Session.projectId is
 * the recent-selection memory used solely for the empty-path redirect.
 */

import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  formatRoute,
  navigate,
  parseRoute,
  type Route,
} from "../api/router.js";
import type { CommandReceiptView } from "../commands/submitCommand.js";
import { Empty } from "../components/Empty.js";
import { SelectedProjectDraft } from "../conversation/SelectedProjectDraft.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { usePath } from "../providers/AppProviders.js";
import { useSession } from "../session/SessionContext.js";
import { DisconnectedBanner } from "./DisconnectedBanner.js";
import { MobileTabbar } from "./MobileTabbar.js";
import { ProjectPanel } from "./ProjectPanel.js";
import { ProjectRouteContent } from "./ProjectRouteContent.js";
import { SideRail } from "./SideRail.js";
import styles from "./shell.styles.js";
import { Topbar } from "./Topbar.js";
import { WorkbenchDraft } from "./WorkbenchDraft.js";

export interface ShellPageProps {
  readonly route: Route;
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
  const [projectPanelOpen, setProjectPanelOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [selectedDraft, setSelectedDraft] = useState<{
    projectId: string;
    text: string;
  } | null>(null);
  const bindDraft = (projectId: string) => {
    if (path !== "/" || !draft) return;
    setSelectedDraft({ projectId, text: draft });
    setDraft("");
  };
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
    bindDraft(projectId);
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
    const openProjectCenter = (event: KeyboardEvent): void => {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLocaleLowerCase() !== "k"
      ) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === "INPUT" ||
          target.tagName === "SELECT" ||
          target.tagName === "TEXTAREA")
      ) {
        return;
      }
      event.preventDefault();
      setProjectPanelOpen(true);
    };
    window.addEventListener("keydown", openProjectCenter);
    return () => window.removeEventListener("keydown", openProjectCenter);
  }, []);

  return (
    <div className={styles.shell}>
      <Topbar route={route} onOpenProjects={() => setProjectPanelOpen(true)} />
      <div className="flex min-w-0 flex-1">
        <SideRail
          route={route}
          onOpenProjects={() => setProjectPanelOpen(true)}
        />
        <div className={styles.main}>
          <DisconnectedBanner />
          <main
            className={
              connected &&
              route?.name === "workbench" &&
              session.unauthenticatedProblem === null
                ? styles.contentFlush
                : route === null && path === "/"
                  ? styles.draftContent
                  : styles.content
            }
          >
            {!connected ? null : route === null ? (
              connected && (path === "/" || path === "") ? (
                <WorkbenchDraft
                  text={draft}
                  onChange={setDraft}
                  onChoose={() => setProjectPanelOpen(true)}
                />
              ) : (
                <RouteNotFound
                  onOpenProjects={() => setProjectPanelOpen(true)}
                />
              )
            ) : session.unauthenticatedProblem !== null ? null : (
              <SelectedProjectDraft.Provider
                value={
                  selectedDraft?.projectId === route.projectId
                    ? {
                        ...selectedDraft,
                        consumed: () => setSelectedDraft(null),
                      }
                    : null
                }
              >
                <ProjectRouteContent
                  key={routeScopeKey(route)}
                  route={route}
                  pageFor={pageFor}
                />
              </SelectedProjectDraft.Provider>
            )}
          </main>
        </div>
      </div>
      {route ? (
        <MobileTabbar
          route={route}
          onOpenProjects={() => setProjectPanelOpen(true)}
        />
      ) : null}
      <ProjectPanel
        open={projectPanelOpen}
        route={route}
        onClose={() => setProjectPanelOpen(false)}
        onChooseProject={bindDraft}
        onProjectCreated={(receipt) => projectCreated(receipt, path)}
      />
    </div>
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
