import type { WorkspaceMemoryOverviewDto } from "@arbor/api-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  deleteWorkspaceMemoryTopic,
  fetchWorkspaceMemoryOverview,
  fetchWorkspaceMemoryTopic,
  saveWorkspaceMemoryIndex,
  saveWorkspaceMemoryTopic,
  triggerWorkspaceDreaming,
} from "../api/workspaceMemory.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { Input } from "../components/ui/input.js";
import { BlobPreviewChip } from "../conversation/SemanticCpuToolCard.js";
import { useI18n } from "../i18n/I18nProvider.js";

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

const formatWorkingNotePreview = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Keep original text when not a valid JSON string.
    }
  }
  return raw;
};

export function WorkspaceMemoryPanel({
  workspaceId,
  token,
  disabled = false,
}: {
  readonly workspaceId: string;
  readonly token: string | null;
  readonly disabled?: boolean | undefined;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [indexDraft, setIndexDraft] = useState("");
  const [indexDirty, setIndexDirty] = useState(false);
  const [savingIndex, setSavingIndex] = useState(false);
  const [indexFeedback, setIndexFeedback] = useState<string | null>(null);

  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [topicDraft, setTopicDraft] = useState("");
  const [topicLoading, setTopicLoading] = useState(false);
  const [savingTopic, setSavingTopic] = useState(false);
  const [newSlug, setNewSlug] = useState("");
  const [topicFeedback, setTopicFeedback] = useState<string | null>(null);

  const [dreamingNow, setDreamingNow] = useState(false);
  const [dreamFeedback, setDreamFeedback] = useState<string | null>(null);

  const overviewQuery = useQuery<WorkspaceMemoryOverviewDto>({
    queryKey: ["workspace-memory", workspaceId],
    queryFn: ({ signal }) =>
      fetchWorkspaceMemoryOverview(workspaceId, token, signal),
    staleTime: 5_000,
  });

  useEffect(() => {
    if (overviewQuery.data !== undefined && !indexDirty) {
      setIndexDraft(overviewQuery.data.indexMarkdown);
    }
  }, [overviewQuery.data, indexDirty]);

  const invalidateOverview = async () => {
    await queryClient.invalidateQueries({
      queryKey: ["workspace-memory", workspaceId],
    });
  };

  const handleSaveIndex = async (): Promise<void> => {
    setSavingIndex(true);
    setIndexFeedback(null);
    try {
      const updated = await saveWorkspaceMemoryIndex(
        workspaceId,
        indexDraft,
        token,
      );
      setIndexDraft(updated.indexMarkdown);
      setIndexDirty(false);
      setIndexFeedback(t("studio.memorySavedNotice"));
      await invalidateOverview();
    } catch {
      setIndexFeedback(t("studio.memorySaveFailed"));
    } finally {
      setSavingIndex(false);
    }
  };

  const handleOpenTopic = async (slug: string): Promise<void> => {
    setSelectedSlug(slug);
    setTopicLoading(true);
    setTopicFeedback(null);
    try {
      const detail = await fetchWorkspaceMemoryTopic(workspaceId, slug, token);
      setTopicDraft(detail.markdown);
    } catch {
      setTopicDraft("");
      setTopicFeedback(t("studio.memoryLoadFailed"));
    } finally {
      setTopicLoading(false);
    }
  };

  const handleCreateTopic = async (): Promise<void> => {
    const normalized = newSlug.trim().toLowerCase();
    if (!SAFE_SLUG_RE.test(normalized)) return;
    setSavingTopic(true);
    setTopicFeedback(null);
    try {
      const initialContent = `# ${normalized}\n\n`;
      await saveWorkspaceMemoryTopic(
        workspaceId,
        normalized,
        initialContent,
        token,
      );
      setNewSlug("");
      setSelectedSlug(normalized);
      setTopicDraft(initialContent);
      setTopicFeedback(t("studio.memorySavedNotice"));
      await invalidateOverview();
    } catch {
      setTopicFeedback(t("studio.memorySaveFailed"));
    } finally {
      setSavingTopic(false);
    }
  };

  const handleSaveTopic = async (): Promise<void> => {
    if (selectedSlug === null) return;
    setSavingTopic(true);
    setTopicFeedback(null);
    try {
      await saveWorkspaceMemoryTopic(
        workspaceId,
        selectedSlug,
        topicDraft,
        token,
      );
      setTopicFeedback(t("studio.memorySavedNotice"));
      await invalidateOverview();
    } catch {
      setTopicFeedback(t("studio.memorySaveFailed"));
    } finally {
      setSavingTopic(false);
    }
  };

  const handleDeleteTopic = async (): Promise<void> => {
    if (selectedSlug === null) return;
    setSavingTopic(true);
    setTopicFeedback(null);
    try {
      await deleteWorkspaceMemoryTopic(workspaceId, selectedSlug, token);
      setSelectedSlug(null);
      setTopicDraft("");
      await invalidateOverview();
    } catch {
      setTopicFeedback(t("studio.memorySaveFailed"));
    } finally {
      setSavingTopic(false);
    }
  };

  const handleDreamNow = async (): Promise<void> => {
    setDreamingNow(true);
    setDreamFeedback(null);
    try {
      const result = await triggerWorkspaceDreaming(workspaceId, token);
      if (result.executed) {
        setIndexDirty(false);
        setDreamFeedback(result.summary ?? t("studio.memoryDreamDoneNotice"));
      } else {
        setDreamFeedback(
          t("studio.memoryDreamSkippedNotice", {
            reason: result.skippedReason ?? "idle",
          }),
        );
      }
      await invalidateOverview();
    } catch {
      setDreamFeedback(t("studio.memoryDreamFailedNotice"));
    } finally {
      setDreamingNow(false);
    }
  };

  if (overviewQuery.isPending) {
    return (
      <div className="p-2">
        <Empty>{t("studio.memoryLoading")}</Empty>
      </div>
    );
  }

  if (overviewQuery.isError || overviewQuery.data === undefined) {
    return (
      <div className="flex flex-col items-start gap-2 rounded-md border border-solid border-border/70 bg-card p-3 text-caption">
        <span className="text-muted-foreground">
          {t("studio.memoryLoadFailed")}
        </span>
        <Button
          type="button"
          variant="secondary"
          onClick={() => void overviewQuery.refetch()}
        >
          {t("studio.memoryRetry")}
        </Button>
      </div>
    );
  }

  const data = overviewQuery.data;
  const draftLines =
    indexDraft.length === 0 ? 0 : indexDraft.split(/\r?\n/u).length;
  const draftBytes = new TextEncoder().encode(indexDraft).byteLength;

  return (
    <div
      data-testid="workspace-memory-panel"
      className="flex flex-col gap-3 text-caption text-foreground"
    >
      <section className="flex flex-col gap-2 rounded-md border border-solid border-border/70 bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <h3 className="m-0 font-sans text-small font-semibold text-foreground">
              {t("studio.memoryDreamHeading")}
            </h3>
            {data.latestDreamRun !== null ? (
              <Badge
                tone={
                  data.latestDreamRun.status === "COMPLETED"
                    ? "leaf"
                    : data.latestDreamRun.status === "FAILED"
                      ? "danger"
                      : "muted"
                }
              >
                {data.latestDreamRun.triggerKind === "AUTO"
                  ? t("studio.memoryDreamTriggerAuto")
                  : t("studio.memoryDreamTriggerManual")}
              </Badge>
            ) : null}
          </div>
          <Button
            type="button"
            variant="secondary"
            disabled={disabled || dreamingNow}
            onClick={() => void handleDreamNow()}
          >
            {dreamingNow
              ? t("studio.memoryDreamRunningCta")
              : t("studio.memoryDreamNowCta")}
          </Button>
        </div>
        {data.latestDreamRun !== null ? (
          <p className="m-0 text-muted-foreground">
            {data.latestDreamRun.summary ?? data.latestDreamRun.startedAt}
          </p>
        ) : (
          <p className="m-0 text-subtle">{t("studio.memoryDreamNeverRun")}</p>
        )}
        {dreamFeedback !== null ? (
          <span className="text-primary">{dreamFeedback}</span>
        ) : null}
      </section>

      <section className="flex flex-col gap-2 rounded-md border border-solid border-border/70 bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 font-sans text-small font-semibold text-foreground">
            {t("studio.memoryIndexHeading")}
          </h3>
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-subtle tabular-nums">
              {t("studio.memoryIndexLinesMeta", {
                lines: draftLines,
                bytes: draftBytes,
              })}
            </span>
            {data.indexTruncated || draftLines > 200 ? (
              <Badge tone="attention">
                {t("studio.memoryIndexTruncatedBadge")}
              </Badge>
            ) : null}
          </div>
        </div>
        <p className="m-0 text-muted-foreground">
          {t("studio.memoryIndexHint")}
        </p>
        <textarea
          aria-label={t("studio.memoryIndexHeading")}
          data-testid="workspace-memory-index-editor"
          rows={8}
          disabled={disabled}
          value={indexDraft}
          placeholder={t("studio.memoryIndexPlaceholder")}
          onChange={(e) => {
            setIndexDraft(e.target.value);
            setIndexDirty(true);
            setIndexFeedback(null);
          }}
          className="arbor-thin-scroll w-full resize-y rounded-md border border-solid border-border bg-surface-subtle/60 px-2.5 py-2 font-mono text-caption leading-relaxed text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        />
        <div className="flex items-center justify-between gap-2">
          <span className="text-primary">{indexFeedback ?? ""}</span>
          <Button
            type="button"
            variant="primary"
            disabled={disabled || savingIndex || !indexDirty}
            onClick={() => void handleSaveIndex()}
          >
            {savingIndex
              ? t("studio.memorySavingCta")
              : t("studio.memorySaveCta")}
          </Button>
        </div>
      </section>

      <section className="flex flex-col gap-2 rounded-md border border-solid border-border/70 bg-card p-3">
        <h3 className="m-0 font-sans text-small font-semibold text-foreground">
          {t("studio.memoryTopicsHeading")}
        </h3>
        <div className="flex items-center gap-1.5">
          <Input
            type="text"
            aria-label={t("studio.memoryTopicNewCta")}
            placeholder={t("studio.memoryTopicNewSlugPlaceholder")}
            disabled={disabled}
            value={newSlug}
            onChange={(e) => setNewSlug(e.target.value)}
            className="h-7 flex-1 font-mono text-caption"
          />
          <Button
            type="button"
            variant="secondary"
            disabled={
              disabled ||
              savingTopic ||
              !SAFE_SLUG_RE.test(newSlug.trim().toLowerCase())
            }
            onClick={() => void handleCreateTopic()}
          >
            {t("studio.memoryTopicNewCta")}
          </Button>
        </div>
        {data.topics.length === 0 ? (
          <p className="m-0 text-subtle">{t("studio.memoryTopicsEmpty")}</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {data.topics.map((topic) => (
              <Button
                key={topic.slug}
                type="button"
                variant={selectedSlug === topic.slug ? "primary" : "secondary"}
                className="h-7 min-h-7 px-2 py-0 font-mono text-caption"
                onClick={() => void handleOpenTopic(topic.slug)}
              >
                {topic.slug}.md
              </Button>
            ))}
          </div>
        )}
        {selectedSlug !== null ? (
          <div className="flex flex-col gap-2 rounded-sm border border-solid border-border/65 bg-surface-subtle/50 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <code className="font-mono font-medium text-foreground">
                memory/{selectedSlug}.md
              </code>
              <Button
                type="button"
                variant="quiet"
                className="h-6 min-h-6 px-2 py-0 text-caption"
                onClick={() => setSelectedSlug(null)}
              >
                {t("studio.memoryTopicCloseCta")}
              </Button>
            </div>
            <textarea
              aria-label={`memory/${selectedSlug}.md`}
              rows={6}
              disabled={disabled || topicLoading}
              value={topicDraft}
              onChange={(e) => {
                setTopicDraft(e.target.value);
                setTopicFeedback(null);
              }}
              className="arbor-thin-scroll w-full resize-y rounded-md border border-solid border-border bg-card px-2 py-1.5 font-mono text-caption leading-relaxed text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-primary">{topicFeedback ?? ""}</span>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="quiet"
                  className="text-destructive"
                  disabled={disabled || savingTopic}
                  onClick={() => void handleDeleteTopic()}
                >
                  {t("studio.memoryTopicDeleteCta")}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  disabled={disabled || savingTopic || topicLoading}
                  onClick={() => void handleSaveTopic()}
                >
                  {savingTopic
                    ? t("studio.memorySavingCta")
                    : t("studio.memorySaveCta")}
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </section>

      <details
        open={data.activeWorkingNotes.length > 0}
        className="rounded-md border border-solid border-border/70 bg-card p-3"
      >
        <summary className="flex cursor-pointer items-center justify-between gap-2 select-none font-sans text-small font-semibold text-foreground">
          <span>
            {t("studio.memoryWorkingNotesHeading")} (
            {data.activeWorkingNotes.length})
          </span>
          <Badge tone="muted">{t("studio.memoryWorkingNotesReadOnly")}</Badge>
        </summary>
        <div className="mt-2.5 flex flex-col gap-2">
          {data.activeWorkingNotes.length === 0 ? (
            <p className="m-0 text-subtle">
              {t("studio.memoryWorkingNotesEmpty")}
            </p>
          ) : (
            data.activeWorkingNotes.map((note) => (
              <div
                key={`${note.key}@${note.version}`}
                className="flex flex-col gap-1 rounded-sm border border-solid border-border/60 bg-surface-subtle/50 p-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <code className="font-mono font-medium text-foreground">
                    {note.key}
                  </code>
                  <span className="font-mono text-subtle">v{note.version}</span>
                </div>
                {note.blobId !== null ? (
                  <BlobPreviewChip blobId={note.blobId} label={note.key} />
                ) : (
                  <pre className="arbor-thin-scroll m-0 max-h-32 overflow-auto font-mono text-caption whitespace-pre-wrap text-muted-foreground">
                    {formatWorkingNotePreview(note.preview)}
                  </pre>
                )}
              </div>
            ))
          )}
        </div>
      </details>
    </div>
  );
}
