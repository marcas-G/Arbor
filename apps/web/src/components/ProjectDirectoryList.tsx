import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { requestModelSetupDialog } from "../api/modelConfigurationEvents.js";
import { navigate, type Route } from "../api/router.js";
import { fetchProjectDirectory } from "../api/transport.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import { writeLastProjectId } from "../pages/bootstrap/lastProjectPreference.js";
import { useSession } from "../session/SessionContext.js";
import { Button } from "./Button.js";
import { Empty } from "./Empty.js";
import { Icon } from "./Icon.js";
import { Checkbox } from "./ui/checkbox.js";
import { Input } from "./ui/input.js";

function formatRelativeActivity(
  iso: string,
  locale: string,
  t: TranslateFn,
): string {
  const millis = Date.parse(iso);
  if (!Number.isFinite(millis)) return iso;
  const diffSec = Math.floor((Date.now() - millis) / 1000);
  if (diffSec >= 0 && diffSec < 60) {
    return t("studio.timeJustNow");
  }
  if (diffSec >= 60 && diffSec < 3600) {
    return t("studio.timeMinutesAgo", { count: Math.floor(diffSec / 60) });
  }
  if (diffSec >= 3600 && diffSec < 86_400) {
    return t("studio.timeHoursAgo", { count: Math.floor(diffSec / 3600) });
  }
  if (diffSec >= 86_400 && diffSec < 86_400 * 7) {
    return t("studio.timeDaysAgo", { count: Math.floor(diffSec / 86_400) });
  }
  const intlLocale = locale === "zh-CN" ? "zh-CN" : "en-US";
  return new Date(millis).toLocaleDateString(intlLocale, {
    month: "short",
    day: "numeric",
    year:
      new Date(millis).getFullYear() === new Date().getFullYear()
        ? undefined
        : "numeric",
  });
}

export function ProjectDirectoryList({
  currentProjectId,
  onNavigate,
}: {
  readonly currentProjectId?: string | undefined;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const { locale, t } = useI18n();
  const session = useSession();
  const filterInputId = useId();
  const [filterText, setFilterText] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const showCopyFeedback = (message: string): void => {
    setCopyStatus(message);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopyStatus(null);
    }, 2500);
  };
  const directory = useQuery({
    queryKey: ["project-directory"],
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      fetchProjectDirectory({
        token: session.token,
        signal,
        onUnauthenticated: session.reportUnauthenticated,
      }).then((outcome) => {
        if (!outcome.ok) throw outcome.problem;
        return outcome;
      }),
    enabled: session.token !== null,
  });
  const allProjects =
    directory.data?.ok === true ? directory.data.dto.projects : [];
  const showControls =
    allProjects.length > 0 || filterText.trim().length > 0 || showArchived;
  const projects = allProjects.filter(
    (project) =>
      (showArchived || project.lifecycle === "Open") &&
      `${project.name} ${project.directoryPath ?? ""}`
        .toLocaleLowerCase()
        .includes(filterText.trim().toLocaleLowerCase()),
  );
  const openRoute = (route: Route): void => {
    writeLastProjectId(route.projectId);
    session.setProjectId(route.projectId);
    onNavigate?.();
    navigate(route);
  };

  return (
    <section
      className="grid min-w-0 gap-ui-2"
      aria-label={t("shell.projectDirectory.ariaLabel")}
    >
      {showControls ? (
        <div className="flex flex-wrap items-center gap-ui-2 text-caption text-muted-foreground">
          <label
            htmlFor={filterInputId}
            className="relative grid min-w-0 flex-1"
          >
            <span className="sr-only">
              {t("shell.projectDirectory.filterLabel")}
            </span>
            <Icon
              name="command"
              size={13}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-subtle"
            />
            <Input
              id={filterInputId}
              type="search"
              value={filterText}
              placeholder={t("shell.projectDirectory.filterPlaceholder")}
              onChange={(event) => setFilterText(event.target.value)}
              className="arbor-ui-ease box-border h-8 min-h-8 w-full min-w-0 rounded-md border border-solid border-border/70 bg-surface-subtle/40 py-1 pr-2.5 pl-8 text-small text-foreground hover:border-border-strong/70 focus-visible:bg-background"
            />
          </label>
          <Checkbox
            label={t("shell.projectDirectory.showArchived")}
            checked={showArchived}
            onCheckedChange={setShowArchived}
          />
        </div>
      ) : null}
      {copyStatus !== null ? (
        <p role="status" className="m-0 text-caption text-muted-foreground">
          {copyStatus}
        </p>
      ) : null}
      {directory.isPending ? (
        <Empty>{t("shell.projectDirectory.loading")}</Empty>
      ) : (directory.error as { readonly code?: string } | null)?.code ===
        "model/configuration-required" ? (
        <div className="flex flex-wrap items-center justify-between gap-ui-2 rounded-sm border border-solid border-border bg-surface-subtle p-ui-3 text-small text-muted-foreground">
          <p className="m-0 min-w-0 flex-1">
            {t("settings.modelServices.gate.configurationRequiredBanner")}
          </p>
          <Button
            type="button"
            variant="primary"
            onClick={() => requestModelSetupDialog("manual")}
          >
            {t("settings.modelServices.gate.openModelSetupAction")}
          </Button>
        </div>
      ) : directory.isError || directory.data?.ok !== true ? (
        <div role="alert" className="m-0 text-small text-destructive">
          <p className="m-0 mb-2">{t("shell.projectDirectory.loadError")}</p>
          <Button
            loading={directory.isFetching}
            onClick={() => void directory.refetch()}
          >
            {t("shell.projectDirectory.reload")}
          </Button>
        </div>
      ) : projects.length === 0 ? (
        <Empty>
          {filterText.trim().length > 0
            ? t("shell.projectDirectory.emptyFiltered")
            : allProjects.length > 0
              ? t("shell.projectDirectory.emptyActiveOnly")
              : t("shell.projectDirectory.emptyAll")}
        </Empty>
      ) : (
        <div className="grid min-w-0 divide-y divide-border/55 overflow-hidden rounded-lg border border-solid border-border/65 bg-card">
          {projects.map((project) => {
            const isCurrent = project.projectId === currentProjectId;
            return (
              <article
                key={project.projectId}
                aria-label={project.name}
                className={cn(
                  "group relative flex items-center justify-between gap-2.5 px-3.5 py-2.5 transition-colors",
                  isCurrent
                    ? "bg-accent/20 hover:bg-accent/30"
                    : "bg-card hover:bg-surface-subtle/60",
                )}
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-ui-2 rounded-xs border-0 bg-transparent p-0 text-left font-sans text-foreground"
                  aria-label={project.name}
                  aria-current={isCurrent ? "true" : undefined}
                  title={
                    project.lifecycle === "Open"
                      ? t("shell.projectDirectory.openProject")
                      : t("shell.projectDirectory.viewHistory")
                  }
                  onClick={() =>
                    openRoute({
                      name: "workbench",
                      projectId: project.projectId,
                    })
                  }
                >
                  <span className="grid min-w-0 flex-1 gap-0.5 wrap-anywhere">
                    <span className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <strong className="text-small font-semibold text-foreground">
                          {project.name}
                        </strong>
                        {isCurrent ? (
                          <span className="shrink-0 rounded-sm border border-solid border-primary/25 bg-accent px-1.5 py-0 text-caption font-medium text-accent-foreground">
                            {t("shell.projectDirectory.currentBadge")}
                          </span>
                        ) : null}
                        {project.lifecycle !== "Open" ? (
                          <span className="rounded-sm bg-surface-subtle px-1.5 py-0 text-caption text-muted-foreground">
                            {t("shell.projectDirectory.lifecycleArchived")}
                          </span>
                        ) : null}
                        {typeof project.activeWorkspaceCount === "number" ? (
                          <span className="shrink-0 rounded-sm bg-surface-subtle px-1.5 py-0 font-mono text-caption text-muted-foreground tabular-nums">
                            {t("studio.projectWorkspaceCount", {
                              count: project.activeWorkspaceCount,
                            })}
                          </span>
                        ) : null}
                        {typeof project.pendingAttentionCount === "number" &&
                        project.pendingAttentionCount > 0 ? (
                          <span
                            data-testid="project-pending-attention-badge"
                            className="shrink-0 rounded-sm bg-[color-mix(in_srgb,var(--arbor-attention)_14%,transparent)] px-1.5 py-0 font-mono text-caption font-medium text-attention tabular-nums"
                          >
                            {t("studio.projectPendingAttention", {
                              count: project.pendingAttentionCount,
                            })}
                          </span>
                        ) : null}
                      </span>
                      {project.lastActivityAt || project.updatedAt ? (
                        <span className="shrink-0 text-caption text-subtle">
                          <time
                            dateTime={
                              project.lastActivityAt ?? project.updatedAt
                            }
                            title={project.lastActivityAt ?? project.updatedAt}
                            className="font-mono tabular-nums"
                          >
                            {formatRelativeActivity(
                              project.lastActivityAt ?? project.updatedAt,
                              locale,
                              t,
                            )}
                          </time>
                        </span>
                      ) : null}
                    </span>
                    {project.directoryPath ? (
                      <span
                        className="truncate font-mono text-caption text-muted-foreground"
                        title={project.directoryPath}
                      >
                        {project.directoryPath}
                      </span>
                    ) : project.directoryPath === null ? (
                      <span className="font-mono text-caption text-muted-foreground">
                        {t("shell.projectDirectory.noFolder")}
                      </span>
                    ) : null}
                  </span>
                </button>
                <div className="flex shrink-0 items-center gap-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
                  {project.lifecycle === "Open" ? (
                    <button
                      type="button"
                      aria-label={t(
                        "shell.projectDirectory.continueConversation",
                      )}
                      title={t("shell.projectDirectory.continueConversation")}
                      className="arbor-ui-ease grid h-7 w-7 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() =>
                        openRoute({
                          name: "workbench",
                          projectId: project.projectId,
                        })
                      }
                    >
                      <Icon name="conversation" size={14} />
                    </button>
                  ) : null}
                  {project.directoryPath ? (
                    <button
                      type="button"
                      aria-label={t("shell.projectDirectory.copyPath")}
                      title={t("shell.projectDirectory.copyPath")}
                      className="arbor-ui-ease grid h-7 w-7 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => {
                        void (async () => {
                          try {
                            await navigator.clipboard.writeText(
                              project.directoryPath ?? "",
                            );
                            showCopyFeedback(
                              t("shell.projectDirectory.copiedPath"),
                            );
                          } catch {
                            showCopyFeedback(
                              t("shell.projectDirectory.copyFailed"),
                            );
                          }
                        })();
                      }}
                    >
                      <Icon name="copy" size={14} />
                    </button>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
