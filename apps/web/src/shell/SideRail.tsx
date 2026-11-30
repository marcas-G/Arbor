import { useQuery } from "@tanstack/react-query";
import { formatRoute, type Route } from "../api/router.js";
import { fetchProjectDirectory } from "../api/transport.js";
import { ArborMark } from "../components/ArborMark.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { useSession } from "../session/SessionContext.js";
import { handleNavLinkClick, NAV_ITEMS } from "./navItems.js";
import styles from "./shell.styles.js";
import { usePassiveCachedView } from "./usePassiveCachedView.js";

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
      aria-keyshortcuts="Control+K Meta+K"
      onClick={onOpen}
    >
      <span className={styles.projectGlyph}>
        <Icon name="folder" size={18} />
      </span>
      <span className={styles.projectCopy}>
        <span className={styles.projectLabel}>
          {t("shell.projectSwitcher.currentProject")}
        </span>
        <span className={styles.projectName}>
          {current?.name ?? t("shell.projectSwitcher.selectProject")}
        </span>
        {current?.directoryPath ? (
          <span className={styles.projectPath} dir="auto">
            {current.directoryPath}
          </span>
        ) : null}
      </span>
      <kbd className="hidden rounded-sm border border-solid border-border bg-card px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground min-[64rem]:inline-flex">
        {t("shell.projectSwitcher.shortcutHint")}
      </kbd>
      <Icon name="chevron" size={13} className={styles.projectChevron} />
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
          <ArborMark className="size-8" />
        </span>
        <span className={styles.brandCopy}>
          <span className={styles.brand}>Arbor</span>
          <span className={styles.brandTagline}>
            {t("shell.brand.tagline")}
          </span>
        </span>
      </div>
      <ProjectSwitcher route={route} onOpen={onOpenProjects} />
      {route && (
        <div className={styles.navSection}>
          <span className={styles.navCaption}>
            {t("shell.brand.navCaption")}
          </span>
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
                    targetRoute === null
                      ? "pointer-events-none opacity-45"
                      : "",
                  )}
                  aria-disabled={targetRoute === null ? "true" : undefined}
                  aria-current={active ? "page" : undefined}
                  onClick={(event) => handleNavLinkClick(event, targetRoute)}
                >
                  <Icon name={item.icon} size={17} />
                  <span className={styles.navItemCopy}>
                    <span>{t(item.labelKey)}</span>
                    <small>{t(item.descKey)}</small>
                  </span>
                  {badgeCount !== null ? (
                    <span className="ml-auto rounded-sm border border-solid border-rail-line bg-rail px-1.5 py-0 font-mono text-caption font-medium text-rail-ink tabular-nums">
                      {badgeCount}
                    </span>
                  ) : null}
                </a>
              );
            })}
          </div>
        </div>
      )}
      <div className={styles.sessionBlock}>
        <span className={styles.avatar} aria-hidden="true" />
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
          <Icon name="disconnect" size={15} />
        </button>
      </div>
    </nav>
  );
}
