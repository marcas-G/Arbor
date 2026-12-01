import { useQuery } from "@tanstack/react-query";
import type { Route } from "../api/router.js";
import { fetchProjectDirectory } from "../api/transport.js";
import { Button } from "../components/Button.js";
import { FreshnessChip } from "../components/FreshnessChip.js";
import { Icon } from "../components/Icon.js";
import { RefreshingStatus } from "../components/RefreshingStatus.js";
import { WORKSPACE_TAB_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { useFreshness } from "../providers/AppProviders.js";
import { useSession } from "../session/SessionContext.js";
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
        </button>
        <span aria-hidden="true" className={styles.breadcrumbSeparator}>
          /
        </span>
        <strong>{breadcrumbText}</strong>
      </div>
      <div className={styles.topbarStatus}>
        <span className="max-[47.99rem]:hidden">
          <RefreshingStatus />
        </span>
        {route !== null ? <FreshnessChip state={freshness.state} /> : null}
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
          <Icon name={resolvedTheme === "dark" ? "sun" : "moon"} size={14} />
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
      </div>
    </header>
  );
}
