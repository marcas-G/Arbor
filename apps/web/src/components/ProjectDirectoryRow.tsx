import { useId } from "react";
import type { Route } from "../api/router.js";
import type { ProjectDirectoryEntry } from "../api/transport.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { Icon } from "./Icon.js";
import { TimeText } from "./TimeText.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";

export function ProjectDirectoryRow({
  project,
  current,
  openRoute,
  onCopy,
}: {
  readonly project: ProjectDirectoryEntry;
  readonly current: boolean;
  readonly openRoute: (route: Route, readOnly?: boolean) => void;
  readonly onCopy: (path: string) => void;
}) {
  const { t } = useI18n();
  const pathId = useId();
  const { name, projectId, directoryPath: path } = project;
  const historical = project.resourceSource?._tag === "ConversationOnly";
  const active = project.lifecycle === "Open" && !historical;
  const actionsLabel = t("shell.projectDirectory.actionsFor", { name });
  return (
    <article
      aria-label={name}
      className={cn(
        "group flex min-w-0 items-start rounded-sm bg-popover hover:bg-surface-subtle focus-within:bg-surface-subtle",
        current && "bg-accent/70",
      )}
    >
      <button
        type="button"
        aria-label={name}
        aria-describedby={path ? pathId : undefined}
        aria-current={current || undefined}
        title={t(
          active
            ? "shell.projectDirectory.openProject"
            : "shell.projectDirectory.viewHistory",
        )}
        onClick={() => openRoute({ name: "workbench", projectId }, !active)}
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer items-start gap-2 border-0 border-l-2 border-solid border-transparent bg-transparent px-2 py-2 text-left font-sans text-foreground focus-visible:-outline-offset-2 sm:px-2",
          current && "border-l-primary",
        )}
      >
        <span
          className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-sm bg-surface-subtle text-primary"
          aria-hidden="true"
        >
          <Icon name="folder" size={18} />
        </span>
        <span className="grid min-w-0 gap-1 wrap-anywhere">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <strong className="text-body font-semibold leading-snug">
              {name}
            </strong>
            {current && (
              <span className="text-caption font-medium text-primary">
                {t("shell.projectDirectory.currentBadge")}
              </span>
            )}
            {!active && (
              <span className="text-caption text-muted-foreground">
                {t(
                  historical
                    ? "shell.projectDirectory.viewHistory"
                    : "shell.projectDirectory.lifecycleArchived",
                )}
              </span>
            )}
          </span>
          {path || path === null ? (
            <span
              id={pathId}
              dir="auto"
              className="whitespace-normal font-mono text-caption leading-relaxed text-muted-foreground"
            >
              {path ?? t("shell.projectDirectory.noFolder")}
            </span>
          ) : null}
          {project.updatedAt && (
            <span className="text-caption text-muted-foreground">
              {t("shell.projectDirectory.updatedAt")}{" "}
              <TimeText
                iso={project.updatedAt}
                className="font-sans text-caption"
              />
            </span>
          )}
        </span>
      </button>
      {(active || path) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={actionsLabel}
              aria-describedby={path ? pathId : undefined}
              title={actionsLabel}
              className="mt-1.5 mr-1 grid size-10 shrink-0 cursor-pointer place-items-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent"
            >
              <Icon name="more" size={19} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" collisionPadding={8} sideOffset={2}>
            {active && (
              <DropdownMenuItem
                onSelect={() =>
                  openRoute({
                    name: "workspace",
                    projectId,
                    workspaceId: project.rootWorkspaceId,
                    tab: "conversation",
                  })
                }
              >
                <Icon name="conversation" size={16} className="mr-2" />
                {t("shell.projectDirectory.continueConversation")}
              </DropdownMenuItem>
            )}
            {path && (
              <DropdownMenuItem onSelect={() => onCopy(path)}>
                <Icon name="copy" size={16} className="mr-2" />
                {t("shell.projectDirectory.copyPath")}
              </DropdownMenuItem>
            )}
            {active && (
              <DropdownMenuItem
                onSelect={() => openRoute({ name: "settings", projectId })}
              >
                <Icon name="settings" size={16} className="mr-2" />
                {t("shell.projectDirectory.manageProject")}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </article>
  );
}
