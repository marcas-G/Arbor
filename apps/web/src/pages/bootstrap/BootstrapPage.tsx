/**
 * web-v1 bootstrap entry: when connected with no project in the URL/session,
 * `/` has no project-scoped route. Folder-First IDE start panel: when zero
 * projects exist yet, presents a single centered workspace opener with no
 * empty-list noise; when projects exist, pairs a compact recent-projects pane
 * with the Folder-First CreateProjectForm (`embedded` to avoid nested cards).
 */
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { fetchProjectDirectory } from "../../api/transport.js";
import { CreateProjectForm } from "../../commands/forms/CreateProjectForm.js";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { GrowthPrint } from "../../components/ArborMark.js";
import { Empty } from "../../components/Empty.js";
import { ProjectDirectoryList } from "../../components/ProjectDirectoryList.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { useSession } from "../../session/SessionContext.js";

export function BootstrapPage({
  onSubmitted,
}: {
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
}): ReactNode {
  const { t } = useI18n();
  const session = useSession();
  const actor = session.actor?.trim() ?? "";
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
  const confirmedEmpty =
    directory.isSuccess &&
    directory.data.ok === true &&
    directory.data.dto.projects.length === 0;

  return (
    <div className="mx-auto grid w-full max-w-[64rem] content-start gap-ui-5 py-ui-3 md:py-ui-5">
      <header className="relative isolate flex min-w-0 items-center justify-between gap-ui-4 overflow-hidden border-y border-solid border-border py-ui-4 sm:py-ui-5">
        <div className="min-w-0">
          <h1 className="m-0 text-display font-semibold leading-tight tracking-tight text-foreground sm:text-[2.5rem]">
            {t("shell.bootstrap.title")}
          </h1>
          <p className="mt-ui-2 mb-0 max-w-prose text-small leading-relaxed text-muted-foreground">
            {t("shell.bootstrap.description")}
          </p>
        </div>
        <GrowthPrint className="pointer-events-none size-20 shrink-0 text-primary opacity-65 sm:size-28" />
      </header>
      <div className="grid min-w-0 items-start gap-ui-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {!confirmedEmpty && (
          <section className="grid min-w-0 content-start gap-ui-3">
            <h2 className="m-0 text-title font-semibold text-foreground">
              {t("shell.bootstrap.existingProjects")}
            </h2>
            <ProjectDirectoryList />
          </section>
        )}
        <section
          key="project-opener"
          className={
            confirmedEmpty
              ? "grid min-w-0 gap-ui-4 lg:col-span-2 lg:grid-cols-[minmax(12rem,0.6fr)_minmax(0,1.4fr)] lg:gap-ui-6"
              : "grid min-w-0 gap-ui-3"
          }
        >
          <div className="grid content-start justify-items-start gap-ui-2">
            <h2 className="m-0 text-title font-semibold text-foreground">
              {t("shell.bootstrap.newProject")}
            </h2>
            {confirmedEmpty && (
              <p className="m-0 max-w-prose text-small leading-relaxed text-muted-foreground">
                {t("shell.projectDirectory.emptyAll")}
              </p>
            )}
          </div>
          <div className="min-w-0 rounded-md border border-solid border-border bg-card p-ui-3 sm:p-ui-5">
            {actor !== "" ? (
              <CreateProjectForm
                actor={actor}
                token={session.token ?? undefined}
                onSubmitted={onSubmitted}
                embedded
                quickStart
              />
            ) : (
              <Empty>{t("shell.bootstrap.missingActor")}</Empty>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
