import { useQueryClient } from "@tanstack/react-query";
import { formatRoute, navigate, type Route } from "../api/router.js";
import { Icon } from "../components/Icon.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { useSession } from "../session/SessionContext.js";
import { handleNavLinkClick, NAV_ITEMS } from "./navItems.js";
import styles from "./shell.styles.js";

export function MobileTabbar({
  route,
  onOpenProjects,
}: {
  readonly route: Route | null;
  readonly onOpenProjects: () => void;
}) {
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
          <DropdownMenuItem onSelect={onOpenProjects}>
            <Icon name="folder" size={16} className="mr-2" />
            {t("shell.projectSwitcher.projectCenter")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={route === null}
            onSelect={() => {
              if (route !== null)
                navigate({ name: "usage", projectId: route.projectId });
            }}
          >
            <Icon name="usage" size={16} className="mr-2" />
            {t("shell.nav.usage")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={route === null}
            onSelect={() => {
              if (route !== null)
                navigate({ name: "settings", projectId: route.projectId });
            }}
          >
            <Icon name="settings" size={16} className="mr-2" />
            {t("shell.nav.settings")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              void queryClient.invalidateQueries({ queryKey: ["view"] });
            }}
          >
            <Icon name="refresh" size={16} className="mr-2" />
            {t("shell.nav.refreshData")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={session.clearSession}>
            <Icon name="disconnect" size={16} className="mr-2" />
            {t("shell.session.disconnect")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </nav>
  );
}
