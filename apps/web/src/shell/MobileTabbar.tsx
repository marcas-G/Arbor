import { navigate, type Route } from "../api/router.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { useSession } from "../session/SessionContext.js";
import { useStudio } from "../studio/StudioContext.js";
import styles from "./shell.styles.js";
import { usePassiveProjectInboxCount } from "./usePassiveCachedView.js";
import { useShellProjectDirectory } from "./useShellProjectDirectory.js";

export function MobileTabbar({
  route,
  projectPanelOpen,
  onOpenProjects,
}: {
  readonly route: Route | null;
  readonly projectPanelOpen?: boolean | undefined;
  readonly onOpenProjects?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useSession();
  const studio = useStudio();
  const inboxCount = usePassiveProjectInboxCount(route?.projectId ?? null);
  const { projectUnavailable } = useShellProjectDirectory(
    route?.projectId ?? null,
  );
  if (session.token === null) {
    return null;
  }

  const workbenchUnavailable = route === null || projectUnavailable;
  const isChatActive =
    !workbenchUnavailable &&
    route.name === "workbench" &&
    (studio.studioMode === "stream" || studio.studioMode === "split");
  const isGraphActive =
    !workbenchUnavailable &&
    route.name === "workbench" &&
    studio.studioMode === "graph";
  const isInboxActive =
    !workbenchUnavailable &&
    route.name === "workbench" &&
    studio.studioMode === "inbox";

  const openWorkbenchMode = (mode: "stream" | "graph" | "inbox"): void => {
    if (workbenchUnavailable) return;
    if (route.name !== "workbench") {
      navigate({ name: "workbench", projectId: route.projectId });
    }
    studio.setStudioMode(mode);
  };

  return (
    <nav
      className={styles.tabbar}
      aria-label={t("shell.brand.mobileNavAriaLabel")}
    >
      <button
        type="button"
        disabled={workbenchUnavailable}
        className={cn(
          styles.tabItem,
          isChatActive && styles.tabItemActive,
          workbenchUnavailable && "pointer-events-none opacity-45",
        )}
        aria-current={isChatActive ? "page" : undefined}
        onClick={() => openWorkbenchMode("stream")}
      >
        <Icon name="conversation" size={18} />
        <span>{t("studio.streamChat")}</span>
      </button>
      <button
        type="button"
        disabled={workbenchUnavailable}
        className={cn(
          styles.tabItem,
          isGraphActive && styles.tabItemActive,
          workbenchUnavailable && "pointer-events-none opacity-45",
        )}
        aria-current={isGraphActive ? "page" : undefined}
        onClick={() => openWorkbenchMode("graph")}
      >
        <Icon name="tree" size={18} />
        <span>{t("studio.modeGraph")}</span>
      </button>
      <button
        type="button"
        disabled={workbenchUnavailable}
        className={cn(
          styles.tabItem,
          isInboxActive && styles.tabItemActive,
          workbenchUnavailable && "pointer-events-none opacity-45",
        )}
        aria-current={isInboxActive ? "page" : undefined}
        onClick={() => openWorkbenchMode("inbox")}
      >
        <Icon name="inbox" size={18} />
        <span className="inline-flex items-center gap-1">
          <span>{t("studio.modeInbox")}</span>
          {inboxCount > 0 ? (
            <span className="rounded-xs bg-[color-mix(in_srgb,var(--arbor-attention)_14%,transparent)] px-1 font-mono text-caption leading-none font-medium text-attention tabular-nums">
              {inboxCount}
            </span>
          ) : null}
        </span>
      </button>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={projectPanelOpen}
        className={cn(styles.tabItem, projectPanelOpen && styles.tabItemActive)}
        onClick={() => onOpenProjects?.()}
      >
        <Icon name="folder-open" size={18} />
        <span>{t("shell.projectSwitcher.projectCenter")}</span>
      </button>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={studio.settingsModalOpen}
        className={cn(
          styles.tabItem,
          (studio.settingsModalOpen || route?.name === "settings") &&
            styles.tabItemActive,
        )}
        onClick={() => studio.setSettingsModalOpen(true)}
      >
        <Icon name="settings" size={18} />
        <span>{t("shell.nav.settings")}</span>
      </button>
    </nav>
  );
}
