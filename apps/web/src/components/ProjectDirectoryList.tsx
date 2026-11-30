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
        <div className="flex flex-wrap items-end gap-ui-2 text-caption text-muted-foreground">
          <label
            htmlFor={filterInputId}
            className="grid min-w-0 flex-1 gap-0.5"
          >
            <span className="sr-only">
              {t("shell.projectDirectory.filterLabel")}
            </span>
            <Input
              id={filterInputId}
              type="search"
              value={filterText}
              placeholder={t("shell.projectDirectory.filterPlaceholder")}
              onChange={(event) => setFilterText(event.target.value)}
              className="box-border h-8 min-h-8 w-full min-w-0 rounded-sm border border-solid border-border bg-background px-2.5 py-1 text-small text-foreground"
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
        <div className="grid min-w-0 divide-y divide-border overflow-hidden rounded-sm border border-solid border-border bg-card">
          {projects.map((project) => {
            const historical =
              project.resourceSource?._tag === "ConversationOnly";
            const canContinue = project.lifecycle === "Open" && !historical;
            return (
              <article
                key={project.projectId}
                aria-label={project.name}
                className="flex flex-col bg-card"
              >
                <button
                  type="button"
                  className="aria-current:bg-accent group flex w-full cursor-pointer items-center justify-between gap-ui-2 border-0 bg-transparent px-ui-3 py-ui-2 text-left font-sans text-foreground transition-colors hover:bg-surface-subtle"
                  aria-label={project.name}
                  aria-current={
                    project.projectId === currentProjectId ? "true" : undefined
                  }
                  title={
                    canContinue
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
                  <span className="grid min-w-0 gap-0.5 wrap-anywhere">
                    <span className="flex flex-wrap items-center gap-ui-2">
                      <strong className="text-small font-semibold">
                        {project.name}
                      </strong>
                      <span className="text-caption text-muted-foreground">
                        {historical
                          ? t("shell.projectDirectory.viewHistory")
                          : project.lifecycle === "Open"
                            ? t("shell.projectDirectory.lifecycleOpen")
                            : t("shell.projectDirectory.lifecycleArchived")}
                      </span>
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
                    {project.updatedAt ? (
                      <span className="text-caption text-subtle">
                        {t("shell.projectDirectory.updatedAt")}{" "}
                        <TimeText iso={project.updatedAt} />
                      </span>
                    ) : null}
                  </span>
                  {project.projectId === currentProjectId ? (
                    <span className="shrink-0 rounded-sm border border-solid border-primary bg-accent px-1.5 py-0.5 text-caption font-medium text-accent-foreground">
                      {t("shell.projectDirectory.currentBadge")}
                    </span>
                  ) : (
                    <Icon
                      name="chevron"
                      size={14}
                      className="shrink-0 text-muted-foreground"
                    />
                  )}
                </button>
                {project.directoryPath || canContinue ? (
                  <div className="flex flex-wrap items-center gap-1 border-t border-solid border-border/60 bg-surface-subtle px-ui-2 py-1">
                    {canContinue ? (
                      <>
                        <Button
                          className="min-h-6 h-6 px-2 py-0 text-caption"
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
                          className="min-h-6 h-6 px-2 py-0 text-caption"
                          onClick={() =>
                            openRoute({
                              name: "settings",
                              projectId: project.projectId,
                            })
                          }
                        >
                          {t("shell.projectDirectory.manageProject")}
                        </Button>
                      </>
                    ) : null}
                    {project.directoryPath ? (
                      <Button
                        className="min-h-6 h-6 px-2 py-0 text-caption text-muted-foreground"
                        onClick={() => {
                          void (async () => {
                            try {
                              await navigator.clipboard.writeText(
                                project.directoryPath ?? "",
                              );
                              setCopyStatus(
                                t("shell.projectDirectory.copiedPath"),
                              );
                            } catch {
                              setCopyStatus(
                                t("shell.projectDirectory.copyFailed"),
                              );
                            }
                          })();
                        }}
                      >
                        {t("shell.projectDirectory.copyPath")}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
