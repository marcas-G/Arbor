import type {
  CheckpointRestorePreviewDto,
  StepCheckpointDto,
} from "@arbor/api-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  createWorkspaceCheckpoint,
  fetchWorkspaceCheckpoints,
  previewWorkspaceCheckpointRewind,
  problemDetailText,
  rewindWorkspaceCheckpoint,
} from "../api/workspaceCheckpointsGit.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { useSession } from "../session/SessionContext.js";

const formatCheckpointTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
};

export function WorkspaceCheckpointsPanel({
  workspaceId,
  token,
  disabled = false,
  isExecuting = false,
}: {
  readonly workspaceId: string;
  readonly token: string | null;
  readonly disabled?: boolean | undefined;
  readonly isExecuting?: boolean | undefined;
}) {
  const { t } = useI18n();
  const { reportUnauthenticated } = useSession();
  const queryClient = useQueryClient();

  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [preview, setPreview] = useState<CheckpointRestorePreviewDto | null>(
    null,
  );
  const [rewindingId, setRewindingId] = useState<string | null>(null);
  const [safetyBackupId, setSafetyBackupId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    readonly tone: "ok" | "error";
    readonly text: string;
  } | null>(null);

  const query = useQuery({
    queryKey: ["workspace-checkpoints", workspaceId],
    queryFn: ({ signal }) =>
      fetchWorkspaceCheckpoints(
        workspaceId,
        token,
        signal,
        reportUnauthenticated,
      ),
    staleTime: 5_000,
  });

  const invalidateAfterChange = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ["workspace-checkpoints", workspaceId],
      }),
      queryClient.invalidateQueries({
        queryKey: ["workspace-diff", workspaceId],
      }),
      queryClient.invalidateQueries({
        queryKey: ["workspace-git-status", workspaceId],
      }),
    ]);
  };

  const handleCreate = async (): Promise<void> => {
    setCreating(true);
    setFeedback(null);
    try {
      const nextLabel =
        label.trim().length > 0
          ? label.trim()
          : t("studio.checkpointsDefaultLabel");
      await createWorkspaceCheckpoint(
        workspaceId,
        nextLabel,
        token,
        reportUnauthenticated,
      );
      setLabel("");
      setFeedback({ tone: "ok", text: t("studio.checkpointsCreatedNotice") });
      await invalidateAfterChange();
    } catch (error) {
      setFeedback({
        tone: "error",
        text: problemDetailText(error, t("studio.checkpointsActionFailed")),
      });
    } finally {
      setCreating(false);
    }
  };

  const handlePreview = async (checkpointId: string): Promise<void> => {
    setPreviewingId(checkpointId);
    setFeedback(null);
    try {
      const result = await previewWorkspaceCheckpointRewind(
        workspaceId,
        checkpointId,
        token,
        reportUnauthenticated,
      );
      setPreview(result);
    } catch (error) {
      setFeedback({
        tone: "error",
        text: problemDetailText(error, t("studio.checkpointsActionFailed")),
      });
    } finally {
      setPreviewingId(null);
    }
  };

  const handleRewind = async (checkpointId: string): Promise<void> => {
    setRewindingId(checkpointId);
    setFeedback(null);
    try {
      const result = await rewindWorkspaceCheckpoint(
        workspaceId,
        checkpointId,
        token,
        reportUnauthenticated,
      );
      setPreview(null);
      setSafetyBackupId(result.safetyCheckpointId ?? null);
      setFeedback({
        tone: "ok",
        text: t("studio.checkpointsRewoundNotice", {
          restored: result.restoredFiles.length,
          deleted: result.deletedFiles.length,
        }),
      });
      await invalidateAfterChange();
    } catch (error) {
      setFeedback({
        tone: "error",
        text: problemDetailText(error, t("studio.checkpointsActionFailed")),
      });
    } finally {
      setRewindingId(null);
    }
  };

  const kindLabel = (chk: StepCheckpointDto): string => {
    if (chk.kind === "auto-turn") return t("studio.checkpointsKindAuto");
    if (chk.kind === "pre-rewind-safety") {
      return t("studio.checkpointsKindSafety");
    }
    return t("studio.checkpointsKindManual");
  };

  const checkpoints = query.data?.checkpoints ?? [];

  return (
    <div
      className="flex flex-col gap-3"
      data-testid="workspace-checkpoints-panel"
    >
      <div className="rounded-md border border-solid border-border/70 bg-card p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="font-sans text-small font-semibold text-foreground">
            {t("studio.checkpointsHeading")}
          </span>
          <Button
            variant="quiet"
            onClick={() => void query.refetch()}
            disabled={query.isFetching}
          >
            {t("studio.checkpointsRefresh")}
          </Button>
        </div>
        <p className="mb-2.5 text-caption text-muted-foreground">
          {t("studio.checkpointsSubtitle")}
        </p>
        <div className="flex items-center gap-2">
          <Input
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder={t("studio.checkpointsLabelPlaceholder")}
            disabled={disabled || creating}
            className="h-8 min-w-0 flex-1 text-xs"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !disabled && !creating) {
                void handleCreate();
              }
            }}
          />
          <Button
            variant="primary"
            className="shrink-0 whitespace-nowrap"
            disabled={disabled || creating}
            onClick={() => void handleCreate()}
          >
            {creating
              ? t("studio.checkpointsSaving")
              : t("studio.checkpointsSaveAction")}
          </Button>
        </div>
        {isExecuting ? (
          <p className="mt-2 text-caption text-amber-600 dark:text-amber-400">
            {t("studio.checkpointsBusyNotice")}
          </p>
        ) : null}
      </div>

      {feedback !== null ? (
        <div
          className={
            feedback.tone === "ok"
              ? "flex flex-wrap items-center justify-between gap-2 rounded-md border border-solid border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-caption text-foreground"
              : "rounded-md border border-solid border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive"
          }
        >
          <span>{feedback.text}</span>
          {feedback.tone === "ok" && safetyBackupId !== null ? (
            <Button
              variant="secondary"
              disabled={disabled || isExecuting || rewindingId !== null}
              onClick={() => void handleRewind(safetyBackupId)}
            >
              {t("studio.checkpointsUndoRewind")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {preview !== null ? (
        <div
          className="rounded-md border border-solid border-primary/40 bg-card p-3 shadow-card"
          data-testid="checkpoint-rewind-preview"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <strong className="text-small font-semibold text-foreground">
              {t("studio.checkpointsPreviewHeading", {
                label: preview.checkpoint.label,
              })}
            </strong>
            <Button variant="quiet" onClick={() => setPreview(null)}>
              {t("studio.checkpointsCancel")}
            </Button>
          </div>
          <div className="mb-2 flex flex-wrap gap-2 text-caption text-muted-foreground">
            <span>
              {t("studio.checkpointsPreviewSummary", {
                restore: preview.willRestore.length,
                del: preview.willDelete.length,
                unchanged: preview.unchangedCount,
              })}
            </span>
          </div>
          {preview.diffs.length > 0 ? (
            <ul className="mb-3 flex max-h-48 flex-col gap-1 overflow-y-auto rounded bg-muted/40 p-2 font-mono text-[11px]">
              {preview.diffs.map((entry) => (
                <li
                  key={`${entry.status}:${entry.path}`}
                  className="flex items-center justify-between gap-2"
                >
                  <span className="truncate text-foreground">{entry.path}</span>
                  <Badge
                    tone={
                      entry.status === "added-since"
                        ? "danger"
                        : entry.status === "deleted-since"
                          ? "leaf"
                          : "attention"
                    }
                  >
                    {entry.status}
                  </Badge>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mb-3 text-caption text-muted-foreground">
              {t("studio.checkpointsPreviewNoChanges")}
            </p>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="primary"
              disabled={disabled || isExecuting || rewindingId !== null}
              onClick={() => void handleRewind(preview.checkpoint.checkpointId)}
            >
              {rewindingId === preview.checkpoint.checkpointId
                ? t("studio.checkpointsRewinding")
                : t("studio.checkpointsConfirmRewind")}
            </Button>
          </div>
        </div>
      ) : null}

      {query.isPending ? (
        <p className="text-caption text-muted-foreground">
          {t("studio.checkpointsLoading")}
        </p>
      ) : checkpoints.length === 0 ? (
        <Empty>{t("studio.checkpointsEmpty")}</Empty>
      ) : (
        <ul className="flex flex-col gap-2">
          {checkpoints.map((chk) => (
            <li
              key={chk.checkpointId}
              className="rounded-md border border-solid border-border/70 bg-card p-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-small font-medium text-foreground">
                      {chk.label}
                    </span>
                    <Badge
                      tone={
                        chk.kind === "pre-rewind-safety"
                          ? "attention"
                          : chk.kind === "auto-turn"
                            ? "sky"
                            : "muted"
                      }
                    >
                      {kindLabel(chk)}
                    </Badge>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
                    <span>{formatCheckpointTime(chk.createdAt)}</span>
                    <span>·</span>
                    <span>
                      {t("studio.checkpointsFileCount", {
                        count: chk.fileCount,
                      })}
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    variant="secondary"
                    disabled={disabled || previewingId === chk.checkpointId}
                    onClick={() => void handlePreview(chk.checkpointId)}
                  >
                    {previewingId === chk.checkpointId
                      ? t("studio.checkpointsPreviewing")
                      : t("studio.checkpointsPreviewAction")}
                  </Button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
