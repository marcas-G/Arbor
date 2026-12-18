import type {
  CronScheduleRuleDto,
  ModelRoutingConfigDto,
  ModelRoutingRole,
  OllamaModelInfoDto,
  ProjectMemoryEntryDto,
} from "@arbor/api-contracts";
import { useCallback, useEffect, useId, useState } from "react";
import {
  deleteCronScheduleResult,
  deleteProjectMemoryResult,
  discoverLocalOllamaModelsResult,
  fetchCronSchedulesResult,
  fetchModelRoutingResult,
  fetchProjectMemoriesResult,
  runCronScheduleNowResult,
  runExternalConfigMigrationResult,
  saveCronScheduleResult,
  saveModelRoutingResult,
  saveProjectMemoryResult,
} from "../../api/batch4Platform.js";
import {
  fetchHostModelsConfig,
  type HostModelDeployment,
} from "../../api/hostConfig.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { SegmentedControl } from "../../components/SegmentedControl.js";
import { Input } from "../../components/ui/input.js";
import { Textarea } from "../../components/ui/textarea.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { CronSchedulesTab } from "./CronSchedulesTab.js";
import { DreamingPolicySection } from "./DreamingPolicySection.js";

const PRIMARY_ROLES: ReadonlyArray<ModelRoutingRole> = [
  "Planner",
  "Executor",
  "Dreaming",
];

const SECONDARY_ROLES: ReadonlyArray<ModelRoutingRole> = [
  "Planning",
  "Execution",
  "Subagent",
  "Compaction",
  "IndependentVerifier",
];

const MEMORY_CATEGORIES: ReadonlyArray<ProjectMemoryEntryDto["category"]> = [
  "convention",
  "architecture",
  "pitfall",
  "command",
  "preference",
];

const isValidCron = (expr: string): boolean => {
  const fields = expr.trim().split(/\s+/u);
  if (fields.length !== 5) return false;
  return fields.every((f) =>
    f
      .split(",")
      .every((p) => /^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?$/u.test(p.trim())),
  );
};

export function MemoryRoutingSchedulesPanel({
  token,
  workspaceId,
  projectId,
  defaultExpanded = false,
  showCollapsedHeading = true,
}: {
  readonly token?: string | null | undefined;
  readonly workspaceId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly defaultExpanded?: boolean | undefined;
  readonly showCollapsedHeading?: boolean | undefined;
}) {
  const { t } = useI18n();
  const datalistId = useId();

  const [expanded, setExpanded] = useState(defaultExpanded);
  const [memories, setMemories] = useState<
    ReadonlyArray<ProjectMemoryEntryDto>
  >([]);
  const [routing, setRouting] = useState<ModelRoutingConfigDto>({
    roleBindings: {},
    ollamaBaseUrl: "http://127.0.0.1:11434",
  });
  const [schedules, setSchedules] = useState<
    ReadonlyArray<CronScheduleRuleDto>
  >([]);
  const [ollamaModels, setOllamaModels] = useState<
    ReadonlyArray<OllamaModelInfoDto>
  >([]);
  const [deployments, setDeployments] = useState<
    ReadonlyArray<HostModelDeployment>
  >([]);

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Memory form
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null);
  const [memCategory, setMemCategory] =
    useState<ProjectMemoryEntryDto["category"]>("convention");
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [savingMem, setSavingMem] = useState(false);
  const [migrating, setMigrating] = useState(false);

  // Routing state
  const [savingRouting, setSavingRouting] = useState(false);
  const [scanningOllama, setScanningOllama] = useState(false);

  // Schedule form
  const [editingSchedId, setEditingSchedId] = useState<string | null>(null);
  const [schedName, setSchedName] = useState("");
  const [schedCron, setSchedCron] = useState("0 9 * * 1-5");
  const [schedPrompt, setSchedPrompt] = useState("");
  const [savingSched, setSavingSched] = useState(false);
  const [runningSchedId, setRunningSchedId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const [memsRes, routRes, schedRes, modelsSnap] = await Promise.all([
      fetchProjectMemoriesResult(token, workspaceId),
      fetchModelRoutingResult(token),
      fetchCronSchedulesResult(token),
      fetchHostModelsConfig({
        token: token ?? null,
        onUnauthenticated: () => {},
      }).catch(() => ({ ok: false as const, code: "fetch-error" })),
    ]);
    setLoading(false);
    if (memsRes.ok) setMemories(memsRes.data);
    else setErrorMsg(memsRes.error);
    if (routRes.ok) setRouting(routRes.data);
    if (schedRes.ok) setSchedules(schedRes.data);
    if (modelsSnap.ok && modelsSnap.mode === "multi-model") {
      setDeployments(modelsSnap.deployments);
    }
  }, [token, workspaceId]);

  useEffect(() => {
    if (!expanded) return;
    void loadAll();
  }, [expanded, loadAll]);

  const handleSaveMemory = async (): Promise<void> => {
    if (memContent.trim().length === 0) return;
    setSavingMem(true);
    setErrorMsg(null);
    setNotice(null);
    const res = await saveProjectMemoryResult(
      {
        ...(editingMemoryId ? { id: editingMemoryId } : {}),
        category: memCategory,
        title: memTitle.trim() || t("settings.automation.memoryDefaultTitle"),
        content: memContent.trim(),
      },
      token,
      workspaceId,
    );
    setSavingMem(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setMemories(res.data);
    setEditingMemoryId(null);
    setMemTitle("");
    setMemContent("");
    setNotice(t("settings.ext.automation.memorySavedNotice"));
  };

  const handleDeleteMemory = async (id: string): Promise<void> => {
    setErrorMsg(null);
    const res = await deleteProjectMemoryResult(id, token, workspaceId);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setMemories(res.data);
    if (editingMemoryId === id) {
      setEditingMemoryId(null);
      setMemTitle("");
      setMemContent("");
    }
  };

  const handleMigrate = async (): Promise<void> => {
    setMigrating(true);
    setErrorMsg(null);
    setNotice(null);
    const res = await runExternalConfigMigrationResult(token, {
      ...(workspaceId ? { workspaceId } : {}),
      ...(projectId ? { projectId } : {}),
    });
    setMigrating(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    const reloaded = await fetchProjectMemoriesResult(token, workspaceId);
    if (reloaded.ok) setMemories(reloaded.data);
    setNotice(
      `${t("settings.automation.importedSummary", {
        rules: res.data.rulesImported,
        skills: res.data.skillsImported,
        memories: res.data.memoriesImported,
      })}${res.data.notes.length > 0 ? ` — ${res.data.notes.join(" ")}` : ""}`,
    );
  };

  const handleSaveRouting = async (): Promise<void> => {
    setSavingRouting(true);
    setErrorMsg(null);
    setNotice(null);
    const res = await saveModelRoutingResult(routing, token);
    setSavingRouting(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setRouting(res.data);
    setNotice(t("settings.ext.automation.routingSavedNotice"));
  };

  const handleScanOllama = async (): Promise<void> => {
    setScanningOllama(true);
    setErrorMsg(null);
    setNotice(null);
    // Persist ollamaBaseUrl first so backend queries the edited URL.
    await saveModelRoutingResult(routing, token);
    const res = await discoverLocalOllamaModelsResult(token);
    setScanningOllama(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setOllamaModels(res.data.models);
    setNotice(
      res.data.reachable
        ? t("settings.automation.ollamaConnected", {
            count: res.data.models.length,
          })
        : t("settings.automation.ollamaNotFound"),
    );
  };

  const handleSaveSchedule = async (): Promise<void> => {
    if (!isValidCron(schedCron)) {
      setErrorMsg(t("settings.ext.automation.invalidCronError"));
      return;
    }
    if (schedPrompt.trim().length === 0) {
      setErrorMsg(t("settings.ext.automation.missingPromptError"));
      return;
    }
    setSavingSched(true);
    setErrorMsg(null);
    setNotice(null);
    const existing =
      editingSchedId !== null
        ? schedules.find((s) => s.id === editingSchedId)
        : undefined;
    const res = await saveCronScheduleResult(
      {
        ...(editingSchedId ? { id: editingSchedId } : {}),
        name:
          schedName.trim() ||
          schedPrompt.trim().slice(0, 36) ||
          t("settings.ext.automation.defaultScheduleName"),
        workspaceId: existing?.workspaceId ?? workspaceId?.trim() ?? "root",
        cronExpression: schedCron.trim(),
        prompt: schedPrompt.trim(),
        ...(existing ? { enabled: existing.enabled } : { enabled: true }),
      },
      token,
    );
    setSavingSched(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setSchedules(res.data);
    setEditingSchedId(null);
    setSchedName("");
    setSchedPrompt("");
    setNotice(t("settings.ext.automation.scheduleSavedNotice"));
  };

  const handleToggleSchedule = async (
    rule: CronScheduleRuleDto,
  ): Promise<void> => {
    setErrorMsg(null);
    const res = await saveCronScheduleResult(
      {
        id: rule.id,
        name: rule.name,
        workspaceId: rule.workspaceId,
        cronExpression: rule.cronExpression,
        prompt: rule.prompt,
        enabled: !rule.enabled,
      },
      token,
    );
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setSchedules(res.data);
  };

  const handleDeleteSchedule = async (id: string): Promise<void> => {
    setErrorMsg(null);
    const res = await deleteCronScheduleResult(id, token);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setSchedules(res.data);
    if (editingSchedId === id) {
      setEditingSchedId(null);
      setSchedName("");
      setSchedPrompt("");
    }
  };

  const handleRunScheduleNow = async (
    rule: CronScheduleRuleDto,
  ): Promise<void> => {
    setRunningSchedId(rule.id);
    setErrorMsg(null);
    setNotice(null);
    const res = await runCronScheduleNowResult(rule.id, token);
    setRunningSchedId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setSchedules(res.data.schedules);
    setNotice(
      t("settings.ext.automation.scheduleTriggeredNotice", { name: rule.name }),
    );
  };

  const categoryLabels: Record<ProjectMemoryEntryDto["category"], string> = {
    convention: t("settings.ext.automation.categoryConvention"),
    architecture: t("settings.ext.automation.categoryArchitecture"),
    pitfall: t("settings.ext.automation.categoryPitfall"),
    command: t("settings.ext.automation.categoryCommand"),
    preference: t("settings.ext.automation.categoryPreference"),
  };

  const modelCandidates = Array.from(
    new Set([
      ...deployments.map((d) => d.model),
      ...ollamaModels.map((m) => m.name),
    ]),
  ).filter((m) => m.trim().length > 0);

  if (!expanded) {
    return (
      <section className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/40 px-4 py-3">
        {showCollapsedHeading ? (
          <div className="flex flex-col gap-0.5">
            <span className="font-sans text-small font-semibold text-foreground">
              {t("studio.settingsNavAutomation")}
            </span>
            <span className="text-caption text-muted-foreground">
              {t("studio.settingsAutomationDesc")}
            </span>
          </div>
        ) : null}
        <Button
          type="button"
          variant="secondary"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          {t("settings.automation.manageAction")}
        </Button>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-5 rounded-lg border border-border bg-card/40 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2.5">
        <span className="font-sans text-small font-semibold text-foreground">
          {t("studio.settingsNavAutomation")}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            variant="quiet"
            loading={loading}
            onClick={() => void loadAll()}
          >
            {t("settings.ext.common.refresh")}
          </Button>
          {!defaultExpanded ? (
            <Button
              type="button"
              variant="quiet"
              aria-expanded={true}
              onClick={() => setExpanded(false)}
            >
              {t("settings.ext.common.collapseAction")}
            </Button>
          ) : null}
        </div>
      </div>

      {errorMsg !== null ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive"
        >
          {errorMsg}
        </div>
      ) : null}
      {notice !== null ? (
        <div
          role="status"
          className="rounded-md border border-border bg-secondary/40 px-3 py-2 text-caption text-foreground"
        >
          {notice}
        </div>
      ) : null}

      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <h3 className="m-0 font-sans text-small font-medium text-foreground">
              {t("settings.automation.memoriesHeading", {
                count: memories.length,
              })}
            </h3>
            <span className="text-caption text-muted-foreground">
              {workspaceId
                ? t("settings.ext.automation.memoryWorkspaceHint")
                : t("settings.ext.automation.memoryGlobalHint")}
            </span>
          </div>
          <Button
            variant="secondary"
            loading={migrating}
            onClick={() => void handleMigrate()}
          >
            {t("settings.automation.importExternalAction")}
          </Button>
        </div>

        <div className="flex flex-col gap-2 rounded-md border border-border bg-background/70 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              ariaLabel={t("settings.ext.automation.categoriesAria")}
              value={memCategory}
              options={MEMORY_CATEGORIES.map((c) => ({
                value: c,
                label: categoryLabels[c],
              }))}
              onChange={(v) =>
                setMemCategory(v as ProjectMemoryEntryDto["category"])
              }
            />
            <Input
              aria-label={t("settings.automation.memoryTitlePlaceholder")}
              placeholder={t("settings.automation.memoryTitlePlaceholder")}
              value={memTitle}
              onChange={(e) => setMemTitle(e.target.value)}
              className="min-w-44 flex-1"
            />
          </div>
          <Textarea
            rows={3}
            aria-label={t("settings.automation.memoryContentPlaceholder")}
            placeholder={t("settings.automation.memoryContentPlaceholder")}
            value={memContent}
            onChange={(e) => setMemContent(e.target.value)}
          />
          <div className="flex items-center gap-2">
            <Button
              variant="primary"
              loading={savingMem}
              disabled={memContent.trim().length === 0}
              onClick={() => void handleSaveMemory()}
            >
              {editingMemoryId
                ? t("settings.ext.automation.updateMemoryAction")
                : t("settings.automation.saveMemoryAction")}
            </Button>
            {editingMemoryId ? (
              <Button
                variant="quiet"
                onClick={() => {
                  setEditingMemoryId(null);
                  setMemTitle("");
                  setMemContent("");
                }}
              >
                {t("settings.ext.automation.cancelEditAction")}
              </Button>
            ) : null}
          </div>
        </div>

        {memories.length === 0 ? (
          <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-caption text-muted-foreground">
            {t("settings.ext.automation.emptyMemoriesHint")}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {memories.map((m) => (
              <div
                key={m.id}
                className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-border bg-background/60 p-3"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone="muted">
                      {categoryLabels[m.category] ?? m.category}
                    </Badge>
                    <span className="font-sans text-small font-medium text-foreground">
                      {m.title}
                    </span>
                  </div>
                  <p className="m-0 whitespace-pre-wrap text-caption text-muted-foreground">
                    {m.content}
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    variant="quiet"
                    onClick={() => {
                      setEditingMemoryId(m.id);
                      setMemCategory(m.category);
                      setMemTitle(m.title);
                      setMemContent(m.content);
                    }}
                  >
                    {t("settings.ext.common.edit")}
                  </Button>
                  <Button
                    variant="quiet"
                    onClick={() => void handleDeleteMemory(m.id)}
                  >
                    {t("settings.ext.common.delete")}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-3 border-t border-border/60 pt-4">
        <div className="flex flex-col gap-0.5">
          <h3 className="m-0 font-sans text-small font-medium text-foreground">
            {t("settings.automation.routingHeading")}
          </h3>
          <p className="m-0 text-caption text-muted-foreground">
            {t("settings.ext.automation.routingHint")}
          </p>
        </div>
        <datalist id={datalistId}>
          {modelCandidates.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {PRIMARY_ROLES.map((role) => (
            <div
              key={role}
              className="flex flex-col gap-1 text-caption text-muted-foreground"
            >
              <label
                htmlFor={`${datalistId}-role-${role}`}
                className="font-medium text-foreground"
              >
                {t(`settings.automation.roles.${role}`)}
              </label>
              <Input
                id={`${datalistId}-role-${role}`}
                list={datalistId}
                value={routing.roleBindings[role] ?? ""}
                placeholder={t("settings.automation.followDefaultPlaceholder")}
                onChange={(e) => {
                  const val = e.target.value;
                  setRouting((prev) => ({
                    ...prev,
                    roleBindings: { ...prev.roleBindings, [role]: val },
                  }));
                }}
              />
            </div>
          ))}
        </div>

        <details className="rounded-md border border-border/70 bg-background/50 p-3">
          <summary className="cursor-pointer text-caption font-medium text-muted-foreground hover:text-foreground">
            {t("settings.automation.granularOverridesSummary")}
          </summary>
          <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {SECONDARY_ROLES.map((role) => (
              <div
                key={role}
                className="flex flex-col gap-1 text-caption text-muted-foreground"
              >
                <label htmlFor={`${datalistId}-role-${role}`}>
                  {t(`settings.automation.roles.${role}`)}
                </label>
                <Input
                  id={`${datalistId}-role-${role}`}
                  list={datalistId}
                  value={routing.roleBindings[role] ?? ""}
                  placeholder={t(
                    "settings.automation.followDefaultPlaceholder",
                  )}
                  onChange={(e) => {
                    const val = e.target.value;
                    setRouting((prev) => ({
                      ...prev,
                      roleBindings: { ...prev.roleBindings, [role]: val },
                    }));
                  }}
                />
              </div>
            ))}
          </div>
        </details>

        <div className="flex flex-wrap items-end gap-2 rounded-md border border-border/70 bg-background/50 p-3">
          <div className="flex min-w-52 flex-1 flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${datalistId}-ollama`}>
              {t("settings.ext.automation.ollamaBaseUrlLabel")}
            </label>
            <Input
              id={`${datalistId}-ollama`}
              value={routing.ollamaBaseUrl}
              placeholder="http://127.0.0.1:11434"
              onChange={(e) =>
                setRouting((prev) => ({
                  ...prev,
                  ollamaBaseUrl: e.target.value,
                }))
              }
            />
          </div>
          <Button
            variant="secondary"
            loading={scanningOllama}
            onClick={() => void handleScanOllama()}
          >
            {t("settings.automation.scanOllamaAction")}
          </Button>
          <Button
            variant="primary"
            loading={savingRouting}
            onClick={() => void handleSaveRouting()}
          >
            {t("settings.ext.automation.saveRoutingAction")}
          </Button>
        </div>
        {ollamaModels.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {ollamaModels.map((m) => (
              <Badge key={m.name} tone="muted">
                {m.name}
              </Badge>
            ))}
          </div>
        ) : null}
      </div>

      <div className="border-t border-border/60 pt-4">
        <DreamingPolicySection token={token} />
      </div>

      <div className="border-t border-border/60 pt-4">
        <CronSchedulesTab
          t={t}
          schedules={schedules}
          editingSchedId={editingSchedId}
          schedName={schedName}
          schedCron={schedCron}
          schedPrompt={schedPrompt}
          savingSched={savingSched}
          runningSchedId={runningSchedId}
          onChangeName={setSchedName}
          onChangeCron={setSchedCron}
          onChangePrompt={setSchedPrompt}
          onSave={() => void handleSaveSchedule()}
          onCancelEdit={() => {
            setEditingSchedId(null);
            setSchedName("");
            setSchedPrompt("");
          }}
          onRunNow={(s) => void handleRunScheduleNow(s)}
          onToggle={(s) => void handleToggleSchedule(s)}
          onEdit={(s) => {
            setEditingSchedId(s.id);
            setSchedName(s.name);
            setSchedCron(s.cronExpression);
            setSchedPrompt(s.prompt);
          }}
          onDelete={(id) => void handleDeleteSchedule(id)}
        />
      </div>
    </section>
  );
}
