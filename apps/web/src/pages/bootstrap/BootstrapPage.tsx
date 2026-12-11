/**
 * web-v1 bootstrap entry: when connected with no project in the URL/session,
 * `/` has no project-scoped route. Folder-First IDE start panel: when zero
 * projects exist yet (or while `/projects` is still loading), presents a single
 * centered workspace opener without remounting `CreateProjectForm`; when
 * projects already exist, presents a single unified project list card where
 * "New Project" expands inline in place (never opening a separate page).
 */
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { navigate } from "../../api/router.js";
import { fetchProjectDirectory } from "../../api/transport.js";
import { CreateProjectForm } from "../../commands/forms/CreateProjectForm.js";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { Icon } from "../../components/Icon.js";
import { ProjectDirectoryList } from "../../components/ProjectDirectoryList.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { useSession } from "../../session/SessionContext.js";
import {
  clearLastProjectId,
  hasVisitedProjectInSession,
  markProjectVisitedInSession,
  readLastProjectId,
} from "./lastProjectPreference.js";

export function BootstrapPage({
  onSubmitted,
}: {
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
}): ReactNode {
  const { t } = useI18n();
  const session = useSession();
  const actor = session.actor?.trim() ?? "";
  const [createExpanded, setCreateExpanded] = useState(false);
  const autoRestoredRef = useRef(false);
  const [autoRestoreCandidate] = useState<string | null>(() =>
    hasVisitedProjectInSession() ? null : readLastProjectId(),
  );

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

  const fetchedProjects =
    directory.isSuccess && directory.data.ok === true
      ? directory.data.dto.projects
      : null;

  const restorableProject =
    fetchedProjects !== null && autoRestoreCandidate !== null
      ? fetchedProjects.find(
          (project) =>
            project.projectId === autoRestoreCandidate &&
            project.lifecycle === "Open",
        )
      : undefined;

  useEffect(() => {
    if (fetchedProjects === null || autoRestoreCandidate === null) {
      return;
    }
    if (restorableProject !== undefined) {
      if (autoRestoredRef.current) return;
      autoRestoredRef.current = true;
      markProjectVisitedInSession();
      session.setProjectId(restorableProject.projectId);
      navigate(
        { name: "workbench", projectId: restorableProject.projectId },
        { replace: true },
      );
      return;
    }
    clearLastProjectId();
  }, [autoRestoreCandidate, fetchedProjects, restorableProject, session]);

  const confirmedEmpty =
    fetchedProjects !== null && fetchedProjects.length === 0;
  const hasExistingProjects =
    fetchedProjects !== null && fetchedProjects.length > 0;
  const isAutoRestoring = restorableProject !== undefined;
  const showInlineCreate =
    !isAutoRestoring && (confirmedEmpty || directory.isError || createExpanded);

  return (
    <div
      className={
        hasExistingProjects
          ? "mx-auto my-auto flex w-full max-w-[42rem] flex-col gap-ui-3 py-ui-3"
          : "mx-auto my-auto flex w-full max-w-[34rem] flex-col gap-ui-3 py-ui-4"
      }
    >
      <h1 className="sr-only">{t("shell.bootstrap.title")}</h1>

      <section className="flex min-w-0 flex-col gap-ui-4 rounded-lg border border-solid border-border/65 bg-card p-6 shadow-card max-[47.99rem]:p-ui-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-solid border-border/60 pb-3">
          <h2 className="m-0 text-title font-semibold tracking-[-0.015em] text-foreground">
            {confirmedEmpty || directory.isError
              ? t("shell.bootstrap.newProject")
              : t("shell.bootstrap.existingProjects")}
          </h2>
          {confirmedEmpty ? (
            <span className="text-caption text-subtle">
              {t("shell.projectDirectory.emptyAll")}
            </span>
          ) : hasExistingProjects && !isAutoRestoring ? (
            <Button
              type="button"
              variant={createExpanded ? "quiet" : "primary"}
              aria-expanded={createExpanded}
              onClick={() => setCreateExpanded((prev) => !prev)}
            >
              {createExpanded ? (
                t("shell.projectSwitcher.collapseNewProject")
              ) : (
                <>
                  <Icon name="folder-open" size={14} />
                  <span>{t("shell.bootstrap.newProject")}</span>
                </>
              )}
            </Button>
          ) : null}
        </div>

        {isAutoRestoring ? (
          <div role="status" aria-busy="true">
            <Empty>{t("shell.route.confirmingProject")}</Empty>
          </div>
        ) : (
          <>
            {showInlineCreate ? (
              <div
                key="inline-create"
                className={
                  hasExistingProjects
                    ? "border-b border-solid border-border/60 pb-ui-4"
                    : undefined
                }
              >
                {actor !== "" ? (
                  <CreateProjectForm
                    actor={actor}
                    token={session.token ?? undefined}
                    onSubmitted={onSubmitted}
                    embedded
                    quickStart={!hasExistingProjects}
                  />
                ) : (
                  <Empty>{t("shell.bootstrap.missingActor")}</Empty>
                )}
              </div>
            ) : null}

            {confirmedEmpty || directory.isError ? null : (
              <ProjectDirectoryList />
            )}
          </>
        )}
      </section>
    </div>
  );
}
