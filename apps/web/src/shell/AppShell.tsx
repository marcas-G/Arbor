/**
 * W-02 — the Global App Shell (frozen §2.1): Rail + Topbar + route outlet.
 * Project-scoped routes only (/p/:projectId/**, §2.1A); Session.projectId is
 * the recent-selection memory used solely for the empty-path redirect.
 */

import type { ViewResponseMap } from "@arbor/api-contracts";
import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  formatRoute,
  navigate,
  parseRoute,
  type Route,
} from "../api/router.js";
import { fetchProjectDirectory, fetchView } from "../api/transport.js";
import { CreateProjectForm } from "../commands/forms/CreateProjectForm.js";
import type { CommandReceiptView } from "../commands/submitCommand.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { FreshnessChip } from "../components/FreshnessChip.js";
import { Icon, type IconName } from "../components/Icon.js";
import { ProjectDirectoryList } from "../components/ProjectDirectoryList.js";
import { RefreshingStatus } from "../components/RefreshingStatus.js";
import { Sheet } from "../components/Sheet.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { WORKSPACE_TAB_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { MessageKey } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import { BootstrapPage } from "../pages/bootstrap/BootstrapPage.js";
import { useFreshness, usePath } from "../providers/AppProviders.js";
import { useSession } from "../session/SessionContext.js";
import { ProjectRouteContent } from "./ProjectRouteContent.js";
import styles from "./shell.styles.js";

export interface ShellPageProps {
  readonly route: Route;
}

type NavKey =
  | "workbench"
  | "tree"
  | "queue"
  | "attention"
  | "usage"
  | "settings";

interface NavItem {
  readonly key: NavKey;
  readonly labelKey: MessageKey;
  readonly descKey: MessageKey;
  readonly icon: IconName;
  readonly match: (route: Route) => boolean;
  readonly toRoute: (projectId: string) => Route;
}

const NAV_ITEMS: ReadonlyArray<NavItem> = [
  {
    key: "workbench",
    labelKey: "shell.nav.workbench",
    descKey: "shell.nav.workbenchDesc",
    icon: "workbench",
    match: (route) => route.name === "workbench",
    toRoute: (projectId) => ({ name: "workbench", projectId }),
  },
  {
    key: "tree",
    labelKey: "shell.nav.tree",
    descKey: "shell.nav.treeDesc",
    icon: "tree",
    match: (route) =>
      route.name === "tree" ||
      route.name === "workspace" ||
      route.name === "work",
    toRoute: (projectId) => ({ name: "tree", projectId }),
  },
  {
    key: "queue",
    labelKey: "shell.nav.queue",
    descKey: "shell.nav.queueDesc",
    icon: "queue",
    match: (route) => route.name === "queue",
    toRoute: (projectId) => ({ name: "queue", projectId }),
  },
  {
    key: "attention",
    labelKey: "shell.nav.attention",
    descKey: "shell.nav.attentionDesc",
    icon: "attention",
    match: (route) => route.name === "attention",
    toRoute: (projectId) => ({ name: "attention", projectId }),
  },
  {
    key: "usage",
    labelKey: "shell.nav.usage",
    descKey: "shell.nav.usageDesc",
    icon: "usage",
    match: (route) => route.name === "usage",
    toRoute: (projectId) => ({ name: "usage", projectId }),
  },
  {
    key: "settings",
    labelKey: "shell.nav.settings",
    descKey: "shell.nav.settingsDesc",
    icon: "settings",
    match: (route) => route.name === "settings",
    toRoute: (projectId) => ({ name: "settings", projectId }),
  },
];

function handleNavLinkClick(
  event: MouseEvent<HTMLAnchorElement>,
  targetRoute: Route | null,
): void {
  if (targetRoute === null) {
    event.preventDefault();
    return;
  }
  if (
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    event.button !== 0
  ) {
    return;
  }
  event.preventDefault();
  navigate(targetRoute);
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
  const projectCreated = (receipt: CommandReceiptView): void => {
    if (receipt.resolution !== "Committed") return;
    const result = receipt.result as
      | { readonly projectId?: string; readonly rootWorkspaceId?: string }
      | undefined;
    const projectId = result?.projectId;
    const rootWorkspaceId = result?.rootWorkspaceId;
    if (projectId === undefined) return;
    session.setProjectId(projectId);
    void queryClient.invalidateQueries({ queryKey: ["project-directory"] });
    setProjectPanelOpen(false);
    void (async () => {
      const attention =
        session.token === null
          ? null
          : await fetchView(
              "attention",
              { projectId: projectId as never },
              { token: session.token },
            );
      const pending =
        rootWorkspaceId !== undefined &&
        attention?.ok === true &&
        attention.dto.rows.some(
          (row) =>
            row.source === "WorkspaceResourceActivationPending" &&
            row.targetWorkspaceId === rootWorkspaceId,
        );
      const statusUnknown =
        rootWorkspaceId === undefined || attention?.ok !== true;
      navigate({
        name: pending || statusUnknown ? "attention" : "workbench",
        projectId,
      });
    })();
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

  return (
    <div className={styles.shell}>
      <SideRail
        route={route}
        onOpenProjects={() => setProjectPanelOpen(true)}
      />
      <div className={styles.main}>
        <Topbar
          route={route}
          onOpenProjects={() => setProjectPanelOpen(true)}
        />
        <main className={styles.content}>
          {!connected ? null : route === null ? (
            connected && (path === "/" || path === "") ? (
              <BootstrapPage onSubmitted={projectCreated} />
            ) : (
              <RouteNotFound onOpenProjects={() => setProjectPanelOpen(true)} />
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
      <MobileTabbar route={route} />
      <ProjectPanel
        open={projectPanelOpen}
        route={route}
        onClose={() => setProjectPanelOpen(false)}
        onProjectCreated={projectCreated}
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

function selectPassiveCachedView<K extends keyof ViewResponseMap>(
  queryClient: QueryClient,
  view: K,
  projectId: string | null,
): ViewResponseMap[K] | undefined {
  if (projectId === null) {
    return undefined;
  }
  const queries = queryClient.getQueryCache().findAll({
    queryKey: ["view", view, { projectId }],
    exact: false,
  });
  let latest: ViewResponseMap[K] | undefined;
  let latestUpdatedAt = -1;
  for (const query of queries) {
    const data = query.state.data as ViewResponseMap[K] | undefined;
    if (data !== undefined && query.state.dataUpdatedAt >= latestUpdatedAt) {
      latestUpdatedAt = query.state.dataUpdatedAt;
      latest = data;
    }
  }
  return latest;
}

function usePassiveCachedView<K extends keyof ViewResponseMap>(
  view: K,
  projectId: string | null,
): ViewResponseMap[K] | undefined {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (projectId === null) {
        return () => undefined;
      }
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey;
        if (
          key[0] === "view" &&
          key[1] === view &&
          typeof key[2] === "object" &&
          key[2] !== null &&
          (key[2] as { readonly projectId?: unknown }).projectId === projectId
        ) {
          onStoreChange();
        }
      });
    },
    [queryClient, view, projectId],
  );
  const getSnapshot = useCallback(
    () => selectPassiveCachedView(queryClient, view, projectId),
    [queryClient, view, projectId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function SideRail({
  route,
  onOpenProjects,
}: {
  readonly route: Route | null;
  readonly onOpenProjects: () => void;
}) {
  const { t } = useI18n();
  const session = useSession();
  const attentionData = usePassiveCachedView(
    "attention",
    route?.projectId ?? null,
  );
  const treeData = usePassiveCachedView(
    "responsibility-tree",
    route?.projectId ?? null,
  );
  if (session.token === null) {
    return null;
  }
  const rootSubtreeAttention = treeData?.nodes.find(
    (node) => node.parentWorkspaceId === null,
  )?.subtreeAttention;
  const attentionCount =
    attentionData?.rows.length ?? rootSubtreeAttention?.attention ?? 0;
  const actionRequiredCount = rootSubtreeAttention?.actionRequired ?? 0;
  return (
    <nav className={styles.rail} aria-label={t("shell.brand.navAriaLabel")}>
      <div className={styles.brandBlock}>
        <span className={styles.brandMark}>
          <Icon name="leaf" size={20} />
        </span>
        <span className={styles.brandCopy}>
          <span className={styles.brand}>Arbor</span>
          <span className={styles.brandTagline}>
            {t("shell.brand.tagline")}
          </span>
        </span>
      </div>
      <ProjectSwitcher route={route} onOpen={onOpenProjects} />
      <div className={styles.navSection}>
        <span className={styles.navCaption}>{t("shell.brand.navCaption")}</span>
        <div className={styles.navList}>
          {NAV_ITEMS.map((item) => {
            const targetRoute =
              route !== null ? item.toRoute(route.projectId) : null;
            const active = route !== null && item.match(route);
            const badgeCount =
              item.key === "attention" && attentionCount > 0
                ? attentionCount
                : item.key === "queue" && actionRequiredCount > 0
                  ? actionRequiredCount
                  : null;
            return (
              <a
                key={item.key}
                href={
                  targetRoute !== null ? formatRoute(targetRoute) : undefined
                }
                className={cn(
                  styles.navItem,
                  "no-underline",
                  active ? styles.navItemActive : "",
                  targetRoute === null ? "pointer-events-none opacity-45" : "",
                )}
                aria-disabled={targetRoute === null ? "true" : undefined}
                aria-current={active ? "page" : undefined}
                onClick={(event) => handleNavLinkClick(event, targetRoute)}
              >
                <Icon name={item.icon} size={18} />
                <span className={styles.navItemCopy}>
                  <span>{t(item.labelKey)}</span>
                  <small>{t(item.descKey)}</small>
                </span>
                {badgeCount !== null ? (
                  <span className="ml-auto rounded-full border border-solid border-rail-line bg-rail-raised px-1.5 py-0.5 text-caption font-semibold text-rail-ink tabular-nums">
                    {badgeCount}
                  </span>
                ) : null}
              </a>
            );
          })}
        </div>
      </div>
      <div className={styles.sessionBlock}>
        <span className={styles.avatar} aria-hidden="true">
          <Icon name="leaf" size={16} />
        </span>
        <span className={styles.sessionCopy}>
          <span className={styles.sessionLabel}>
            {t("shell.session.connected")}
          </span>
          <span className={styles.sessionActor}>
            {t("shell.session.currentEnv")}
          </span>
        </span>
        <button
          type="button"
          className={styles.disconnect}
          onClick={session.clearSession}
          title={t("shell.session.disconnect")}
          aria-label={t("shell.session.disconnect")}
        >
          <Icon name="disconnect" size={17} />
        </button>
      </div>
    </nav>
  );
}

function ProjectSwitcher({
  route,
  onOpen,
}: {
  readonly route: Route | null;
  readonly onOpen: () => void;
}) {
  const { t } = useI18n();
  const session = useSession();
  const directory = useQuery({
    queryKey: ["project-directory"],
    queryFn: () =>
      fetchProjectDirectory({
        token: session.token,
        onUnauthenticated: session.reportUnauthenticated,
      }),
    enabled: session.token !== null,
  });
  const allProjects =
    directory.data?.ok === true ? directory.data.dto.projects : [];
  const current = allProjects.find(
    (project) => project.projectId === route?.projectId,
  );
  return (
    <button
      type="button"
      className={styles.projectSwitch}
      aria-haspopup="dialog"
      onClick={onOpen}
    >
      <span className={styles.projectGlyph}>
        <Icon name="spark" size={17} />
      </span>
      <span className={styles.projectCopy}>
        <span className={styles.projectLabel}>
          {t("shell.projectSwitcher.currentProject")}
        </span>
        <span className={styles.projectName}>
          {current?.name ?? t("shell.projectSwitcher.selectProject")}
        </span>
      </span>
      <Icon name="chevron" size={15} className={styles.projectChevron} />
    </button>
  );
}

function ProjectPanel({
  open,
  route,
  onClose,
  onProjectCreated,
}: {
  readonly open: boolean;
  readonly route: Route | null;
  readonly onClose: () => void;
  readonly onProjectCreated: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<"directory" | "create">("directory");
  const close = (): void => {
    setMode("directory");
    onClose();
  };
  const projectCreated = (receipt: CommandReceiptView): void => {
    if (receipt.resolution !== "Committed") return;
    void queryClient.invalidateQueries({ queryKey: ["project-directory"] });
    close();
    onProjectCreated(receipt);
  };

  return (
    <Sheet
      open={open}
      title={
        mode === "directory"
          ? t("shell.projectSwitcher.projectCenter")
          : t("shell.projectSwitcher.newProject")
      }
      onClose={close}
      mobileFullscreen
    >
      {mode === "create" ? (
        <div className={styles.projectPanelCreate}>
          <button
            type="button"
            className={styles.projectPanelBack}
            onClick={() => setMode("directory")}
          >
            {t("shell.projectSwitcher.backToList")}
          </button>
          {session.actor !== null && session.token !== null ? (
            <CreateProjectForm
              actor={session.actor}
              token={session.token}
              onSubmitted={projectCreated}
              onProjectOpened={(projectId) => {
                session.setProjectId(projectId);
                close();
                navigate({ name: "workbench", projectId });
              }}
              embedded
            />
          ) : (
            <Empty>{t("shell.projectSwitcher.sessionUnavailable")}</Empty>
          )}
        </div>
      ) : (
        <div className={styles.projectPanel}>
          <button
            type="button"
            className={styles.projectPanelCreateButton}
            aria-label={t("shell.projectSwitcher.newProject")}
            onClick={() => setMode("create")}
          >
            <Icon name="spark" size={17} />
            <span>
              <strong>{t("shell.projectSwitcher.newProject")}</strong>
              <small>{t("shell.projectSwitcher.newProjectSubtitle")}</small>
            </span>
          </button>
          <ProjectDirectoryList
            currentProjectId={route?.projectId}
            onNavigate={close}
          />
        </div>
      )}
    </Sheet>
  );
}

function Topbar({
  route,
  onOpenProjects,
}: {
  readonly route: Route | null;
  readonly onOpenProjects: () => void;
}) {
  const { locale, setLocale, t } = useI18n();
  const freshness = useFreshness();
  const session = useSession();
  const directory = useQuery({
    queryKey: ["project-directory"],
    queryFn: () =>
      fetchProjectDirectory({
        token: session.token,
        onUnauthenticated: session.reportUnauthenticated,
      }),
    enabled: session.token !== null,
  });
  const treeData = usePassiveCachedView(
    "responsibility-tree",
    route !== null && route.name === "workspace" ? route.projectId : null,
  );
  const projects =
    directory.data?.ok === true ? directory.data.dto.projects : [];
  const projectName = projects.find(
    (project) => project.projectId === route?.projectId,
  )?.name;
  const workspaceName =
    route?.name === "workspace"
      ? treeData?.nodes.find((node) => node.workspaceId === route.workspaceId)
          ?.name
      : undefined;

  const breadcrumbText = (() => {
    if (route === null) {
      return t("shell.topbar.fallbackTitle");
    }
    switch (route.name) {
      case "workbench":
        return t("shell.nav.workbench");
      case "tree":
        return t("shell.nav.tree");
      case "queue":
        return t("shell.nav.queue");
      case "attention":
        return t("shell.nav.attention");
      case "usage":
        return t("shell.nav.usage");
      case "settings":
        return t("shell.nav.settings");
      case "workspace": {
        const wsLabel = workspaceName ?? t("shell.topbar.breadcrumbWorkspace");
        const tabLabel = t(WORKSPACE_TAB_MAP[route.tab]);
        return `${wsLabel} / ${tabLabel}`;
      }
      case "work":
        return t("views.work.title");
    }
  })();

  return (
    <header className={styles.topbar}>
      <div className={styles.breadcrumb}>
        <button
          type="button"
          className={styles.breadcrumbProject}
          onClick={onOpenProjects}
          aria-label={t("shell.brand.openProjectCenter")}
        >
          {projectName ?? "Arbor"}
          <Icon name="chevron" size={13} />
        </button>
        <strong>{breadcrumbText}</strong>
      </div>
      <div className={styles.topbarStatus}>
        <span className="max-[47.99rem]:hidden">
          <RefreshingStatus />
        </span>
        <FreshnessChip state={freshness.state} />
        <Button
          variant="quiet"
          type="button"
          className="min-h-8 px-2 py-0 text-caption"
          aria-label={t("shell.topbar.switchLocale")}
          onClick={() => setLocale(locale === "zh-CN" ? "en" : "zh-CN")}
        >
          <Icon name="globe" size={15} />
          <span>{t("shell.topbar.localeButtonLabel")}</span>
        </Button>
      </div>
    </header>
  );
}

function MobileTabbar({ route }: { readonly route: Route | null }) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  if (session.token === null) {
    return null;
  }
  const tabs = NAV_ITEMS.filter(
    (item) => item.key !== "usage" && item.key !== "settings",
  );
  const moreActive =
    route !== null && (route.name === "usage" || route.name === "settings");
  return (
    <nav
      className={styles.tabbar}
      aria-label={t("shell.brand.mobileNavAriaLabel")}
    >
      {tabs.map((item) => {
        const targetRoute =
          route !== null ? item.toRoute(route.projectId) : null;
        const active = route !== null && item.match(route);
        return (
          <a
            key={item.key}
            href={targetRoute !== null ? formatRoute(targetRoute) : undefined}
            className={cn(
              styles.tabItem,
              "no-underline",
              active ? styles.tabItemActive : "",
              targetRoute === null ? "pointer-events-none opacity-45" : "",
            )}
            aria-disabled={targetRoute === null ? "true" : undefined}
            aria-current={active ? "page" : undefined}
            onClick={(event) => handleNavLinkClick(event, targetRoute)}
          >
            <Icon name={item.icon} size={18} />
            <span>{t(item.labelKey)}</span>
          </a>
        );
      })}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={cn(
              styles.tabItem,
              moreActive ? styles.tabItemActive : "",
            )}
            data-active={moreActive ? "true" : undefined}
          >
            <Icon name="more" size={18} />
            <span>{t("shell.nav.more")}</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="end"
          aria-label={t("shell.nav.more")}
        >
          <DropdownMenuItem
            disabled={route === null}
            onSelect={() => {
              if (route !== null)
                navigate({ name: "usage", projectId: route.projectId });
            }}
          >
            {t("shell.nav.usage")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={route === null}
            onSelect={() => {
              if (route !== null)
                navigate({ name: "settings", projectId: route.projectId });
            }}
          >
            {t("shell.nav.settings")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              void queryClient.invalidateQueries({ queryKey: ["view"] });
            }}
          >
            {t("shell.nav.refreshData")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={session.clearSession}>
            {t("shell.session.disconnect")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </nav>
  );
}

export const pathFor = formatRoute;
