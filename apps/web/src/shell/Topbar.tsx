import { useQuery } from "@tanstack/react-query";
import type { Route } from "../api/router.js";
import { fetchProjectDirectory } from "../api/transport.js";
import { Button } from "../components/Button.js";
import { FreshnessChip } from "../components/FreshnessChip.js";
import { Icon } from "../components/Icon.js";
import { RefreshingStatus } from "../components/RefreshingStatus.js";
import { SegmentedControl } from "../components/SegmentedControl.js";
import { WORKSPACE_TAB_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { useFreshness } from "../providers/AppProviders.js";
import { useSession } from "../session/SessionContext.js";
import { useStudio } from "../studio/StudioContext.js";
import { useTheme } from "../theme/ThemeProvider.js";
import styles from "./shell.styles.js";
import { usePassiveCachedView } from "./usePassiveCachedView.js";

export function Topbar({
  route,
  onOpenProjects,
}: {
  readonly route: Route | null;
  readonly onOpenProjects: () => void;
}) {
  const { locale, setLocale, t } = useI18n();
  const { resolvedTheme, setPreference: setThemePreference } = useTheme();
  const freshness = useFreshness();
  const session = useSession();
  const studio = useStudio();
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
    route !== null ? route.projectId : null,
  );
  const attentionData = usePassiveCachedView(
    "attention",
    route !== null ? route.projectId : null,
  );
  const rootNode = treeData?.nodes.find(
    (node) => node.parentWorkspaceId === null,
  );
  const nonActionAttentionCount =
    attentionData !== undefined
      ? attentionData.rows.filter((row) => row.severity !== "ActionRequired")
          .length
      : (rootNode?.subtreeAttention.attention ?? 0);
  const topbarInboxCount =
    (rootNode?.subtreeAttention.actionRequired ?? 0) + nonActionAttentionCount;
  const projects =
    directory.data?.ok === true ? directory.data.dto.projects : [];
  const currentProject = projects.find(
    (project) => project.projectId === route?.projectId,
  );
  const projectName = currentProject?.name;
  const projectDirectoryPath = currentProject?.directoryPath;
  const workspaceName =
    route?.name === "workspace"
      ? treeData?.nodes.find((node) => node.workspaceId === route.workspaceId)
          ?.name
      : undefined;

  const activeWorkbenchNode = (() => {
    const nodes = treeData?.nodes ?? [];
    if (nodes.length === 0) return undefined;
    const targetId =
      studio.studioMode === "graph"
        ? (studio.inspectedWorkspaceId ?? studio.streamWorkspaceId)
        : studio.streamWorkspaceId;
    if (targetId !== null) {
      const found = nodes.find((node) => node.workspaceId === targetId);
      if (found !== undefined) return found;
    }
    return nodes.find((node) => node.parentWorkspaceId === null);
  })();
  const activeWorkbenchWorkspaceName = activeWorkbenchNode?.name;
  const isSameNamedRootStream =
    route?.name === "workbench" &&
    studio.studioMode === "stream" &&
    activeWorkbenchNode?.parentWorkspaceId === null &&
    (activeWorkbenchWorkspaceName === undefined ||
      activeWorkbenchWorkspaceName === projectName);

  const breadcrumbText = (() => {
    if (route === null) {
      return t("shell.topbar.fallbackTitle");
    }
    switch (route.name) {
      case "workbench":
        if (studio.studioMode === "graph") {
          return t("studio.modeGraph");
        }
        if (studio.studioMode === "inbox") {
          return t("studio.modeInbox");
        }
        return activeWorkbenchWorkspaceName ?? t("studio.streamChat");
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

  const topbarCanvasToggleValue: "stream" | "split" | "graph" | "inbox" =
    studio.studioMode === "split"
      ? "split"
      : studio.studioMode === "graph"
        ? "graph"
        : studio.studioMode === "inbox"
          ? "inbox"
          : "stream";

  return (
    <header className={styles.topbar}>
      <div className="flex min-w-0 items-center gap-2.5">
        {session.token !== null ? (
          <button
            type="button"
            title={t("studio.toggleLeftRail")}
            aria-label={t("studio.toggleLeftRail")}
            aria-pressed={!studio.leftRailCollapsed}
            onClick={studio.toggleLeftRail}
            className="arbor-ui-ease grid size-7 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-muted-foreground hover:bg-surface-subtle/80 hover:text-foreground max-[47.99rem]:hidden"
          >
            <Icon name="panel-left" size={14} />
          </button>
        ) : null}

        <div className={styles.breadcrumb}>
          <button
            type="button"
            className={cn(
              styles.breadcrumbProject,
              isSameNamedRootStream && "font-semibold text-foreground",
            )}
            onClick={onOpenProjects}
            title={t("shell.brand.openProjectCenter")}
            aria-label={t("shell.brand.openProjectCenter")}
          >
            {projectName ?? "Arbor"}
          </button>
          {route !== null ? (
            isSameNamedRootStream ? (
              projectDirectoryPath ? (
                <span className="truncate font-mono text-caption text-muted-foreground">
                  {projectDirectoryPath}
                </span>
              ) : null
            ) : (
              <>
                <span aria-hidden="true" className={styles.breadcrumbSeparator}>
                  /
                </span>
                <strong>{breadcrumbText}</strong>
              </>
            )
          ) : null}
        </div>
      </div>

      <div className={styles.topbarStatus}>
        <span className="max-[47.99rem]:hidden">
          <RefreshingStatus />
        </span>
        {route !== null &&
        (freshness.state === "stale" || freshness.state === "offline") ? (
          <FreshnessChip state={freshness.state} />
        ) : null}
        {route?.name === "workbench" ? (
          <>
            <div className="max-[47.99rem]:hidden">
              <SegmentedControl<"stream" | "split" | "graph" | "inbox">
                ariaLabel={t("studio.modeGroupAria")}
                size="sm"
                value={topbarCanvasToggleValue}
                onChange={(nextMode) => {
                  studio.setStudioMode(nextMode);
                  if (nextMode === "graph") {
                    studio.setInspectorOpen(true);
                  }
                }}
                options={[
                  {
                    value: "stream",
                    label: t("studio.streamChat"),
                    icon: <Icon name="conversation" size={12} />,
                  },
                  {
                    value: "split",
                    label: t("studio.modeSplit"),
                    icon: <Icon name="workbench" size={12} />,
                  },
                  {
                    value: "graph",
                    label: t("studio.modeGraph"),
                    icon: <Icon name="tree" size={12} />,
                  },
                  {
                    value: "inbox",
                    label:
                      topbarInboxCount > 0
                        ? `${t("studio.modeInbox")} ${String(topbarInboxCount)}`
                        : t("studio.modeInbox"),
                    icon: <Icon name="inbox" size={12} />,
                  },
                ]}
              />
            </div>
            <button
              type="button"
              title={t("studio.toggleInspector")}
              aria-label={t("studio.toggleInspector")}
              aria-pressed={studio.inspectorOpen}
              onClick={studio.toggleInspector}
              className={cn(
                "arbor-ui-ease grid size-7 cursor-pointer place-items-center rounded-md border border-solid max-[47.99rem]:hidden",
                studio.inspectorOpen
                  ? "border-border/70 bg-surface-subtle text-foreground"
                  : "border-transparent bg-transparent text-muted-foreground hover:bg-surface-subtle/80 hover:text-foreground",
              )}
            >
              <Icon name="panel-right" size={14} />
            </button>
          </>
        ) : null}
        {route === null ? (
          <>
            <Button
              variant="quiet"
              type="button"
              className="min-h-7 h-7 w-7 px-0 py-0 text-muted-foreground hover:text-foreground"
              aria-label={
                resolvedTheme === "dark"
                  ? t("settings.preferences.themeLight")
                  : t("settings.preferences.themeDark")
              }
              title={
                resolvedTheme === "dark"
                  ? t("settings.preferences.themeLight")
                  : t("settings.preferences.themeDark")
              }
              onClick={() =>
                setThemePreference(resolvedTheme === "dark" ? "light" : "dark")
              }
            >
              <Icon
                name={resolvedTheme === "dark" ? "sun" : "moon"}
                size={14}
              />
            </Button>
            <Button
              variant="quiet"
              type="button"
              className="min-h-7 h-7 px-2 py-0 text-caption text-muted-foreground hover:text-foreground"
              aria-label={t("shell.topbar.switchLocale")}
              onClick={() => setLocale(locale === "zh-CN" ? "en" : "zh-CN")}
            >
              <Icon name="globe" size={14} />
              <span>{t("shell.topbar.localeButtonLabel")}</span>
            </Button>
          </>
        ) : null}
      </div>
    </header>
  );
}
