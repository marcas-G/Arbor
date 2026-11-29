import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { navigate, type Route } from "../api/router.js";
import { fetchProjectDirectory } from "../api/transport.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { useSession } from "../session/SessionContext.js";
import { Button } from "./Button.js";
import { Empty } from "./Empty.js";
import { Icon } from "./Icon.js";
import { TimeText } from "./TimeText.js";
import { Checkbox } from "./ui/checkbox.js";
import { Input } from "./ui/input.js";

export function ProjectDirectoryList({
  currentProjectId,
  onNavigate,
}: {
  readonly currentProjectId?: string | undefined;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useSession();
  const filterInputId = useId();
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
      (showArchived || project.lifecycle === "Open") &&
      `${project.name} ${project.directoryPath ?? ""}`
        .toLocaleLowerCase()
        .includes(filterText.trim().toLocaleLowerCase()),
  );
  const openRoute = (route: Route): void => {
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
        <div className="flex flex-wrap items-end gap-ui-3 text-caption text-muted-foreground">
          <label
            htmlFor={filterInputId}
            className="grid min-w-0 flex-1 gap-ui-1"
          >
            {t("shell.projectDirectory.filterLabel")}
            <Input
              id={filterInputId}
              type="search"
              value={filterText}
              placeholder={t("shell.projectDirectory.filterPlaceholder")}
              onChange={(event) => setFilterText(event.target.value)}
              className="box-border min-w-0 w-full rounded-sm border border-solid border-border bg-card p-ui-2 text-foreground"
            />
          </label>
          <Checkbox
            label={t("shell.projectDirectory.showArchived")}
            checked={showArchived}
            onCheckedChange={setShowArchived}
          />
        </div>
      ) : null}
      {copyStatus !== null ? <p role="status">{copyStatus}</p> : null}
      {directory.isPending ? (
        <Empty>{t("shell.projectDirectory.loading")}</Empty>
      ) : directory.isError || directory.data?.ok !== true ? (
        <div role="alert" className="m-0 text-small text-destructive">
          <p>{t("shell.projectDirectory.loadError")}</p>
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
        <div className="grid min-w-0 gap-ui-2">
          {projects.map((project) => (
            <article
              key={project.projectId}
              aria-label={project.name}
              className="overflow-hidden rounded-sm border border-solid border-border bg-card"
            >
              <button
                type="button"
                className="aria-current:bg-accent group flex w-full items-center justify-between gap-ui-3 border-0 bg-transparent p-ui-3 text-left font-sans text-foreground hover:bg-accent"
                aria-label={project.name}
                aria-current={
                  project.projectId === currentProjectId ? "true" : undefined
                }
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
                <span className="grid min-w-0 gap-ui-1 wrap-anywhere">
                  <strong>{project.name}</strong>
                  {project.directoryPath ? (
                    <span
                      className="wrap-anywhere font-mono text-caption text-muted-foreground"
                      title={project.directoryPath}
                    >
                      {project.directoryPath}
                    </span>
                  ) : project.directoryPath === null ? (
                    <span className="font-mono text-caption text-muted-foreground">
                      {t("shell.projectDirectory.noFolder")}
                    </span>
                  ) : null}
                  <span className="flex flex-wrap gap-ui-2 text-caption text-muted-foreground">
                    <span>
                      {project.lifecycle === "Open"
                        ? t("shell.projectDirectory.lifecycleOpen")
                        : t("shell.projectDirectory.lifecycleArchived")}
                    </span>
                    {project.updatedAt ? (
                      <span>
                        {t("shell.projectDirectory.updatedAt")}{" "}
                        <TimeText iso={project.updatedAt} />
                      </span>
                    ) : null}
                  </span>
                </span>
                {project.projectId === currentProjectId ? (
                  <span className="shrink-0 whitespace-nowrap text-caption font-semibold text-accent-foreground">
                    {t("shell.projectDirectory.currentBadge")}
                  </span>
                ) : (
                  <Icon name="chevron" size={15} />
                )}
              </button>
              {project.directoryPath ? (
                <div className="flex flex-wrap gap-ui-2 p-0 px-ui-3 pb-ui-3">
                  <Button
                    onClick={() => {
                      void (async () => {
                        try {
                          await navigator.clipboard.writeText(
                            project.directoryPath ?? "",
                          );
                          setCopyStatus(t("shell.projectDirectory.copiedPath"));
                        } catch {
                          setCopyStatus(t("shell.projectDirectory.copyFailed"));
                        }
                      })();
                    }}
                  >
                    {t("shell.projectDirectory.copyPath")}
                  </Button>
                </div>
              ) : null}
              {project.lifecycle === "Open" ? (
                <div className="flex flex-wrap gap-ui-2 p-0 px-ui-3 pb-ui-3">
                  <Button
                    onClick={() =>
                      openRoute({
                        name: "workspace",
                        projectId: project.projectId,
                        workspaceId: project.rootWorkspaceId,
                        tab: "conversation",
                      })
                    }
                  >
                    {t("shell.projectDirectory.continueConversation")}
                  </Button>
                  <Button
                    onClick={() =>
                      openRoute({
                        name: "settings",
                        projectId: project.projectId,
                      })
                    }
                  >
                    {t("shell.projectDirectory.manageProject")}
                  </Button>
                </div>
              ) : null}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
