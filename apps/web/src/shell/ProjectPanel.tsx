import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { navigate, type Route } from "../api/router.js";
import { CreateProjectForm } from "../commands/forms/CreateProjectForm.js";
import type { CommandReceiptView } from "../commands/submitCommand.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { Icon } from "../components/Icon.js";
import { ProjectDirectoryList } from "../components/ProjectDirectoryList.js";
import { Sheet } from "../components/Sheet.js";
import { useI18n } from "../i18n/I18nProvider.js";
import {
  navigateToProjectHome,
  writeLastProjectId,
} from "../pages/bootstrap/lastProjectPreference.js";
import { useSession } from "../session/SessionContext.js";
import styles from "./shell.styles.js";

export function ProjectPanel({
  open,
  route,
  onClose,
  onProjectCreated,
}: {
  readonly open: boolean;
  readonly route: Route | null;
  readonly onClose: () => void;
  readonly onProjectCreated: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  const [createExpanded, setCreateExpanded] = useState(false);

  useEffect(() => {
    if (!open) {
      setCreateExpanded(false);
    }
  }, [open]);

  const close = (): void => {
    setCreateExpanded(false);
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
      title={t("shell.projectSwitcher.projectCenter")}
      onClose={close}
      mobileFullscreen
    >
      <div className={styles.projectPanel}>
        {createExpanded ? (
          <section
            aria-label={t("shell.projectSwitcher.newProject")}
            className="flex flex-col gap-ui-3 border-b border-solid border-border/60 pb-ui-4"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-sans text-small font-semibold text-foreground">
                <Icon
                  name="folder-open"
                  size={14}
                  className="text-accent-foreground"
                />
                {t("shell.projectSwitcher.newProject")}
              </span>
              <Button
                type="button"
                variant="quiet"
                className="min-h-6 h-6 px-2 py-0 text-caption"
                onClick={() => setCreateExpanded(false)}
              >
                {t("shell.projectSwitcher.collapseNewProject")}
              </Button>
            </div>
            {session.actor !== null && session.token !== null ? (
              <CreateProjectForm
                actor={session.actor}
                token={session.token}
                onSubmitted={projectCreated}
                onProjectOpened={(projectId) => {
                  writeLastProjectId(projectId);
                  session.setProjectId(projectId);
                  close();
                  navigate({ name: "workbench", projectId });
                }}
                embedded
              />
            ) : (
              <Empty>{t("shell.projectSwitcher.sessionUnavailable")}</Empty>
            )}
          </section>
        ) : (
          <button
            type="button"
            className={styles.projectPanelCreateButton}
            aria-label={t("shell.projectSwitcher.newProject")}
            aria-expanded={false}
            onClick={() => setCreateExpanded(true)}
          >
            <span>
              <Icon
                name="folder-open"
                size={15}
                className="text-accent-foreground"
              />
              <strong>{t("shell.projectSwitcher.newProject")}</strong>
              <small>{t("shell.projectSwitcher.newProjectSubtitle")}</small>
            </span>
            <Icon name="chevron" size={14} className="text-muted-foreground" />
          </button>
        )}
        <ProjectDirectoryList
          currentProjectId={route?.projectId}
          onNavigate={close}
        />
        {route !== null ? (
          <div className="border-0 border-t border-solid border-border/60 pt-2.5">
            <Button
              type="button"
              variant="quiet"
              className="w-full justify-start text-caption text-muted-foreground hover:text-foreground"
              onClick={() => {
                session.setProjectId(null);
                close();
                navigateToProjectHome();
              }}
            >
              <Icon name="home" size={13} />
              <span>{t("studio.backToProjectList")}</span>
            </Button>
          </div>
        ) : null}
      </div>
    </Sheet>
  );
}
