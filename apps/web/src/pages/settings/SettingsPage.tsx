/** Frozen Settings capabilities: project/session commands and local layout only. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { Route } from "../../api/router.js";
import { fetchProjectDirectory } from "../../api/transport.js";
import { FormFeedback } from "../../commands/forms/FormFeedback.js";
import { GrantPermissionForm } from "../../commands/forms/GrantPermissionForm.js";
import { useCommandSubmission } from "../../commands/useCommandSubmission.js";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Empty } from "../../components/Empty.js";
import { Field } from "../../components/Field.js";
import { RadioOption } from "../../components/ui/radio-group.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { Locale } from "../../i18n/types.js";
import { useSession } from "../../session/SessionContext.js";
import { type ThemePreference, useTheme } from "../../theme/ThemeProvider.js";
import { FinOpsBudgetCard } from "../usage/FinOpsBudgetCard.js";
import {
  DEFAULT_WORKBENCH_LAYOUT,
  useWorkbenchLayoutPreference,
} from "../workbench/layoutPreference.js";
import { AgentPreferencesSection } from "./AgentPreferencesSection.js";
import { BackupRestorePanel } from "./BackupRestorePanel.js";
import { McpAndPluginsPanel } from "./McpAndPluginsPanel.js";
import { MemoryRoutingSchedulesPanel } from "./MemoryRoutingSchedulesPanel.js";
import { ModelServicesPanel } from "./ModelServicesPanel.js";
import { NotificationSettingsPanel } from "./NotificationSettingsPanel.js";
import { RememberedRulesPanel } from "./RememberedRulesPanel.js";
import styles from "./settings.styles.js";
import { TrustedDirectoriesSection } from "./TrustedDirectoriesSection.js";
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
  const queryClient = useQueryClient();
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
          <details className="rounded-md border border-solid border-border/70 bg-rail/45 p-3">
            <summary className="cursor-pointer rounded-xs font-sans text-small font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring">
              {t("settings.permissions.summary")}
            </summary>
            <div className="mt-3 flex flex-col gap-ui-3">
              <GrantPermissionForm
                actor={actor}
                projectId={projectId}
                token={token}
                onSubmitted={() => {
                  void queryClient.invalidateQueries({ queryKey: ["view"] });
                  void queryClient.invalidateQueries({
                    queryKey: ["workspace-permission-mode"],
                  });
                }}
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
      {directory.isError ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive">
          <span>{t("settings.modelServices.panel.unavailableNotice")}</span>
          <Button variant="quiet" onClick={() => void directory.refetch()}>
            {t("settings.modelServices.panel.retryLoad")}
          </Button>
        </div>
      ) : (
        <p className={styles.note}>
          {t("settings.project.currentProjectNote", {
            name: current?.name ?? t("settings.project.fetchingName"),
          })}
        </p>
      )}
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
              variant="secondary"
              className="self-start"
              disabled={name.trim().length === 0 || renameLocked}
              onClick={submitRename}
            >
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
                    {t("settings.project.confirmArchiveButton")}
                  </Button>
                  <Button
                    variant="quiet"
                    disabled={closeLocked}
                    onClick={() => setCloseConfirming(false)}
                  >
                    {t("settings.project.cancelArchiveButton")}
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                variant="danger"
                className="self-start"
                onClick={() => setCloseConfirming(true)}
              >
                {t("settings.project.archiveButton")}
              </Button>
            )}
          </div>
        </Card>
      ) : null}
      <TrustedDirectoriesSection
        token={token}
        currentDirectoryPath={current?.directoryPath ?? null}
      />
    </section>
  );
}

function WorkbenchPreferences({ token }: { readonly token: string | null }) {
  const { locale, setLocale, t } = useI18n();
  const [layout, setLayout] = useWorkbenchLayoutPreference();
  const { preference, setPreference } = useTheme();
  const setOrder = (order: "tree-first" | "conversation-first"): void => {
    setLayout((previous) => ({ ...previous, order }));
  };
  return (
    <section
      className={styles.section}
      aria-label={t("settings.preferences.title")}
    >
      <div>
        <h2 className={styles.sectionTitle}>
          {t("settings.preferences.title")}
        </h2>
        <p className={styles.note}>{t("settings.preferences.cardTitle")}</p>
      </div>
      <Card>
        <div className={styles.preferences}>
          <fieldset className={styles.preferenceGroup}>
            <legend>{t("settings.preferences.languageLegend")}</legend>
            <RadioOption<Locale>
              name="arbor-locale"
              value="zh-CN"
              checked={locale === "zh-CN"}
              label={t("settings.preferences.languageZhCN")}
              description={t("settings.preferences.languageZhCNDesc")}
              onSelect={setLocale}
            />
            <RadioOption<Locale>
              name="arbor-locale"
              value="en"
              checked={locale === "en"}
              label={t("settings.preferences.languageEn")}
              description={t("settings.preferences.languageEnDesc")}
              onSelect={setLocale}
            />
          </fieldset>
          <AgentPreferencesSection token={token} embedded />
          <fieldset className={styles.preferenceGroup}>
            <legend>{t("settings.preferences.themeLegend")}</legend>
            <RadioOption<ThemePreference>
              name="arbor-theme"
              value="system"
              checked={preference === "system"}
              label={t("settings.preferences.themeSystem")}
              description={t("settings.preferences.themeSystemDesc")}
              onSelect={setPreference}
            />
            <RadioOption<ThemePreference>
              name="arbor-theme"
              value="light"
              checked={preference === "light"}
              label={t("settings.preferences.themeLight")}
              description={t("settings.preferences.themeLightDesc")}
              onSelect={setPreference}
            />
            <RadioOption<ThemePreference>
              name="arbor-theme"
              value="dark"
              checked={preference === "dark"}
              label={t("settings.preferences.themeDark")}
              description={t("settings.preferences.themeDarkDesc")}
              onSelect={setPreference}
            />
          </fieldset>
          <fieldset className={styles.preferenceGroup}>
            <legend>{t("settings.preferences.orderLegend")}</legend>
            <RadioOption
              name="workbench-order"
              value="tree-first"
              checked={layout.order === "tree-first"}
              label={t("settings.preferences.orderWorkspaceFirst")}
              onSelect={setOrder}
            />
            <RadioOption
              name="workbench-order"
              value="conversation-first"
              checked={layout.order === "conversation-first"}
              label={t("settings.preferences.orderConversationFirst")}
              onSelect={setOrder}
            />
          </fieldset>
          <label className={styles.rangePreference}>
            {t("settings.preferences.workspaceWidthLabel")}
            <input
              type="range"
              min="30"
              max="70"
              step="1"
              className="min-h-6 cursor-pointer accent-[var(--arbor-leaf)]"
              value={layout.treeBasis}
              aria-valuetext={`${layout.treeBasis}%`}
              onChange={(event) => {
                const treeBasis = Number(event.target.value);
                setLayout((previous) => ({ ...previous, treeBasis }));
              }}
            />
            <span className="font-mono tabular-nums">{layout.treeBasis}%</span>
          </label>
          <Button
            variant="quiet"
            onClick={() => setLayout(DEFAULT_WORKBENCH_LAYOUT)}
          >
            {t("settings.preferences.resetLayout")}
          </Button>
        </div>
      </Card>
    </section>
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
        <Button variant="danger" className="self-start" onClick={clearSession}>
          {t("settings.session.disconnectButton")}
        </Button>
      </div>
    </Card>
  );
}

const SETTINGS_SECTION_IDS = [
  "settings-preferences",
  "settings-models",
  "settings-permissions",
  "settings-project",
  "settings-extensions",
  "settings-automation",
  "settings-maintenance",
] as const;

type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

const isSettingsSectionId = (value: string): value is SettingsSectionId =>
  (SETTINGS_SECTION_IDS as ReadonlyArray<string>).includes(value);

export function SettingsPage({
  route,
}: {
  readonly route: Extract<Route, { name: "settings" }>;
}) {
  const { t } = useI18n();
  const { actor, token } = useSession();
  const session = useSession();
  const projectDirectoryQuery = useQuery({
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
  const activeProject =
    projectDirectoryQuery.data?.ok === true
      ? projectDirectoryQuery.data.dto.projects.find(
          (project) => project.projectId === route.projectId,
        )
      : undefined;
  const activeRootWorkspaceId = activeProject?.rootWorkspaceId;
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(() => {
    const hash = window.location.hash.replace(/^#/, "");
    return isSettingsSectionId(hash) ? hash : "settings-preferences";
  });

  useEffect(() => {
    const syncFromHash = (): void => {
      const hash = window.location.hash.replace(/^#/, "");
      if (isSettingsSectionId(hash)) {
        setActiveSection(hash);
      }
    };
    window.addEventListener("hashchange", syncFromHash);

    const elements = SETTINGS_SECTION_IDS.map((id) =>
      document.getElementById(id),
    ).filter((el): el is HTMLElement => el !== null);

    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver !== "undefined" && elements.length > 0) {
      const visible = new Set<SettingsSectionId>();
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const id = entry.target.id;
            if (!isSettingsSectionId(id)) continue;
            if (entry.isIntersecting) {
              visible.add(id);
            } else {
              visible.delete(id);
            }
          }
          const firstVisible = SETTINGS_SECTION_IDS.find((id) =>
            visible.has(id),
          );
          if (firstVisible !== undefined) {
            setActiveSection(firstVisible);
          }
        },
        { rootMargin: "-12% 0px -65% 0px", threshold: 0 },
      );
      for (const el of elements) {
        observer.observe(el);
      }
    }

    return () => {
      window.removeEventListener("hashchange", syncFromHash);
      observer?.disconnect();
    };
  }, []);

  const navItems: ReadonlyArray<{
    readonly id: SettingsSectionId;
    readonly label: string;
  }> = [
    { id: "settings-preferences", label: t("settings.preferences.title") },
    { id: "settings-models", label: t("settings.modelServices.panel.title") },
    { id: "settings-permissions", label: t("settings.permissions.title") },
    { id: "settings-project", label: t("settings.project.title") },
    { id: "settings-extensions", label: t("studio.settingsNavExtensions") },
    { id: "settings-automation", label: t("studio.settingsNavAutomation") },
    {
      id: "settings-maintenance",
      label: t("studio.settingsNavMaintenance"),
    },
  ];

  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <div>
          <h1 className={styles.title}>{t("settings.title")}</h1>
          <p className={styles.pageIntro}>{t("settings.intro")}</p>
        </div>
      </header>
      <div className={styles.settingsGrid}>
        <nav aria-label={t("settings.title")} className={styles.categoryNav}>
          {navItems.map((item) => {
            const active = activeSection === item.id;
            return (
              <a
                key={item.id}
                href={`#${item.id}`}
                aria-current={active ? "location" : undefined}
                onClick={() => setActiveSection(item.id)}
                className={
                  active ? styles.categoryLinkActive : styles.categoryLink
                }
              >
                {item.label}
              </a>
            );
          })}
        </nav>
        <div className={styles.primaryColumn}>
          <div
            id="settings-preferences"
            className="flex scroll-mt-16 flex-col gap-ui-4"
          >
            <WorkbenchPreferences token={token} />
            <NotificationSettingsPanel token={token} />
          </div>
          <div
            id="settings-models"
            className="flex scroll-mt-16 flex-col gap-ui-4"
          >
            <ModelServicesPanel projectId={route.projectId} token={token} />
          </div>
          <div id="settings-permissions" className="scroll-mt-16">
            <PermissionsSection
              actor={actor}
              projectId={route.projectId}
              token={token}
            />
          </div>
          <div id="settings-project" className="scroll-mt-16">
            <ProjectSection
              actor={actor}
              token={token}
              projectId={route.projectId}
            />
          </div>
          <section
            id="settings-extensions"
            aria-label={t("studio.settingsNavExtensions")}
            className="flex scroll-mt-16 flex-col gap-ui-3"
          >
            <h2 className={styles.sectionTitle}>
              {t("studio.settingsNavExtensions")}
            </h2>
            <McpAndPluginsPanel
              token={token}
              projectId={route.projectId}
              {...(activeRootWorkspaceId
                ? { workspaceId: activeRootWorkspaceId }
                : {})}
              showCollapsedHeading={false}
            />
          </section>
          <section
            id="settings-automation"
            aria-label={t("studio.settingsNavAutomation")}
            className="flex scroll-mt-16 flex-col gap-ui-3"
          >
            <h2 className={styles.sectionTitle}>
              {t("studio.settingsNavAutomation")}
            </h2>
            <MemoryRoutingSchedulesPanel
              token={token}
              projectId={route.projectId}
              {...(activeRootWorkspaceId
                ? { workspaceId: activeRootWorkspaceId }
                : {})}
              showCollapsedHeading={false}
            />
            <FinOpsBudgetCard token={token} />
          </section>
          <section
            id="settings-maintenance"
            aria-label={t("studio.settingsNavMaintenance")}
            className="flex scroll-mt-16 flex-col gap-ui-4"
          >
            <h2 className={styles.sectionTitle}>
              {t("studio.settingsNavMaintenance")}
            </h2>
            <BackupRestorePanel />
            <VersionCheckPanel />
            <SessionSection />
          </section>
        </div>
      </div>
    </div>
  );
}
