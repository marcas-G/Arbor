import { useQuery } from "@tanstack/react-query";
import type { CSSProperties } from "react";
import { navigate, type Route } from "../api/router.js";
import {
  fetchProjectDirectory,
  type ProjectDirectoryEntry,
} from "../api/transport.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { presentResponsibilityTree } from "../pages/tree/treePresentation.js";
import { useSession } from "../session/SessionContext.js";
import { useStudio } from "../studio/StudioContext.js";
import {
  deriveWorkspaceDotState,
  StudioStatusDot,
} from "../studio/StudioStatusDot.js";
import {
  computeDirectAttentionMap,
  formatCompactTokens,
} from "../studio/workspaceAttention.js";
import { useTheme } from "../theme/ThemeProvider.js";
import styles from "./shell.styles.js";
import { usePassiveCachedView } from "./usePassiveCachedView.js";

function ProjectSwitcher({
  current,
  onOpen,
}: {
  readonly current: ProjectDirectoryEntry | undefined;
  readonly onOpen: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={styles.projectSwitch}
      aria-haspopup="dialog"
      title={current?.name ?? t("shell.projectSwitcher.selectProject")}
      onClick={onOpen}
    >
      <span className={styles.projectGlyph}>
        <Icon name="folder-open" size={14} />
      </span>
      <span className={styles.projectCopy}>
        <span className={styles.projectLabel}>
          {t("shell.projectSwitcher.currentProject")}
        </span>
        <span className={styles.projectName}>
          {current?.name ?? t("shell.projectSwitcher.selectProject")}
        </span>
      </span>
      <Icon name="chevron-down" size={13} className={styles.projectChevron} />
    </button>
  );
}

export function SideRail({
  route,
  onOpenProjects,
}: {
  readonly route: Route | null;
  readonly onOpenProjects: () => void;
}) {
  const { locale, setLocale, t } = useI18n();
  const { resolvedTheme, setPreference: setThemePreference } = useTheme();
  const session = useSession();
  const studio = useStudio();
  const directory = useQuery({
    queryKey: ["project-directory"],
    staleTime: 30_000,
    queryFn: () =>
      fetchProjectDirectory({
        token: session.token,
        onUnauthenticated: session.reportUnauthenticated,
      }),
    enabled: session.token !== null,
  });
  const allProjects =
    directory.data?.ok === true && Array.isArray(directory.data.dto?.projects)
      ? directory.data.dto.projects
      : [];
  const currentProject = allProjects.find(
    (p) => p.projectId === route?.projectId,
  );
  const currentProjectName = currentProject?.name;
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
  const treeNodes = Array.isArray(treeData?.nodes) ? treeData.nodes : [];
  const attentionRows = Array.isArray(attentionData?.rows)
    ? attentionData.rows
    : undefined;
  const rootNode = treeNodes.find((node) => node.parentWorkspaceId === null);
  const rootSubtreeAttention = rootNode?.subtreeAttention;
  const nonActionAttentionCount =
    attentionRows !== undefined
      ? attentionRows.filter((row) => row.severity !== "ActionRequired").length
      : (rootSubtreeAttention?.attention ?? 0);
  const actionRequiredCount = rootSubtreeAttention?.actionRequired ?? 0;
  const inboxCount = actionRequiredCount + nonActionAttentionCount;
  const totalTokens = treeNodes.reduce(
    (sum, node) => sum + (node.usageSummary?.tokens ?? 0),
    0,
  );

  const showSidebarWorkspaceTree = route !== null && treeNodes.length > 0;

  const treePresented = showSidebarWorkspaceTree
    ? presentResponsibilityTree(treeNodes)
    : null;

  const directAttentionMap = showSidebarWorkspaceTree
    ? computeDirectAttentionMap(treeNodes, attentionRows)
    : null;

  const isInboxActive =
    route?.name === "workbench" && studio.studioMode === "inbox";

  return (
    <nav
      className={cn(
        styles.rail,
        studio.leftRailCollapsed && "min-[48rem]:hidden",
      )}
      aria-label={t("shell.brand.navAriaLabel")}
    >
      <div className={styles.brandBlock}>
        <div className="flex min-w-0 items-center gap-2">
          <span className={styles.brandMark}>
            <Icon name="leaf" size={14} />
          </span>
          <span className={styles.brandCopy}>
            <span className={styles.brand}>Arbor</span>
            <span className={styles.brandTagline}>
              {t("shell.brand.tagline")}
            </span>
          </span>
        </div>
        {route !== null ? (
          <button
            type="button"
            title={t("studio.commandPaletteButton")}
            aria-label={t("studio.commandPaletteButton")}
            onClick={() => studio.setCommandPaletteOpen(true)}
            className="arbor-ui-ease grid size-7 shrink-0 cursor-pointer place-items-center rounded-md border border-solid border-rail-line/65 bg-transparent text-rail-muted hover:border-border-strong/65 hover:bg-rail-raised hover:text-rail-ink"
          >
            <Icon name="command" size={13} />
          </button>
        ) : null}
      </div>

      <ProjectSwitcher current={currentProject} onOpen={onOpenProjects} />

      {route !== null ? (
        <div className={styles.navSection}>
          <button
            type="button"
            aria-current={isInboxActive ? "page" : undefined}
            className={cn(
              styles.navItem,
              isInboxActive && styles.navItemActive,
            )}
            onClick={() => {
              if (route.name !== "workbench") {
                navigate({ name: "workbench", projectId: route.projectId });
              }
              studio.setStudioMode("inbox");
            }}
          >
            <Icon name="inbox" size={14} className="shrink-0" />
            <span className={styles.navItemCopy}>
              <span>{t("studio.modeInbox")}</span>
            </span>
            {inboxCount > 0 ? (
              <span className="ml-auto rounded-xs bg-[color-mix(in_srgb,var(--arbor-attention)_14%,transparent)] px-1.5 py-0 font-mono text-caption font-medium text-attention tabular-nums">
                {inboxCount}
              </span>
            ) : null}
          </button>
        </div>
      ) : null}

      {showSidebarWorkspaceTree && treeData !== undefined && route !== null ? (
        <section
          aria-label={t("studio.treeSectionCaption")}
          className="arbor-thin-scroll flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto border-0 border-t border-solid border-rail-line/60 pt-2.5"
        >
          <div className="flex items-center justify-between px-2.5 py-0.5 text-caption font-medium text-rail-muted">
            <span>{t("studio.treeSectionCaption")}</span>
            <span className="font-mono text-caption tabular-nums">
              {treeData.nodes.length}
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            {treeData.nodes.map((node) => {
              const depth =
                treePresented?.depths.get(node.workspaceId as string) ?? 0;
              const activeWorkbenchWorkspaceId =
                studio.studioMode === "graph"
                  ? (studio.inspectedWorkspaceId ?? studio.streamWorkspaceId)
                  : studio.streamWorkspaceId;
              const isWorkbenchSelected =
                route.name === "workbench" &&
                studio.studioMode !== "inbox" &&
                (activeWorkbenchWorkspaceId === node.workspaceId ||
                  (activeWorkbenchWorkspaceId === null &&
                    node.parentWorkspaceId === null));
              const isCurrent =
                isWorkbenchSelected ||
                ((route.name === "workspace" || route.name === "work") &&
                  route.workspaceId === node.workspaceId);
              const isExecuting = Boolean(
                node.isExecuting || node.currentWork?.activeExecution != null,
              );
              const directAttn = directAttentionMap?.get(
                String(node.workspaceId),
              );
              const directActionRequired =
                directAttn?.directActionRequired ??
                node.subtreeAttention.actionRequired;
              const directAttention =
                directAttn?.directAttention ?? node.subtreeAttention.attention;
              const childOnlyActionRequired =
                directActionRequired === 0
                  ? (directAttn?.childActionRequired ?? 0)
                  : 0;
              const dotState = deriveWorkspaceDotState({
                status: node.status,
                currentWorkStatus: node.currentWork?.status,
                activeExecutionPresent: isExecuting,
                actionRequired: directActionRequired,
                attention: directAttention,
              });
              const guideOffsets = Array.from(
                { length: depth },
                (_, level) => 12 + level * 12,
              );
              return (
                <div key={node.workspaceId} className="relative">
                  {guideOffsets.map((leftPx) => (
                    <span
                      key={`${node.workspaceId}:guide:${String(leftPx)}`}
                      aria-hidden="true"
                      className="pointer-events-none absolute top-0 bottom-0 w-px bg-rail-line/55"
                      style={{ left: `${String(leftPx)}px` }}
                    />
                  ))}
                  <button
                    type="button"
                    title={node.name}
                    aria-current={isCurrent ? "true" : undefined}
                    style={
                      {
                        paddingLeft: `${String(10 + depth * 12)}px`,
                      } as CSSProperties
                    }
                    onClick={() => {
                      if (route.name !== "workbench") {
                        navigate({
                          name: "workbench",
                          projectId: route.projectId,
                        });
                      }
                      studio.setInspectedWorkspaceId(node.workspaceId);
                      studio.setStreamWorkspaceId(node.workspaceId);
                      if (
                        studio.studioMode === "inbox" ||
                        studio.studioMode === "graph"
                      ) {
                        studio.setStudioMode("stream");
                      }
                    }}
                    className={cn(
                      "arbor-ui-ease flex h-[30px] w-full cursor-pointer items-center justify-between gap-1.5 rounded-md border-0 pr-2.5 text-left font-sans text-caption",
                      isCurrent
                        ? "bg-rail-raised font-medium text-rail-ink"
                        : "bg-transparent text-rail-muted hover:bg-rail-raised/70 hover:text-rail-ink",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <StudioStatusDot state={dotState} />
                      <span className="truncate">
                        {node.parentWorkspaceId === null &&
                        currentProjectName !== undefined &&
                        node.name === currentProjectName
                          ? t("studio.railMainWorkspace")
                          : node.name}
                      </span>
                    </span>
                    {directActionRequired > 0 ? (
                      <span className="rounded-xs bg-[color-mix(in_srgb,var(--arbor-attention)_14%,transparent)] px-1 font-mono text-caption text-attention tabular-nums">
                        {directActionRequired}
                      </span>
                    ) : childOnlyActionRequired > 0 ? (
                      <span
                        role="img"
                        title={t("studio.railChildAttentionHint", {
                          count: childOnlyActionRequired,
                        })}
                        aria-label={t("studio.railChildAttentionHint", {
                          count: childOnlyActionRequired,
                        })}
                        className="size-1.5 shrink-0 rounded-full bg-attention"
                      />
                    ) : isExecuting ? (
                      <span className="shrink-0 font-sans text-caption font-normal text-accent-foreground">
                        {t("studio.railRunning")}
                      </span>
                    ) : isCurrent ? (
                      <span className="shrink-0 font-sans text-caption font-normal text-rail-muted">
                        {t("studio.railIdle")}
                      </span>
                    ) : null}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      <div className="mt-auto flex items-center gap-1 border-t border-solid border-rail-line/60 pt-2.5">
        <button
          type="button"
          className={cn(styles.navItem, "min-w-0 flex-1")}
          onClick={() => studio.setSettingsModalOpen(true)}
        >
          <Icon name="settings" size={14} className="shrink-0" />
          <span className={styles.navItemCopy}>
            <span>{t("shell.nav.settings")}</span>
          </span>
          {totalTokens > 0 ? (
            <span className="ml-auto shrink-0 whitespace-nowrap font-sans text-caption text-rail-muted tabular-nums">
              {t("studio.railTokensUsed", {
                value: formatCompactTokens(totalTokens),
              })}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          className={styles.disconnect}
          onClick={() =>
            setThemePreference(resolvedTheme === "dark" ? "light" : "dark")
          }
          title={
            resolvedTheme === "dark"
              ? t("studio.toggleThemeToLight")
              : t("studio.toggleThemeToDark")
          }
          aria-label={
            resolvedTheme === "dark"
              ? t("studio.toggleThemeToLight")
              : t("studio.toggleThemeToDark")
          }
        >
          <Icon name={resolvedTheme === "dark" ? "sun" : "moon"} size={13} />
        </button>
        <button
          type="button"
          className={styles.disconnect}
          onClick={() => setLocale(locale === "zh-CN" ? "en" : "zh-CN")}
          title={t("shell.topbar.switchLocale")}
          aria-label={t("shell.topbar.switchLocale")}
        >
          <Icon name="globe" size={13} />
        </button>
        {session.token !== "local" ? (
          <button
            type="button"
            className={styles.disconnect}
            onClick={session.clearSession}
            title={t("shell.session.disconnect")}
            aria-label={t("shell.session.disconnect")}
          >
            <Icon name="disconnect" size={14} />
          </button>
        ) : null}
      </div>
    </nav>
  );
}
