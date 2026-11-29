import type { MouseEvent } from "react";
import { navigate, type Route } from "../api/router.js";
import type { IconName } from "../components/Icon.js";
import type { MessageKey } from "../i18n/types.js";

export type NavKey =
  | "workbench"
  | "tree"
  | "queue"
  | "attention"
  | "usage"
  | "settings";

export interface NavItem {
  readonly key: NavKey;
  readonly labelKey: MessageKey;
  readonly descKey: MessageKey;
  readonly icon: IconName;
  readonly match: (route: Route) => boolean;
  readonly toRoute: (projectId: string) => Route;
}

export const NAV_ITEMS: ReadonlyArray<NavItem> = [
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

export function handleNavLinkClick(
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
