/**
 * web-v1 bootstrap entry: when connected with no project in the URL/session,
 * `/` has no project-scoped route. This page renders the CreateProject form
 * and, on commit, enters the new project's Root Workbench. No new
 * transport/command semantics: it reuses the frozen CreateProjectForm +
 * navigate.
 */
import type { ReactNode } from "react";
import { CreateProjectForm } from "../../commands/forms/CreateProjectForm.js";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { Empty } from "../../components/Empty.js";
import { Icon } from "../../components/Icon.js";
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
  return (
    <div className="mx-auto grid min-h-[calc(100vh-10rem)] w-full max-w-[66rem] grid-cols-[minmax(0,1.15fr)_minmax(22rem,0.85fr)] items-start gap-ui-6 pt-6 max-[64rem]:grid-cols-1">
      <section className="flex max-w-[38rem] flex-col items-start gap-ui-3 max-[64rem]:hidden">
        <span className="grid h-14 w-14 place-items-center rounded-lg bg-accent text-primary">
          <Icon name="leaf" size={28} />
        </span>
        <p className="m-0 text-caption font-bold tracking-[0.12em] text-primary">
          {t("shell.bootstrap.eyebrow")}
        </p>
        <h1 className="m-0 text-display leading-tight tracking-[-0.03em] text-foreground">
          {t("shell.bootstrap.title")}
        </h1>
        <p className="m-0 max-w-[32rem] leading-[1.7] text-muted-foreground">
          {t("shell.bootstrap.description")}
        </p>
      </section>
      <div className="grid min-w-0 gap-ui-3">
        <h2 className="m-0 text-title text-foreground">
          {t("shell.bootstrap.existingProjects")}
        </h2>
        <ProjectDirectoryList />
        <h2 className="m-0 text-title text-foreground">
          {t("shell.bootstrap.newProject")}
        </h2>
        {actor !== "" ? (
          <CreateProjectForm
            actor={actor}
            token={session.token ?? undefined}
            onSubmitted={onSubmitted}
            quickStart
          />
        ) : (
          <Empty>{t("shell.bootstrap.missingActor")}</Empty>
        )}
      </div>
    </div>
  );
}
