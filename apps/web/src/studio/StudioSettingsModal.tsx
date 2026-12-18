import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { subscribeConfigurationRequired } from "../api/modelConfigurationEvents.js";
import { fetchProjectDirectory } from "../api/transport.js";
import {
  fetchTrustedDirectories,
  revokeProjectDirectoryTrust,
  trustProjectDirectory,
} from "../api/trustedDirectories.js";
import { FormFeedback } from "../commands/forms/FormFeedback.js";
import { useCommandSubmission } from "../commands/useCommandSubmission.js";
import { Button } from "../components/Button.js";
import { Icon, type IconName } from "../components/Icon.js";
import { MonoText } from "../components/MonoText.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "../components/ui/dialog.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { Locale } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import { AgentPreferencesSection } from "../pages/settings/AgentPreferencesSection.js";
import { BackupRestorePanel } from "../pages/settings/BackupRestorePanel.js";
import { McpAndPluginsPanel } from "../pages/settings/McpAndPluginsPanel.js";
import { MemoryRoutingSchedulesPanel } from "../pages/settings/MemoryRoutingSchedulesPanel.js";
import { ModelServicesPanel } from "../pages/settings/ModelServicesPanel.js";
import { NotificationSettingsPanel } from "../pages/settings/NotificationSettingsPanel.js";
import { RememberedRulesPanel } from "../pages/settings/RememberedRulesPanel.js";
import { TrustedDirectoriesSection } from "../pages/settings/TrustedDirectoriesSection.js";
import { VersionCheckPanel } from "../pages/settings/VersionCheckPanel.js";
import { FinOpsBudgetCard } from "../pages/usage/FinOpsBudgetCard.js";
import {
  DEFAULT_WORKBENCH_LAYOUT,
  useWorkbenchLayoutPreference,
} from "../pages/workbench/layoutPreference.js";
import { useSession } from "../session/SessionContext.js";
import { type ThemePreference, useTheme } from "../theme/ThemeProvider.js";

type SettingsSection =
  | "models"
  | "preferences"
  | "permissions"
  | "extensions"
  | "automation"
  | "maintenance";

interface PillOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly icon?: IconName | undefined;
}

function PreferencePillGroup<T extends string>({
  name,
  ariaLabel,
  value,
  options,
  onSelect,
}: {
  readonly name: string;
  readonly ariaLabel: string;
  readonly value: T;
  readonly options: ReadonlyArray<PillOption<T>>;
  readonly onSelect: (next: T) => void;
}) {
  return (
    <fieldset
      aria-label={ariaLabel}
      className="m-0 inline-flex shrink-0 items-center gap-0.5 rounded-md border border-solid border-border/55 bg-surface-subtle/80 p-0.5"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <label
            key={option.value}
            className={cn(
              "arbor-ui-ease relative inline-flex min-h-7 cursor-pointer items-center justify-center gap-1.5 rounded-[calc(var(--arbor-radius-small)-1px)] px-3 py-1 font-sans text-caption whitespace-nowrap select-none has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-ring",
              active
                ? "bg-popover font-medium text-foreground shadow-card"
                : "bg-transparent font-normal text-muted-foreground hover:text-foreground",
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={active}
              onChange={() => {
                if (!active) onSelect(option.value);
              }}
              className="absolute inset-0 m-0 cursor-pointer opacity-0"
            />
            {option.icon !== undefined ? (
              <Icon name={option.icon} size={13} className="shrink-0" />
            ) : null}
            <span>{option.label}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

function CurrentProjectBlock({
  projectId,
  actor,
  token,
}: {
  readonly projectId: string;
  readonly actor: string | null;
  readonly token: string;
}) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  const [closeConfirming, setCloseConfirming] = useState(false);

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
    retry: false,
  });

  const current =
    directory.data?.ok === true
      ? directory.data.dto.projects.find((item) => item.projectId === projectId)
      : undefined;

  const currentDirectoryPath = current?.directoryPath ?? undefined;
  const [trustError, setTrustError] = useState<string | null>(null);
  const trustedQuery = useQuery({
    queryKey: ["trusted-directories", currentDirectoryPath ?? null],
    enabled: Boolean(currentDirectoryPath),
    queryFn: ({ signal }) =>
      fetchTrustedDirectories({
        ...(currentDirectoryPath !== undefined
          ? { path: currentDirectoryPath }
          : {}),
        token,
        signal,
        onUnauthenticated: session.reportUnauthenticated,
      }),
    retry: false,
  });

  const trustMutation = useMutation({
    mutationFn: async (nextTrust: boolean) => {
      if (!currentDirectoryPath) {
        throw new Error("missing directory path");
      }
      return nextTrust
        ? trustProjectDirectory({
            path: currentDirectoryPath,
            token,
            onUnauthenticated: session.reportUnauthenticated,
          })
        : revokeProjectDirectoryTrust({
            path: currentDirectoryPath,
            token,
            onUnauthenticated: session.reportUnauthenticated,
          });
    },
    onSuccess: async () => {
      setTrustError(null);
      await queryClient.invalidateQueries({
        queryKey: ["trusted-directories"],
      });
    },
    onError: (error) => {
      setTrustError(error instanceof Error ? error.message : String(error));
    },
  });
  const isDirectoryTrusted = trustedQuery.data?.trusted === true;

  const close = useCommandSubmission({
    actor: actor ?? "",
    token,
    onSubmitted: () => {
      setCloseConfirming(false);
      void directory.refetch();
      void queryClient.invalidateQueries({ queryKey: ["project-directory"] });
    },
  });
  const closeLocked =
    close.state.phase === "submitting" || close.state.phase === "retry-locked";

  if (current === undefined) {
    return null;
  }

  return (
    <div className="flex flex-col gap-2">
      <h3 className="m-0 px-0.5 font-sans text-caption font-semibold text-muted-foreground">
        {t("settings.project.manageCardTitle")}
      </h3>
      <div className="divide-y divide-border/55 rounded-lg border border-solid border-border/65 bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <span className="text-small text-muted-foreground">
            {t("settings.project.nameLabel")}
          </span>
          <span className="text-small font-medium text-foreground">
            {current.name}
          </span>
        </div>

        {current.directoryPath ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <span className="text-small text-muted-foreground">
                {t("studio.settingsProjectDirectory")}
              </span>
              <MonoText>{current.directoryPath}</MonoText>
            </div>
            {trustedQuery.data !== null && trustedQuery.data !== undefined ? (
              <div className="flex flex-col gap-2 px-4 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-small font-medium text-foreground">
                        {t("studio.settingsProjectDirectoryTrustLabel")}
                      </span>
                      <span
                        data-testid="project-directory-trust-status"
                        className={
                          isDirectoryTrusted
                            ? "rounded bg-accent px-1.5 py-0.5 text-caption font-medium text-accent-foreground"
                            : "rounded bg-muted px-1.5 py-0.5 text-caption font-medium text-muted-foreground"
                        }
                      >
                        {isDirectoryTrusted
                          ? t("studio.settingsProjectDirectoryTrusted")
                          : t("studio.settingsProjectDirectoryUntrusted")}
                      </span>
                    </div>
                    <span className="text-caption text-muted-foreground">
                      {t("studio.settingsProjectDirectoryTrustHint")}
                    </span>
                  </div>
                  <Button
                    variant={isDirectoryTrusted ? "secondary" : "primary"}
                    disabled={trustMutation.isPending}
                    onClick={() => trustMutation.mutate(!isDirectoryTrusted)}
                  >
                    {isDirectoryTrusted
                      ? t("studio.settingsProjectDirectoryRevokeAction")
                      : t("studio.settingsProjectDirectoryTrustAction")}
                  </Button>
                </div>
                {trustError !== null ? (
                  <p className="m-0 text-caption text-danger" role="alert">
                    {trustError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}

        {actor !== null && current.lifecycle === "Open" ? (
          <div className="flex flex-col gap-2.5 px-4 py-3.5">
            {closeConfirming ? (
              <>
                <div className="flex flex-col gap-0.5">
                  <strong className="text-small font-medium text-foreground">
                    {t("settings.project.confirmArchiveTitle")}
                  </strong>
                  <span className="text-caption text-muted-foreground">
                    {t("settings.project.confirmArchiveDesc")}
                  </span>
                </div>
                {close.state.phase === "submitting" ? (
                  <p
                    className="m-0 text-caption text-muted-foreground"
                    role="status"
                  >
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
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="danger"
                    disabled={closeLocked}
                    onClick={() => {
                      void close.submit("CloseProject", projectId, {
                        expectedRevision: current.revision,
                        confirmed: true,
                      });
                    }}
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
              </>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-small font-medium text-foreground">
                    {t("settings.project.archiveButton")}
                  </span>
                  <span className="text-caption text-muted-foreground">
                    {t("settings.project.archiveNote")}
                  </span>
                </div>
                <Button
                  variant="danger"
                  onClick={() => setCloseConfirming(true)}
                >
                  {t("settings.project.archiveButton")}
                </Button>
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function StudioSettingsModal({
  open,
  onOpenChange,
  projectId,
  workspaceId,
  initialSection = "models",
}: {
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly projectId: string | null;
  readonly workspaceId?: string | null | undefined;
  readonly initialSection?: SettingsSection | undefined;
}) {
  const { locale, setLocale, t } = useI18n();
  const { preference, setPreference } = useTheme();
  const [layout, setLayout] = useWorkbenchLayoutPreference();
  const { actor, token } = useSession();
  const [section, setSection] = useState<SettingsSection>(initialSection);

  useEffect(() => {
    if (open) {
      setSection(initialSection);
    }
  }, [initialSection, open]);

  useEffect(() => {
    if (!open) return;
    return subscribeConfigurationRequired(() => {
      onOpenChange(false);
    });
  }, [open, onOpenChange]);

  const canManagePermissions =
    projectId !== null && actor !== null && token !== null;

  const navItems: ReadonlyArray<{
    readonly id: SettingsSection;
    readonly label: string;
    readonly icon: IconName;
  }> = [
    { id: "models", label: t("studio.settingsNavModels"), icon: "spark" },
    {
      id: "preferences",
      label: t("studio.settingsNavPreferences"),
      icon: "sliders",
    },
    ...(canManagePermissions
      ? [
          {
            id: "permissions" as const,
            label: t("studio.settingsNavPermissions"),
            icon: "shield" as const,
          },
        ]
      : []),
    {
      id: "extensions",
      label: t("studio.settingsNavExtensions"),
      icon: "plug",
    },
    {
      id: "automation",
      label: t("studio.settingsNavAutomation"),
      icon: "layers",
    },
    {
      id: "maintenance",
      label: t("studio.settingsNavMaintenance"),
      icon: "folder",
    },
  ];

  const effectiveSection: SettingsSection = navItems.some(
    (item) => item.id === section,
  )
    ? section
    : "models";

  const themeDescription =
    preference === "system"
      ? t("settings.preferences.themeSystemDesc")
      : preference === "light"
        ? t("settings.preferences.themeLightDesc")
        : t("settings.preferences.themeDarkDesc");

  const languageDescription =
    locale === "zh-CN"
      ? t("settings.preferences.languageZhCNDesc")
      : t("settings.preferences.languageEnDesc");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="arbor-scrim fixed inset-0 z-[1050] backdrop-blur-[3px]" />
        <DialogContent
          aria-describedby={undefined}
          className="fixed top-1/2 left-1/2 z-[1051] flex h-[min(42rem,86vh)] w-[min(56rem,calc(100%-2rem))] -translate-1/2 overflow-hidden rounded-lg border border-solid border-border/75 bg-card p-0 text-foreground shadow-float max-[48rem]:flex-col focus:outline-none"
        >
          <aside className="flex w-52 shrink-0 flex-col gap-1 border-0 border-r border-solid border-rail-line/70 bg-rail/85 p-3.5 max-[48rem]:w-full max-[48rem]:flex-row max-[48rem]:overflow-x-auto max-[48rem]:border-r-0 max-[48rem]:border-b max-[48rem]:p-2.5">
            <DialogTitle className="m-0 px-2.5 pt-1 pb-2 font-sans text-caption font-semibold tracking-wide text-rail-muted max-[48rem]:sr-only">
              {t("studio.settingsModalTitle")}
            </DialogTitle>
            {navItems.map((item) => {
              const active = effectiveSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => setSection(item.id)}
                  className={cn(
                    "arbor-ui-ease inline-flex cursor-pointer items-center gap-2.5 rounded-md border-0 px-2.5 py-2 text-left font-sans text-small whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                    active
                      ? "bg-rail-raised font-medium text-foreground"
                      : "bg-transparent text-rail-muted hover:bg-rail-raised/65 hover:text-rail-ink",
                  )}
                >
                  <Icon
                    name={item.icon}
                    size={15}
                    className={cn(
                      "shrink-0",
                      active ? "text-primary" : "text-rail-muted",
                    )}
                  />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </aside>

          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <DialogClose asChild>
              <button
                type="button"
                aria-label={t("shell.sheet.close")}
                className="arbor-ui-ease absolute top-4 right-4 z-10 grid size-7.5 cursor-pointer place-items-center rounded-md border border-solid border-border/55 bg-card/85 text-subtle hover:border-border-strong hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
              >
                <Icon name="close" size={13} />
              </button>
            </DialogClose>

            <div className="arbor-thin-scroll flex-1 overflow-y-auto px-7 py-5 max-[48rem]:px-5 max-[48rem]:py-5">
              {effectiveSection === "models" ? (
                <ModelServicesPanel
                  projectId={projectId ?? "__host__"}
                  token={token}
                  inModal
                />
              ) : effectiveSection === "permissions" &&
                projectId !== null &&
                actor !== null &&
                token !== null ? (
                <div className="pr-2">
                  <RememberedRulesPanel
                    actor={actor}
                    projectId={projectId}
                    token={token}
                  />
                </div>
              ) : effectiveSection === "extensions" ? (
                <div className="flex flex-col gap-ui-4">
                  <div className="border-0 border-b border-solid border-border/60 pr-12 pb-3.5">
                    <h2 className="m-0 font-sans text-title font-semibold text-foreground">
                      {t("studio.settingsNavExtensions")}
                    </h2>
                    <p className="m-[var(--arbor-space-1)_0_0] text-small text-muted-foreground">
                      {t("studio.settingsExtensionsDesc")}
                    </p>
                  </div>
                  <McpAndPluginsPanel
                    token={token}
                    {...(workspaceId ? { workspaceId } : {})}
                    {...(projectId ? { projectId } : {})}
                    defaultExpanded
                  />
                </div>
              ) : effectiveSection === "automation" ? (
                <div className="flex flex-col gap-ui-4">
                  <div className="border-0 border-b border-solid border-border/60 pr-12 pb-3.5">
                    <h2 className="m-0 font-sans text-title font-semibold text-foreground">
                      {t("studio.settingsNavAutomation")}
                    </h2>
                    <p className="m-[var(--arbor-space-1)_0_0] text-small text-muted-foreground">
                      {t("studio.settingsAutomationDesc")}
                    </p>
                  </div>
                  <MemoryRoutingSchedulesPanel
                    token={token}
                    {...(workspaceId ? { workspaceId } : {})}
                    {...(projectId ? { projectId } : {})}
                    defaultExpanded
                  />
                  <FinOpsBudgetCard token={token} defaultExpanded />
                </div>
              ) : effectiveSection === "maintenance" ? (
                <div className="flex flex-col gap-ui-4">
                  <div className="border-0 border-b border-solid border-border/60 pr-12 pb-3.5">
                    <h2 className="m-0 font-sans text-title font-semibold text-foreground">
                      {t("studio.settingsNavMaintenance")}
                    </h2>
                    <p className="m-[var(--arbor-space-1)_0_0] text-small text-muted-foreground">
                      {t("devtoolsOps.versionCheck.zeroPollingNote")}
                    </p>
                  </div>
                  <VersionCheckPanel />
                  <BackupRestorePanel />
                </div>
              ) : (
                <section
                  aria-label={t("studio.settingsNavPreferences")}
                  className="flex flex-col gap-ui-4"
                >
                  <div className="border-0 border-b border-solid border-border/60 pr-12 pb-3.5">
                    <h2 className="m-0 font-sans text-title font-semibold text-foreground">
                      {t("studio.settingsNavPreferences")}
                    </h2>
                    <p className="m-[var(--arbor-space-1)_0_0] text-small text-muted-foreground">
                      {t("settings.preferences.cardTitle")}
                    </p>
                  </div>

                  <div className="divide-y divide-border/55 rounded-lg border border-solid border-border/65 bg-card">
                    <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="font-sans text-small font-medium text-foreground">
                          {t("settings.preferences.themeLegend")}
                        </span>
                        <span className="text-caption text-muted-foreground">
                          {themeDescription}
                        </span>
                      </div>
                      <PreferencePillGroup<ThemePreference>
                        name="studio-modal-theme"
                        ariaLabel={t("settings.preferences.themeLegend")}
                        value={preference}
                        onSelect={setPreference}
                        options={[
                          {
                            value: "system",
                            label: t("settings.preferences.themeSystem"),
                            icon: "monitor",
                          },
                          {
                            value: "light",
                            label: t("settings.preferences.themeLight"),
                            icon: "sun",
                          },
                          {
                            value: "dark",
                            label: t("settings.preferences.themeDark"),
                            icon: "moon",
                          },
                        ]}
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="font-sans text-small font-medium text-foreground">
                          {t("settings.preferences.languageLegend")}
                        </span>
                        <span className="text-caption text-muted-foreground">
                          {languageDescription}
                        </span>
                      </div>
                      <PreferencePillGroup<Locale>
                        name="studio-modal-locale"
                        ariaLabel={t("settings.preferences.languageLegend")}
                        value={locale}
                        onSelect={setLocale}
                        options={[
                          {
                            value: "zh-CN",
                            label: t("settings.preferences.languageZhCN"),
                          },
                          {
                            value: "en",
                            label: t("settings.preferences.languageEn"),
                          },
                        ]}
                      />
                    </div>

                    <AgentPreferencesSection token={token} embedded />

                    <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="font-sans text-small font-medium text-foreground">
                          {t("settings.preferences.orderLegend")}
                        </span>
                      </div>
                      <PreferencePillGroup<"tree-first" | "conversation-first">
                        name="studio-modal-workbench-order"
                        ariaLabel={t("settings.preferences.orderLegend")}
                        value={layout.order}
                        onSelect={(order) =>
                          setLayout((previous) => ({ ...previous, order }))
                        }
                        options={[
                          {
                            value: "tree-first",
                            label: t(
                              "settings.preferences.orderWorkspaceFirst",
                            ),
                          },
                          {
                            value: "conversation-first",
                            label: t(
                              "settings.preferences.orderConversationFirst",
                            ),
                          },
                        ]}
                      />
                    </div>

                    <div className="flex flex-col gap-2.5 px-4 py-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label
                          htmlFor="studio-modal-workspace-width"
                          className="font-sans text-small font-medium text-foreground"
                        >
                          {t("settings.preferences.workspaceWidthLabel")}
                        </label>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-caption tabular-nums text-muted-foreground">
                            {layout.treeBasis}%
                          </span>
                          <Button
                            variant="quiet"
                            onClick={() => setLayout(DEFAULT_WORKBENCH_LAYOUT)}
                          >
                            {t("settings.preferences.resetLayout")}
                          </Button>
                        </div>
                      </div>
                      <input
                        id="studio-modal-workspace-width"
                        type="range"
                        min="30"
                        max="70"
                        step="1"
                        className="min-h-6 w-full cursor-pointer accent-[var(--arbor-leaf)]"
                        value={layout.treeBasis}
                        aria-valuetext={`${layout.treeBasis}%`}
                        onChange={(event) => {
                          const treeBasis = Number(event.target.value);
                          setLayout((previous) => ({ ...previous, treeBasis }));
                        }}
                      />
                    </div>
                  </div>

                  <NotificationSettingsPanel token={token} />

                  {projectId !== null && token !== null ? (
                    <CurrentProjectBlock
                      projectId={projectId}
                      actor={actor}
                      token={token}
                    />
                  ) : null}

                  <TrustedDirectoriesSection token={token} />
                </section>
              )}
            </div>
          </div>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
