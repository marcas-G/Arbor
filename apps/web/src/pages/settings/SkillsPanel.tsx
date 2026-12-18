import type {
  ManagedSkillDetailDto,
  ManagedSkillSummaryDto,
} from "@arbor/api-contracts";
import { useCallback, useContext, useEffect, useId, useState } from "react";
import { runExternalConfigMigrationResult } from "../../api/batch4Platform.js";
import {
  deleteManagedSkillResult,
  fetchManagedSkillDetailResult,
  fetchManagedSkillsResult,
  saveManagedSkillResult,
  toggleManagedSkillResult,
} from "../../api/mcpHooksTerminal.js";
import { trustProjectDirectory } from "../../api/trustedDirectories.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Input } from "../../components/ui/input.js";
import { Select } from "../../components/ui/select.js";
import { Textarea } from "../../components/ui/textarea.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { SessionContext } from "../../session/SessionContext.js";

export function SkillsPanel({
  token,
  workspaceId,
  projectId,
}: {
  readonly token?: string | null | undefined;
  readonly workspaceId?: string | undefined;
  readonly projectId?: string | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const uid = useId();

  const [skills, setSkills] = useState<ReadonlyArray<ManagedSkillSummaryDto>>(
    [],
  );
  const [workspaceRoot, setWorkspaceRoot] = useState<string | undefined>();
  const [workspaceTrusted, setWorkspaceTrusted] = useState<
    boolean | undefined
  >();
  const [suppressedCount, setSuppressedCount] = useState(0);
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [trusting, setTrusting] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Editor state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingDetail, setEditingDetail] =
    useState<ManagedSkillDetailDto | null>(null);
  const [skillId, setSkillId] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [scope, setScope] = useState<"global" | "workspace">("global");
  const [body, setBody] = useState("");

  const applyList = useCallback(
    (data: {
      readonly skills: ReadonlyArray<ManagedSkillSummaryDto>;
      readonly workspaceRoot?: string;
      readonly workspaceTrusted?: boolean;
      readonly suppressedWorkspaceSkillCount?: number;
    }) => {
      setSkills(data.skills);
      setWorkspaceRoot(data.workspaceRoot);
      setWorkspaceTrusted(data.workspaceTrusted);
      setSuppressedCount(data.suppressedWorkspaceSkillCount ?? 0);
    },
    [],
  );

  const loadSkills = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const res = await fetchManagedSkillsResult(token, workspaceId);
    setLoading(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    applyList(res.data);
  }, [applyList, token, workspaceId]);

  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  const openCreate = (): void => {
    setEditingDetail(null);
    setSkillId("");
    setName("");
    setDescription("");
    setScope(workspaceTrusted ? "workspace" : "global");
    setBody("");
    setEditorOpen(true);
  };

  const openSkill = async (summary: ManagedSkillSummaryDto): Promise<void> => {
    setBusyId(summary.skillId);
    setErrorMsg(null);
    const res = await fetchManagedSkillDetailResult(
      summary.skillId,
      token,
      workspaceId,
    );
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setEditingDetail(res.data);
    setSkillId(res.data.skillId);
    setName(res.data.name);
    setDescription(res.data.description);
    setScope(res.data.scope === "workspace" ? "workspace" : "global");
    setBody(res.data.body);
    setEditorOpen(true);
  };

  const handleSave = async (): Promise<void> => {
    const cleanId = skillId.trim();
    const cleanBody = body.trim();
    if (cleanId.length === 0 || cleanBody.length === 0) {
      setErrorMsg(t("settings.ext.skills.missingFieldsError"));
      return;
    }
    setBusyId("__save__");
    setErrorMsg(null);
    setStatusMsg(null);
    const res = await saveManagedSkillResult(
      {
        skillId: cleanId,
        name: name.trim() || cleanId,
        description: description.trim(),
        body: cleanBody,
        scope,
        ...(workspaceId ? { workspaceId } : {}),
      },
      token,
      editingDetail !== null,
    );
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    applyList(res.data);
    setEditorOpen(false);
    setEditingDetail(null);
    setStatusMsg(t("settings.ext.skills.savedNotice", { id: cleanId }));
  };

  const handleToggle = async (item: ManagedSkillSummaryDto): Promise<void> => {
    setBusyId(item.skillId);
    setErrorMsg(null);
    const res = await toggleManagedSkillResult(
      item.skillId,
      !item.enabled,
      token,
      workspaceId,
    );
    setBusyId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    applyList(res.data);
  };

  const handleDelete = async (id: string): Promise<void> => {
    setBusyId(id);
    setErrorMsg(null);
    const res = await deleteManagedSkillResult(id, token, workspaceId);
    setBusyId(null);
    setConfirmDeleteId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    applyList(res.data);
    setStatusMsg(t("settings.ext.skills.deletedNotice", { id }));
  };

  const handleTrustCurrent = async (): Promise<void> => {
    if (!workspaceRoot || !token) return;
    setTrusting(true);
    setErrorMsg(null);
    try {
      await trustProjectDirectory({
        path: workspaceRoot,
        token,
        onUnauthenticated: session?.reportUnauthenticated ?? (() => undefined),
      });
      await loadSkills();
      setStatusMsg(t("settings.ext.skills.trustedSuccessNotice"));
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : String(error));
    } finally {
      setTrusting(false);
    }
  };

  const handleMigrate = async (): Promise<void> => {
    setMigrating(true);
    setErrorMsg(null);
    setStatusMsg(null);
    const res = await runExternalConfigMigrationResult(token, {
      ...(workspaceId ? { workspaceId } : {}),
      ...(projectId ? { projectId } : {}),
    });
    setMigrating(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    await loadSkills();
    setStatusMsg(
      `${t("settings.automation.importedSummary", {
        rules: res.data.rulesImported,
        skills: res.data.skillsImported,
        memories: res.data.memoriesImported,
      })}${res.data.notes.length > 0 ? ` — ${res.data.notes.join(" ")}` : ""}`,
    );
  };

  const normalizedFilter = filter.trim().toLowerCase();
  const visibleSkills =
    normalizedFilter.length === 0
      ? skills
      : skills.filter(
          (s) =>
            s.skillId.toLowerCase().includes(normalizedFilter) ||
            s.name.toLowerCase().includes(normalizedFilter) ||
            s.description.toLowerCase().includes(normalizedFilter),
        );

  const readOnlyPreview = editingDetail !== null && !editingDetail.editable;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-sans text-small font-medium text-foreground">
            {t("settings.ext.skills.heading", { count: skills.length })}
          </span>
          <span className="text-caption text-muted-foreground">
            {t("settings.ext.skills.subtitle")}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="quiet"
            loading={loading}
            onClick={() => void loadSkills()}
          >
            {t("settings.ext.common.refresh")}
          </Button>
          {workspaceId || projectId ? (
            <Button
              variant="secondary"
              loading={migrating}
              onClick={() => void handleMigrate()}
            >
              {t("settings.ext.skills.importAction")}
            </Button>
          ) : null}
          <Button variant="primary" onClick={openCreate}>
            {t("settings.ext.skills.newSkillAction")}
          </Button>
        </div>
      </div>

      {workspaceTrusted === false && workspaceRoot ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-caption text-foreground">
          <span>
            {suppressedCount > 0
              ? t("settings.ext.skills.untrustedSuppressedBanner", {
                  count: suppressedCount,
                })
              : t("settings.ext.skills.untrustedHintBanner")}
          </span>
          <Button
            variant="secondary"
            loading={trusting}
            onClick={() => void handleTrustCurrent()}
          >
            {t("settings.ext.skills.trustNowAction")}
          </Button>
        </div>
      ) : null}

      {errorMsg !== null ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive"
        >
          {errorMsg}
        </div>
      ) : null}
      {statusMsg !== null ? (
        <div
          role="status"
          className="rounded-md border border-border bg-secondary/40 px-3 py-2 text-caption text-foreground"
        >
          {statusMsg}
        </div>
      ) : null}

      {editorOpen ? (
        <div className="flex flex-col gap-2.5 rounded-md border border-border bg-background/80 p-3">
          <div className="flex items-center justify-between">
            <span className="font-sans text-small font-medium text-foreground">
              {readOnlyPreview
                ? t("settings.ext.skills.previewTitle", {
                    id: editingDetail?.skillId ?? "",
                  })
                : editingDetail !== null
                  ? t("settings.ext.skills.editTitle", {
                      id: editingDetail.skillId,
                    })
                  : t("settings.ext.skills.newTitle")}
            </span>
            {editingDetail ? (
              <span className="truncate font-mono text-[11px] text-muted-foreground">
                {editingDetail.sourcePath}
              </span>
            ) : null}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="flex flex-col gap-1 text-caption text-muted-foreground">
              <label htmlFor={`${uid}-skill-id`}>
                {t("settings.ext.skills.idLabel")}
              </label>
              <Input
                id={`${uid}-skill-id`}
                value={skillId}
                disabled={editingDetail !== null}
                placeholder="code-review"
                onChange={(e) => setSkillId(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1 text-caption text-muted-foreground">
              <label htmlFor={`${uid}-skill-name`}>
                {t("settings.ext.skills.nameLabel")}
              </label>
              <Input
                id={`${uid}-skill-name`}
                value={name}
                disabled={readOnlyPreview}
                placeholder={t("settings.ext.skills.namePlaceholder")}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1 text-caption text-muted-foreground">
              <label htmlFor={`${uid}-skill-scope`}>
                {t("settings.ext.skills.scopeLabel")}
              </label>
              <Select
                id={`${uid}-skill-scope`}
                value={scope}
                disabled={editingDetail !== null}
                options={[
                  {
                    value: "global",
                    label: t("settings.ext.skills.globalSkillOption"),
                  },
                  {
                    value: "workspace",
                    label: t("settings.ext.skills.workspaceSkillOption"),
                  },
                ]}
                onValueChange={(v) => setScope(v as "global" | "workspace")}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-skill-desc`}>
              {t("settings.ext.skills.descLabel")}
            </label>
            <Input
              id={`${uid}-skill-desc`}
              value={description}
              disabled={readOnlyPreview}
              placeholder={t("settings.ext.skills.descPlaceholder")}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-skill-body`}>
              {t("settings.ext.skills.bodyLabel")}
            </label>
            <Textarea
              id={`${uid}-skill-body`}
              rows={9}
              disabled={readOnlyPreview}
              className="font-mono text-caption"
              placeholder={t("settings.ext.skills.bodyPlaceholder")}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2">
            {!readOnlyPreview ? (
              <Button
                variant="primary"
                loading={busyId === "__save__"}
                onClick={() => void handleSave()}
              >
                {t("settings.ext.skills.saveSkillAction")}
              </Button>
            ) : null}
            <Button
              variant="quiet"
              onClick={() => {
                setEditorOpen(false);
                setEditingDetail(null);
              }}
            >
              {readOnlyPreview
                ? t("settings.ext.common.close")
                : t("settings.ext.common.cancel")}
            </Button>
          </div>
        </div>
      ) : null}

      {skills.length > 3 ? (
        <Input
          value={filter}
          aria-label={t("settings.ext.skills.filterAria")}
          placeholder={t("settings.ext.skills.filterPlaceholder")}
          onChange={(e) => setFilter(e.target.value)}
        />
      ) : null}

      {visibleSkills.length === 0 && !loading ? (
        <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-caption text-muted-foreground">
          {t("settings.ext.skills.emptyHint")}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {visibleSkills.map((item) => (
            <div
              key={`${item.scope}:${item.skillId}`}
              className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-border bg-background/60 p-3"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-sans text-small font-medium text-foreground">
                    {item.name}
                  </span>
                  <span className="rounded bg-secondary/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                    /{item.skillId}
                  </span>
                  <Badge tone={item.enabled ? "leaf" : "muted"}>
                    {item.enabled
                      ? t("settings.ext.common.enabled")
                      : t("settings.ext.common.disabled")}
                  </Badge>
                  <Badge tone="muted">
                    {item.scope === "plugin"
                      ? t("settings.ext.common.pluginBadge", {
                          id: item.pluginId ?? "",
                        })
                      : item.scope === "workspace"
                        ? t("settings.ext.common.workspaceScope")
                        : t("settings.ext.common.globalScope")}
                  </Badge>
                  {item.references.length > 0 ? (
                    <Badge tone="muted">
                      {t("settings.ext.skills.refsCount", {
                        count: item.references.length,
                      })}
                    </Badge>
                  ) : null}
                </div>
                {item.description ? (
                  <p className="text-caption text-muted-foreground">
                    {item.description}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  variant="quiet"
                  disabled={busyId === item.skillId}
                  onClick={() => void handleToggle(item)}
                >
                  {item.enabled
                    ? t("settings.ext.common.disable")
                    : t("settings.ext.common.enable")}
                </Button>
                <Button
                  variant="secondary"
                  loading={busyId === item.skillId}
                  onClick={() => void openSkill(item)}
                >
                  {item.editable
                    ? t("settings.ext.common.edit")
                    : t("settings.ext.common.view")}
                </Button>
                {item.editable ? (
                  confirmDeleteId === item.skillId ? (
                    <>
                      <Button
                        variant="danger"
                        loading={busyId === item.skillId}
                        onClick={() => void handleDelete(item.skillId)}
                      >
                        {t("settings.ext.common.confirmDelete")}
                      </Button>
                      <Button
                        variant="quiet"
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        {t("settings.ext.common.cancel")}
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="quiet"
                      onClick={() => setConfirmDeleteId(item.skillId)}
                    >
                      {t("settings.ext.common.delete")}
                    </Button>
                  )
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
