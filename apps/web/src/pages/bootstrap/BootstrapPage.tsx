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

  const createSection = (
    <section className="flex min-w-0 flex-col gap-ui-3 rounded-lg border border-solid border-border bg-card p-ui-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 pb-ui-2">
        <h2 className="m-0 text-title font-semibold text-foreground">
          {t("shell.bootstrap.newProject")}
        </h2>
        {confirmedEmpty ? (
          <span className="text-caption text-muted-foreground">
            {t("shell.projectDirectory.emptyAll")}
          </span>
        ) : null}
      </div>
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
    </section>
  );

  return (
    <div
      className={
        confirmedEmpty
          ? "mx-auto flex w-full max-w-[54rem] flex-col gap-ui-4 py-ui-3"
          : "mx-auto flex w-full max-w-[54rem] flex-col gap-ui-4 py-ui-3"
      }
    >
      <header className="relative isolate flex min-h-44 flex-col justify-end gap-2 overflow-hidden rounded-lg bg-rail px-ui-5 py-ui-5 text-rail-ink sm:min-h-52 sm:px-ui-6 sm:py-ui-6">
        <GrowthPrint className="pointer-events-none absolute -right-16 -top-14 -z-10 size-64 text-growth opacity-20 sm:-right-6 sm:-top-20 sm:size-80 sm:opacity-65" />
        <h1 className="m-0 max-w-[70%] text-display font-semibold tracking-tight">
          {t("shell.bootstrap.title")}
        </h1>
        <p className="m-0 max-w-[68%] text-small leading-relaxed text-rail-muted">
          {t("shell.bootstrap.description")}
        </p>
      </header>

      {confirmedEmpty ? (
        createSection
      ) : (
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(22rem,1.08fr)] items-start gap-ui-4 max-[56rem]:grid-cols-1">
          <section className="flex min-w-0 flex-col gap-ui-2 rounded-md border border-solid border-border bg-card p-ui-3">
            <h2 className="m-0 border-b border-solid border-border pb-ui-2 text-title font-semibold text-foreground">
              {t("shell.bootstrap.existingProjects")}
            </h2>
            <ProjectDirectoryList />
          </section>
          {createSection}
        </div>
      )}
    </div>
  );
}
