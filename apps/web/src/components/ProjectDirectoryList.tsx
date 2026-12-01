import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { navigate, type Route } from "../api/router.js";
import { fetchProjectDirectory } from "../api/transport.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { useSession } from "../session/SessionContext.js";
import { Button } from "./Button.js";
import { Empty } from "./Empty.js";
import { Icon } from "./Icon.js";
import { ProjectDirectoryRow } from "./ProjectDirectoryRow.js";
import { Checkbox } from "./ui/checkbox.js";
import { Input } from "./ui/input.js";

export function ProjectDirectoryList({
  currentProjectId,
  onNavigate,
}: {
  readonly currentProjectId?: string | undefined;
  readonly onNavigate?: ((selected?: Route) => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useSession();
  const filterInputId = useId();
  const filterInput = useRef<HTMLInputElement>(null);
  const [filterText, setFilterText] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const directory = useQuery({
    queryKey: ["project-directory"],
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
      (showArchived ||
        (project.lifecycle === "Open" &&
          project.resourceSource?._tag !== "ConversationOnly")) &&
      `${project.name} ${project.directoryPath ?? ""}`
        .toLocaleLowerCase()
        .includes(filterText.trim().toLocaleLowerCase()),
  );
  useEffect(() => {
    if (!showControls || directory.isPending || directory.isError) return;
    const focusTask = window.setTimeout(() => {
      filterInput.current?.focus();
    }, 0);
    return () => window.clearTimeout(focusTask);
  }, [directory.isError, directory.isPending, showControls]);

  const openRoute = (route: Route, readOnly = false): void => {
    session.setProjectId(route.projectId);
    onNavigate?.(readOnly ? undefined : route);
    navigate(route);
  };

  return (
    <section
      className="grid min-w-0 gap-ui-2"
      aria-label={t("shell.projectDirectory.ariaLabel")}
    >
      {showControls ? (
        <div className="flex flex-wrap items-center gap-ui-2 text-caption text-muted-foreground">
          <div className="relative min-w-32 flex-1">
            <label className="sr-only" htmlFor={filterInputId}>
              {t("shell.projectDirectory.filterLabel")}
            </label>
            <Icon
              name="search"
              size={16}
              className="pointer-events-none absolute inset-y-0 left-2.5 my-auto text-muted-foreground"
            />
            <Input
              id={filterInputId}
              ref={filterInput}
              type="search"
              value={filterText}
              placeholder={t("shell.projectDirectory.filterPlaceholder")}
              onChange={(event) => setFilterText(event.target.value)}
              className="min-h-10 pr-10 pl-9 text-small [&::-webkit-search-cancel-button]:hidden"
            />
            {filterText !== "" && (
              <button
                type="button"
                aria-label={t("shell.projectDirectory.clearFilter")}
                className="absolute inset-y-0 right-0 grid w-10 cursor-pointer place-items-center rounded-sm border-0 bg-transparent text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setFilterText("");
                  filterInput.current?.focus();
                }}
              >
                <Icon name="close" size={15} />
              </button>
            )}
          </div>
          <Checkbox
            label={t("shell.projectDirectory.showArchived")}
            checked={showArchived}
            onCheckedChange={setShowArchived}
          />
          {filterText.trim().length > 0 ? (
            <span className="ml-auto whitespace-nowrap tabular-nums">
              {t("shell.projectDirectory.resultsCount", {
                count: projects.length,
              })}
            </span>
          ) : null}
        </div>
      ) : null}
      {copyStatus !== null ? (
        <p role="status" className="m-0 text-caption text-muted-foreground">
          {copyStatus}
        </p>
      ) : null}
      {directory.isPending ? (
        <Empty>{t("shell.projectDirectory.loading")}</Empty>
      ) : directory.isError || directory.data?.ok !== true ? (
        <div role="alert" className="m-0 text-small text-destructive">
          <p className="m-0 mb-2">{t("shell.projectDirectory.loadError")}</p>
          <Button
            loading={directory.isFetching}
            onClick={() => void directory.refetch()}
          >
            <Icon name="refresh" size={14} />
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
        <div className="grid min-w-0 gap-0.5 overflow-hidden rounded-md border border-solid border-border bg-popover">
          {projects.map((project) => (
            <ProjectDirectoryRow
              key={project.projectId}
              project={project}
              current={project.projectId === currentProjectId}
              openRoute={openRoute}
              onCopy={async (path) => {
                try {
                  await navigator.clipboard.writeText(path);
                  setCopyStatus(t("shell.projectDirectory.copiedPath"));
                } catch {
                  setCopyStatus(t("shell.projectDirectory.copyFailed"));
                }
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}
