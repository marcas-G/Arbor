import type {
  ConfigMigrationResultDto,
  CronScheduleRuleDto,
  ModelRoutingConfigDto,
  ModelRoutingRole,
  OllamaModelInfoDto,
  ProjectMemoryEntryDto,
} from "@arbor/api-contracts";
import { useEffect, useId, useState } from "react";
import {
  discoverLocalOllamaModels,
  fetchCronSchedules,
  fetchModelRouting,
  fetchProjectMemories,
  runExternalConfigMigration,
  saveCronSchedule,
  saveModelRouting,
  saveProjectMemory,
} from "../../api/batch4Platform.js";
import { fetchHostModelsConfig } from "../../api/hostConfig.js";
import { Button } from "../../components/Button.js";
import { Icon } from "../../components/Icon.js";
import { Input } from "../../components/ui/input.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { DreamingPolicySection } from "./DreamingPolicySection.js";

const PRIMARY_ROUTING_ROLES: ReadonlyArray<ModelRoutingRole> = [
  "Planner",
  "Executor",
  "IndependentVerifier",
  "Dreaming",
];

const GRANULAR_ROUTING_ROLES: ReadonlyArray<ModelRoutingRole> = [
  "Planning",
  "Execution",
  "Subagent",
  "Compaction",
];

export function MemoryRoutingSchedulesPanel({
  token,
  workspaceId,
  defaultExpanded = false,
  showCollapsedHeading = true,
}: {
  readonly token?: string | null;
  readonly workspaceId?: string | null | undefined;
  readonly defaultExpanded?: boolean | undefined;
  readonly showCollapsedHeading?: boolean | undefined;
}) {
  const { t } = useI18n();
  const idPrefix = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [memories, setMemories] = useState<
    ReadonlyArray<ProjectMemoryEntryDto>
  >([]);
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [migration, setMigration] = useState<ConfigMigrationResultDto | null>(
    null,
  );
  const [routing, setRouting] = useState<ModelRoutingConfigDto>({
    roleBindings: {},
    ollamaBaseUrl: "http://127.0.0.1:11434",
  });
  const [routingSavedHint, setRoutingSavedHint] = useState(false);
  const [ollamaModels, setOllamaModels] = useState<
    ReadonlyArray<OllamaModelInfoDto>
  >([]);
  const [configuredModels, setConfiguredModels] = useState<
    ReadonlyArray<string>
  >([]);
  const [ollamaStatus, setOllamaStatus] = useState<string | null>(null);
  const [schedules, setSchedules] = useState<
    ReadonlyArray<CronScheduleRuleDto>
  >([]);
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");
  const [cronPrompt, setCronPrompt] = useState("");

  useEffect(() => {
    if (!expanded) return;
    let active = true;
    void Promise.all([
      fetchProjectMemories(token),
      fetchModelRouting(token),
      fetchCronSchedules(token),
      fetchHostModelsConfig({ token: token ?? null }).catch(() => undefined),
    ]).then(([mems, rt, scheds, hostModels]) => {
      if (!active) return;
      setMemories(mems);
      if (rt !== null) setRouting(rt);
      setSchedules(scheds);
      if (hostModels?.ok === true) {
        const names =
          hostModels.mode === "multi-model"
            ? hostModels.deployments.map((dep) => dep.model)
            : hostModels.activeModel !== null
              ? [hostModels.activeModel]
              : [];
        setConfiguredModels([...new Set(names.filter((m) => m.length > 0))]);
      }
    });
    return () => {
      active = false;
    };
  }, [expanded, token]);

  const handleSaveMemory = async (): Promise<void> => {
    if (memContent.trim().length === 0) return;
    const next = await saveProjectMemory(
      {
        category: "convention",
        title: memTitle.trim() || t("settings.automation.memoryDefaultTitle"),
        content: memContent.trim(),
      },
      token,
    );
    if (next !== null) {
      setMemories(next);
      setMemTitle("");
      setMemContent("");
    }
  };

  const handleDiscoverOllama = async (): Promise<void> => {
    const res = await discoverLocalOllamaModels(token);
    setOllamaModels(res.models);
    setOllamaStatus(
      res.reachable
        ? t("settings.automation.ollamaConnected", {
            count: res.models.length,
          })
        : t("settings.automation.ollamaNotFound"),
    );
  };

  const persistRouting = async (next: ModelRoutingConfigDto): Promise<void> => {
    const saved = await saveModelRouting(next, token);
    if (saved !== null) {
      setRouting(saved);
      setRoutingSavedHint(true);
    }
  };

  const handleSaveSchedule = async (): Promise<void> => {
    if (cronPrompt.trim().length === 0) return;
    const next = await saveCronSchedule(
      {
        name: cronPrompt.trim().slice(0, 32),
        workspaceId: workspaceId?.trim() || "root",
        cronExpression: cronExpr,
        prompt: cronPrompt.trim(),
      },
      token,
    );
    if (next !== null) {
      setSchedules(next);
      setCronPrompt("");
    }
  };

  return (
    <div className="flex flex-col gap-ui-3">
      {!expanded ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-solid border-border/65 bg-card px-4 py-3.5">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {showCollapsedHeading ? (
              <span className="font-sans text-small font-medium text-foreground">
                {t("studio.settingsNavAutomation")}
              </span>
            ) : null}
            <span
              className={
                showCollapsedHeading
                  ? "text-caption text-muted-foreground"
                  : "text-small text-muted-foreground"
              }
            >
              {t("studio.settingsAutomationDesc")}
            </span>
          </div>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setExpanded(true)}
          >
            {t("settings.automation.manageAction")}
          </Button>
        </div>
      ) : (
        <div
          className={
            defaultExpanded
              ? "flex flex-col divide-y divide-border/60 text-small"
              : "flex flex-col divide-y divide-border/60 rounded-lg border border-solid border-border/65 bg-card p-4 text-small"
          }
        >
          {!defaultExpanded ? (
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3.5">
              <span className="text-caption text-muted-foreground">
                {t("studio.settingsAutomationDesc")}
              </span>
              <Button
                type="button"
                variant="quiet"
                className="h-7 min-h-7 px-2.5 text-caption"
                onClick={() => setExpanded(false)}
              >
                {t("settings.budget.collapseAction")}
              </Button>
            </div>
          ) : null}
          <div
            className={
              defaultExpanded
                ? "flex flex-col gap-3 pb-5"
                : "flex flex-col gap-3 py-4"
            }
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="m-0 font-sans text-small font-semibold text-foreground">
                {t("settings.automation.memoriesHeading", {
                  count: memories.length,
                })}
              </h3>
              <Button
                type="button"
                variant="quiet"
                onClick={() =>
                  void runExternalConfigMigration(token).then(setMigration)
                }
              >
                {t("settings.automation.importExternalAction")}
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[10rem_1fr_auto]">
              <Input
                type="text"
                aria-label="Memory title"
                placeholder={t("settings.automation.memoryTitlePlaceholder")}
                value={memTitle}
                onChange={(e) => setMemTitle(e.target.value)}
              />
              <Input
                type="text"
                aria-label="Memory content"
                placeholder={t("settings.automation.memoryContentPlaceholder")}
                value={memContent}
                onChange={(e) => setMemContent(e.target.value)}
              />
              <Button
                type="button"
                variant="primary"
                disabled={memContent.trim().length === 0}
                onClick={() => void handleSaveMemory()}
              >
                {t("settings.automation.saveMemoryAction")}
              </Button>
            </div>
            {migration !== null ? (
              <span className="text-caption text-muted-foreground">
                {t("settings.automation.importedSummary", {
                  rules: migration.rulesImported,
                  skills: migration.skillsImported,
                  memories: migration.memoriesImported,
                })}
              </span>
            ) : null}
            {memories.length > 0 ? (
              <ul className="m-0 flex list-none flex-col divide-y divide-border/55 rounded-lg bg-surface-subtle/60 px-3 py-1">
                {memories.map((m) => (
                  <li key={m.id} className="py-2 text-caption text-foreground">
                    <strong className="font-medium">{m.title}</strong>:{" "}
                    {m.content}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          <div className="flex flex-col gap-3 py-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="m-0 font-sans text-small font-semibold text-foreground">
                {t("settings.automation.routingHeading")}
              </h3>
              <div className="flex items-center gap-2">
                {routingSavedHint ? (
                  <span className="text-caption text-primary">
                    {t("settings.automation.autoSavedHint")}
                  </span>
                ) : null}
                <Button
                  type="button"
                  variant="quiet"
                  onClick={() => void handleDiscoverOllama()}
                >
                  {t("settings.automation.scanOllamaAction")}
                </Button>
              </div>
            </div>
            <datalist id={`${idPrefix}-routing-models`}>
              {[
                ...new Set([
                  ...configuredModels,
                  ...ollamaModels.map((m) => m.name),
                ]),
              ].map((modelName) => (
                <option key={modelName} value={modelName} />
              ))}
            </datalist>
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              {PRIMARY_ROUTING_ROLES.map((role) => (
                <div
                  key={role}
                  className="flex items-center justify-between gap-3 rounded-lg border border-solid border-border/65 bg-surface-subtle/40 px-3 py-2 text-foreground"
                >
                  <label
                    htmlFor={`${idPrefix}-role-${role}`}
                    className="font-sans text-small text-foreground"
                  >
                    {t(`settings.automation.roles.${role}`)}
                  </label>
                  <Input
                    id={`${idPrefix}-role-${role}`}
                    type="text"
                    list={`${idPrefix}-routing-models`}
                    aria-label={`Model for ${role}`}
                    placeholder={t(
                      "settings.automation.followDefaultPlaceholder",
                    )}
                    value={routing.roleBindings[role] ?? ""}
                    onChange={(e) => {
                      setRoutingSavedHint(false);
                      setRouting((prev) => ({
                        ...prev,
                        roleBindings: {
                          ...prev.roleBindings,
                          [role]: e.target.value,
                        },
                      }));
                    }}
                    onBlur={() => void persistRouting(routing)}
                    className="h-7 w-44 text-caption"
                  />
                </div>
              ))}
            </div>
            <details className="group">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1 font-sans text-caption text-muted-foreground select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
                <Icon
                  name="chevron"
                  size={11}
                  className="shrink-0 text-subtle transition-transform duration-150 ease-out motion-reduce:transition-none group-open:rotate-90"
                />
                <span>{t("settings.automation.granularOverridesSummary")}</span>
              </summary>
              <div className="mt-2.5 grid grid-cols-1 gap-2.5 md:grid-cols-2">
                {GRANULAR_ROUTING_ROLES.map((role) => (
                  <div
                    key={role}
                    className="flex items-center justify-between gap-3 rounded-lg border border-solid border-border/65 bg-surface-subtle/40 px-3 py-2 text-foreground"
                  >
                    <label
                      htmlFor={`${idPrefix}-role-${role}`}
                      className="font-sans text-small text-foreground"
                    >
                      {t(`settings.automation.roles.${role}`)}
                    </label>
                    <Input
                      id={`${idPrefix}-role-${role}`}
                      type="text"
                      list={`${idPrefix}-routing-models`}
                      aria-label={`Model for ${role}`}
                      placeholder={t(
                        "settings.automation.followDefaultPlaceholder",
                      )}
                      value={routing.roleBindings[role] ?? ""}
                      onChange={(e) => {
                        setRoutingSavedHint(false);
                        setRouting((prev) => ({
                          ...prev,
                          roleBindings: {
                            ...prev.roleBindings,
                            [role]: e.target.value,
                          },
                        }));
                      }}
                      onBlur={() => void persistRouting(routing)}
                      className="h-7 w-44 text-caption"
                    />
                  </div>
                ))}
              </div>
            </details>
            {ollamaStatus !== null ? (
              <span className="text-caption text-muted-foreground">
                {ollamaStatus}
              </span>
            ) : null}
            {ollamaModels.length > 0 ? (
              <span className="font-mono text-caption text-muted-foreground">
                {ollamaModels.map((m) => m.name).join(", ")}
              </span>
            ) : null}
          </div>

          <DreamingPolicySection token={token} />

          <div className="flex flex-col gap-3 pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="m-0 font-sans text-small font-semibold text-foreground">
                {t("settings.automation.schedulesHeading", {
                  count: schedules.length,
                })}
              </h3>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[9rem_1fr_auto]">
              <Input
                type="text"
                aria-label="Cron expression"
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
                className="font-mono"
              />
              <Input
                type="text"
                aria-label="Scheduled prompt"
                placeholder={t("settings.automation.schedulePromptPlaceholder")}
                value={cronPrompt}
                onChange={(e) => setCronPrompt(e.target.value)}
              />
              <Button
                type="button"
                variant="secondary"
                disabled={
                  cronExpr.trim().length === 0 || cronPrompt.trim().length === 0
                }
                onClick={() => void handleSaveSchedule()}
              >
                {t("settings.automation.addScheduleAction")}
              </Button>
            </div>
            {schedules.length > 0 ? (
              <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                {schedules.map((s) => (
                  <li
                    key={s.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-solid border-border/60 bg-surface-subtle px-2.5 py-2 text-caption"
                  >
                    <span className="truncate font-medium text-foreground">
                      {s.name}
                    </span>
                    <span className="shrink-0 font-mono text-muted-foreground">
                      {s.cronExpression}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
