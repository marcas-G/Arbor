/** Frozen Settings capabilities: project/session commands and local layout only. */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { Route } from "../../api/router.js";
import { fetchProjectDirectory } from "../../api/transport.js";
import { FormFeedback } from "../../commands/forms/FormFeedback.js";
import { GrantPermissionForm } from "../../commands/forms/GrantPermissionForm.js";
import { useCommandSubmission } from "../../commands/useCommandSubmission.js";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Empty } from "../../components/Empty.js";
import { Field } from "../../components/Field.js";
import { Icon } from "../../components/Icon.js";
import { RadioOption } from "../../components/ui/radio-group.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { Locale } from "../../i18n/types.js";
import { useSession } from "../../session/SessionContext.js";
import { type ThemePreference, useTheme } from "../../theme/ThemeProvider.js";
import {
  DEFAULT_WORKBENCH_LAYOUT,
  useWorkbenchLayoutPreference,
} from "../workbench/layoutPreference.js";
import { BackupRestorePanel } from "./BackupRestorePanel.js";
import { ModelServicesPanel } from "./ModelServicesPanel.js";
import { RememberedRulesPanel } from "./RememberedRulesPanel.js";
import styles from "./settings.styles.js";
import { VersionCheckPanel } from "./VersionCheckPanel.js";

function PermissionsSection({
  actor,
  projectId,
  token,
}: {
  readonly actor: string | null;
  readonly projectId: string;
  readonly token: string | null;
}) {
  const { t } = useI18n();
  return (
    <section
      className={styles.section}
      aria-label={t("settings.permissions.ariaLabel")}
    >
      <h2 className={styles.sectionTitle}>{t("settings.permissions.title")}</h2>
      {actor === null || token === null ? (
        <Empty>{t("settings.permissions.disconnected")}</Empty>
      ) : (
        <div className={styles.stack}>
          <RememberedRulesPanel
            actor={actor}
            projectId={projectId}
            token={token}
          />
          <details>
            <summary>{t("settings.permissions.summary")}</summary>
            <div className={styles.stack}>
              <GrantPermissionForm
                actor={actor}
                projectId={projectId}
                token={token}
                onSubmitted={() => undefined}
              />
            </div>
          </details>
        </div>
      )}
    </section>
  );
}

function ProjectSection({
  actor,
  token,
  projectId,
}: {
  readonly actor: string | null;
  readonly token: string | null;
  readonly projectId: string;
}) {
  const { t } = useI18n();
  const session = useSession();
  const directory = useQuery({
    queryKey: ["project-directory"],
    queryFn: ({ signal }) =>
      fetchProjectDirectory({
        token,
        signal,
        onUnauthenticated: session.reportUnauthenticated,
      }).then((outcome) => {
        if (!outcome.ok) throw outcome.problem;
        return outcome;
      }),
    enabled: token !== null,
  });
  const current =
    directory.data?.ok === true
      ? directory.data.dto.projects.find(
          (project) => project.projectId === projectId,
        )
      : undefined;
  const [name, setName] = useState("");
  const [closeConfirming, setCloseConfirming] = useState(false);
  const rename = useCommandSubmission({
    actor: actor ?? "",
    token: token ?? undefined,
    onSubmitted: () => {
      setName("");
      void directory.refetch();
    },
  });
  const close = useCommandSubmission({
    actor: actor ?? "",
    token: token ?? undefined,
    onSubmitted: () => {
      setCloseConfirming(false);
      void directory.refetch();
    },
  });
  const renameLocked =
    rename.state.phase === "submitting" ||
    rename.state.phase === "retry-locked";
  const closeLocked =
    close.state.phase === "submitting" || close.state.phase === "retry-locked";
  const submitRename = (): void => {
    if (current === undefined) return;
    void rename.submit("RenameProject", projectId, {
      name: name.trim(),
      expectedRevision: current.revision,
    });
  };
  const submitClose = (): void => {
    if (current === undefined) return;
    void close.submit("CloseProject", projectId, {
      expectedRevision: current.revision,
      confirmed: true,
    });
  };
  return (
    <section
      className={styles.section}
      aria-label={t("settings.project.ariaLabel")}
    >
      <h2 className={styles.sectionTitle}>{t("settings.project.title")}</h2>
      <p className={styles.note}>
        {t("settings.project.currentProjectNote", {
          name: current?.name ?? t("settings.project.fetchingName"),
        })}
      </p>
      {actor !== null &&
      token !== null &&
      current !== undefined &&
      current.lifecycle === "Open" ? (
        <Card title={t("settings.project.manageCardTitle")}>
          <div className={styles.stack}>
            <Field
              control="input"
              label={t("settings.project.nameLabel")}
              value={name}
              disabled={renameLocked}
              placeholder={current.name}
              onChange={setName}
            />
            <Button
              variant="quiet"
              disabled={name.trim().length === 0 || renameLocked}
              onClick={submitRename}
            >
              <Icon name="edit" size={14} />
              {t("settings.project.renameButton")}
            </Button>
            {renameLocked && rename.state.phase === "submitting" ? (
              <p className={styles.note} role="status">
                {t("settings.project.renamingStatus")}
              </p>
            ) : null}
            <FormFeedback
              state={rename.state}
              onRetry={() => {
                void rename.retryPending();
              }}
              onAbandon={() => {
                rename.abandonAndUnlock(() => {
                  void directory.refetch();
                });
              }}
            />
            <p className={styles.note}>{t("settings.project.archiveNote")}</p>
            {closeConfirming ? (
              <div className={styles.confirmPanel}>
                <strong>{t("settings.project.confirmArchiveTitle")}</strong>
                <span>{t("settings.project.confirmArchiveDesc")}</span>
                {close.state.phase === "submitting" ? (
                  <p className={styles.note} role="status">
                    {t("settings.project.archivingStatus")}
                  </p>
                ) : null}
                <FormFeedback
                  state={close.state}
                  onRetry={() => {
                    void close.retryPending();
                  }}
                  onAbandon={() => {
                    close.abandonAndUnlock(() => {
                      void directory.refetch();
                    });
                  }}
                />
                <div className={styles.confirmActions}>
                  <Button
                    variant="danger"
                    disabled={closeLocked}
                    onClick={submitClose}
                  >
                    <Icon name="archive" size={14} />
                    {t("settings.project.confirmArchiveButton")}
                  </Button>
                  <Button
                    variant="quiet"
                    disabled={closeLocked}
                    onClick={() => setCloseConfirming(false)}
                  >
                    <Icon name="close" size={14} />
                    {t("settings.project.cancelArchiveButton")}
                  </Button>
                </div>
              </div>
            ) : (
              <Button variant="danger" onClick={() => setCloseConfirming(true)}>
                <Icon name="archive" size={14} />
                {t("settings.project.archiveButton")}
              </Button>
            )}
          </div>
        </Card>
      ) : null}
    </section>
  );
}

function WorkbenchPreferences() {
  const { locale, setLocale, t } = useI18n();
  const [layout, setLayout] = useWorkbenchLayoutPreference();
  const { preference, setPreference } = useTheme();
  const layoutIsDefault =
    layout.order === DEFAULT_WORKBENCH_LAYOUT.order &&
    layout.treeBasis === DEFAULT_WORKBENCH_LAYOUT.treeBasis;
  const setOrder = (order: "tree-first" | "conversation-first"): void => {
    setLayout((previous) => ({ ...previous, order }));
  };
  return (
    <Card title={t("settings.preferences.cardTitle")}>
      <div className={styles.preferences}>
        <fieldset className={styles.preferenceGroup}>
          <legend>
            <span className="inline-flex items-center gap-1.5">
              <Icon name="languages" size={15} />
              {t("settings.preferences.languageLegend")}
            </span>
          </legend>
          <RadioOption<Locale>
            name="arbor-locale"
            value="zh-CN"
            checked={locale === "zh-CN"}
            className="min-w-[12rem] flex-1"
            label={
              <span className="inline-flex items-center gap-1.5">
                <Icon name="languages" size={15} className="text-primary" />
                {t("settings.preferences.languageZhCN")}
              </span>
            }
            description={t("settings.preferences.languageZhCNDesc")}
            onSelect={setLocale}
          />
          <RadioOption<Locale>
            name="arbor-locale"
            value="en"
            checked={locale === "en"}
            className="min-w-[12rem] flex-1"
            label={
              <span className="inline-flex items-center gap-1.5">
                <Icon name="languages" size={15} className="text-primary" />
                {t("settings.preferences.languageEn")}
              </span>
            }
            description={t("settings.preferences.languageEnDesc")}
            onSelect={setLocale}
          />
        </fieldset>
        <fieldset className={styles.preferenceGroup}>
          <legend>
            <span className="inline-flex items-center gap-1.5">
              <Icon name="monitor" size={15} />
              {t("settings.preferences.themeLegend")}
            </span>
          </legend>
          <RadioOption<ThemePreference>
            name="arbor-theme"
            value="system"
            checked={preference === "system"}
            className="min-w-[12rem] flex-1"
            label={
              <span className="inline-flex items-center gap-1.5">
                <Icon name="monitor" size={15} className="text-primary" />
                {t("settings.preferences.themeSystem")}
              </span>
            }
            description={t("settings.preferences.themeSystemDesc")}
            onSelect={setPreference}
          />
          <RadioOption<ThemePreference>
            name="arbor-theme"
            value="light"
            checked={preference === "light"}
            className="min-w-[12rem] flex-1"
            label={
              <span className="inline-flex items-center gap-1.5">
                <Icon name="sun" size={15} className="text-primary" />
                {t("settings.preferences.themeLight")}
              </span>
            }
            description={t("settings.preferences.themeLightDesc")}
            onSelect={setPreference}
          />
          <RadioOption<ThemePreference>
            name="arbor-theme"
            value="dark"
            checked={preference === "dark"}
            className="min-w-[12rem] flex-1"
            label={
              <span className="inline-flex items-center gap-1.5">
                <Icon name="moon" size={15} className="text-primary" />
                {t("settings.preferences.themeDark")}
              </span>
            }
            description={t("settings.preferences.themeDarkDesc")}
            onSelect={setPreference}
          />
        </fieldset>
        <fieldset className={styles.preferenceGroup}>
          <legend>
            <span className="inline-flex items-center gap-1.5">
              <Icon name="panels" size={15} />
              {t("settings.preferences.orderLegend")}
            </span>
          </legend>
          <RadioOption
            name="workbench-order"
            value="tree-first"
            checked={layout.order === "tree-first"}
            className="min-w-[12rem] flex-1"
            label={
              <span className="inline-flex items-center gap-1.5">
                <Icon name="folder-tree" size={15} className="text-branch" />
                {t("settings.preferences.orderWorkspaceFirst")}
              </span>
            }
            onSelect={setOrder}
          />
          <RadioOption
            name="workbench-order"
            value="conversation-first"
            checked={layout.order === "conversation-first"}
            className="min-w-[12rem] flex-1"
            label={
              <span className="inline-flex items-center gap-1.5">
                <Icon
                  name="conversation"
                  size={15}
                  className="text-accent-foreground"
                />
                {t("settings.preferences.orderConversationFirst")}
              </span>
            }
            onSelect={setOrder}
          />
        </fieldset>
        <label className={styles.rangePreference}>
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Icon name="panels" size={15} className="text-muted-foreground" />
            <span className="truncate">
              {t("settings.preferences.workspaceWidthLabel")}
            </span>
          </span>
          <input
            type="range"
            min="30"
            max="70"
            step="1"
            className="min-h-6 cursor-pointer accent-[var(--arbor-leaf)]"
            value={layout.treeBasis}
            aria-label={t("settings.preferences.workspaceWidthLabel")}
            aria-valuetext={`${t("views.workbench.treeTitle")} ${layout.treeBasis}%, ${t("views.workbench.chatTitle")} ${100 - layout.treeBasis}%`}
            onChange={(event) => {
              const treeBasis = Number(event.target.value);
              setLayout((previous) => ({ ...previous, treeBasis }));
            }}
          />
          <span
            className="font-mono tabular-nums"
            title={`${t("views.workbench.treeTitle")} ${layout.treeBasis}% · ${t("views.workbench.chatTitle")} ${100 - layout.treeBasis}%`}
          >
            {layout.treeBasis}% / {100 - layout.treeBasis}%
          </span>
        </label>
        <Button
          variant="quiet"
          disabled={layoutIsDefault}
          aria-label={t("settings.preferences.resetLayout")}
          title={t("settings.preferences.resetLayout")}
          className="size-8 min-h-8 p-0"
          onClick={() => setLayout(DEFAULT_WORKBENCH_LAYOUT)}
        >
          <Icon name="reset" size={15} />
        </Button>
      </div>
    </Card>
  );
}

function SessionSection() {
  const { t } = useI18n();
  const { token, clearSession } = useSession();
  if (token === null) {
    return (
      <Card title={t("settings.session.disconnectedTitle")}>
        <Empty>{t("settings.session.disconnectedBody")}</Empty>
      </Card>
    );
  }
  return (
    <Card title={t("settings.session.connectedTitle")}>
      <div className={styles.stack}>
        <p className={styles.note}>{t("settings.session.connectedBody")}</p>
        <p className={styles.note}>{t("settings.session.refreshHint")}</p>
        <Button variant="danger" onClick={clearSession}>
          <Icon name="disconnect" size={14} />
          {t("settings.session.disconnectButton")}
        </Button>
      </div>
    </Card>
  );
}

export function SettingsPage({
  route,
}: {
  readonly route: Extract<Route, { name: "settings" }>;
}) {
  const { t } = useI18n();
  const { actor, token } = useSession();
  const sections = useMemo(
    () => [
      {
        id: "models",
        label: t("settings.modelServices.panel.title"),
        icon: "spark" as const,
        panel: <ModelServicesPanel projectId={route.projectId} token={token} />,
      },
      {
        id: "permissions",
        label: t("settings.permissions.title"),
        icon: "shield-check" as const,
        panel: (
          <PermissionsSection
            actor={actor}
            projectId={route.projectId}
            token={token}
          />
        ),
      },
      {
        id: "project",
        label: t("settings.project.title"),
        icon: "folder" as const,
        panel: (
          <ProjectSection
            actor={actor}
            projectId={route.projectId}
            token={token}
          />
        ),
      },
      {
        id: "backup",
        label: t("devtoolsOps.backup.sectionTitle"),
        icon: "database-backup" as const,
        panel: <BackupRestorePanel />,
      },
      {
        id: "preferences",
        label: t("settings.preferences.cardTitle"),
        icon: "panels" as const,
        panel: <WorkbenchPreferences />,
      },
      {
        id: "version",
        label: t("devtoolsOps.versionCheck.cardTitle"),
        icon: "refresh" as const,
        panel: <VersionCheckPanel />,
      },
      {
        id: "session",
        label: t(
          token === null
            ? "settings.session.disconnectedTitle"
            : "settings.session.connectedTitle",
        ),
        icon: "plug" as const,
        panel: <SessionSection />,
      },
    ],
    [actor, route.projectId, t, token],
  );
  const [activeSection, setActiveSection] = useState(sections[0]?.id ?? "");
  useEffect(() => {
    const sectionElements = sections
      .map(({ id }) => document.getElementById(`settings-${id}`))
      .filter((element): element is HTMLElement => element !== null);
    if (
      sectionElements.length === 0 ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort(
            (left, right) =>
              left.boundingClientRect.top - right.boundingClientRect.top,
          )[0];
        if (visible?.target.id.startsWith("settings-") !== true) return;
        setActiveSection(visible.target.id.slice("settings-".length));
      },
      { rootMargin: "-12% 0px -68% 0px", threshold: [0, 0.1] },
    );
    for (const element of sectionElements) observer.observe(element);
    return () => observer.disconnect();
  }, [sections]);
  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <div>
          <p className={styles.eyebrow}>{t("settings.eyebrow")}</p>
          <h1 className={styles.title}>{t("settings.title")}</h1>
          <p className={styles.pageIntro}>{t("settings.intro")}</p>
        </div>
      </header>
      <div className={styles.settingsGrid}>
        <nav aria-label={t("settings.title")} className={styles.index}>
          {sections.map(({ id, label, icon }) => (
            <a
              key={id}
              href={`#settings-${id}`}
              className={`${styles.indexLink} ${
                activeSection === id ? styles.indexLinkActive : ""
              }`}
              aria-current={activeSection === id ? "location" : undefined}
              onClick={() => setActiveSection(id)}
            >
              <Icon name={icon} size={15} />
              {label}
            </a>
          ))}
        </nav>
        <div className={styles.primaryColumn}>
          {sections.map(({ id, panel }) => (
            <div
              id={`settings-${id}`}
              key={id}
              className="min-w-0 scroll-mt-16"
            >
              {panel}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
