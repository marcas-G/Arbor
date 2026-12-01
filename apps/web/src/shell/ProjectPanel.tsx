import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { navigate, type Route } from "../api/router.js";
import { CreateProjectForm } from "../commands/forms/CreateProjectForm.js";
import type { CommandReceiptView } from "../commands/submitCommand.js";
import { Empty } from "../components/Empty.js";
import { Icon } from "../components/Icon.js";
import { ProjectDirectoryList } from "../components/ProjectDirectoryList.js";
import { Sheet } from "../components/Sheet.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { useSession } from "../session/SessionContext.js";
import styles from "./shell.styles.js";

export function ProjectPanel({
  open,
  route,
  onClose,
  onChooseProject,
  onProjectCreated,
}: {
  readonly open: boolean;
  readonly route: Route | null;
  readonly onClose: () => void;
  readonly onChooseProject: (id: string) => void;
  readonly onProjectCreated: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<"directory" | "create">("directory");
  const close = (): void => {
    setMode("directory");
    onClose();
  };
  const projectCreated = (receipt: CommandReceiptView): void => {
    if (receipt.resolution !== "Committed") return;
    void queryClient.invalidateQueries({ queryKey: ["project-directory"] });
    close();
    onProjectCreated(receipt);
  };

  return (
    <Sheet
      open={open}
      title={
        mode === "directory"
          ? t("shell.projectSwitcher.projectCenter")
          : t("shell.projectSwitcher.newProject")
      }
      onClose={close}
      placement="palette"
    >
      {mode === "create" ? (
        <div className={styles.projectPanelCreate}>
          <button
            type="button"
            className={styles.projectPanelBack}
            onClick={() => setMode("directory")}
          >
            <Icon name="arrow-left" size={15} />
            {t("shell.projectSwitcher.backToList")}
          </button>
          <div className={styles.projectPanelCreateIntro}>
            <span className={styles.projectPanelCreateIcon} aria-hidden="true">
              <Icon name="folder-plus" size={17} />
            </span>
            <div className="min-w-0">
              <p className={styles.projectPanelCreateTitle}>
                {t("shell.projectSwitcher.newProject")}
              </p>
              <p className={styles.projectPanelCreateNote}>
                {t("shell.projectSwitcher.newProjectSubtitle")}
              </p>
            </div>
          </div>
          {session.actor?.trim() && session.token !== null ? (
            <CreateProjectForm
              actor={session.actor}
              token={session.token}
              onSubmitted={projectCreated}
              onProjectOpened={(projectId) => {
                onChooseProject(projectId);
                session.setProjectId(projectId);
                close();
                navigate({ name: "workbench", projectId });
              }}
              embedded
            />
          ) : (
            <Empty>{t("shell.projectSwitcher.sessionUnavailable")}</Empty>
          )}
        </div>
      ) : (
        <div className={styles.projectPanel}>
          <div className={styles.projectPanelHeader}>
            <div className={styles.projectPanelHeaderCopy}>
              <span
                className={styles.projectPanelHeaderIcon}
                aria-hidden="true"
              >
                <Icon name="folder-open" size={17} />
              </span>
              <div className="min-w-0">
                <p className={styles.projectPanelHeaderTitle}>
                  {t("shell.projectDirectory.ariaLabel")}
                </p>
                <p className={styles.projectPanelHeaderNote}>
                  {t("shell.projectSwitcher.projectCenterIntro")}
                </p>
              </div>
            </div>
            <button
              type="button"
              className={styles.projectPanelCreateButton}
              aria-label={t("shell.projectSwitcher.newProject")}
              onClick={() => setMode("create")}
            >
              <Icon name="folder-plus" size={17} />
              <span>
                <strong>{t("shell.projectSwitcher.newProject")}</strong>
                <small>{t("shell.projectSwitcher.newProjectSubtitle")}</small>
              </span>
            </button>
          </div>
          <ProjectDirectoryList
            currentProjectId={route?.projectId}
            onNavigate={(route) => {
              if (
                route &&
                (route.name === "workbench" || route.name === "workspace")
              )
                onChooseProject(route.projectId);
              close();
            }}
          />
        </div>
      )}
    </Sheet>
  );
}
