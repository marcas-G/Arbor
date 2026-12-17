import type {
  BlobTextPreviewDto,
  InlineToolEventSummary,
} from "@arbor/api-contracts";
import { useState } from "react";
import { fetchBlobTextPreview } from "../api/workspaceMemory.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { useSession } from "../session/SessionContext.js";

const SEMANTIC_CPU_TOOLS = new Set([
  "dispatch_executor",
  "mem",
  "workspace_memory_read",
  "wait_external",
]);

export const isSemanticCpuToolName = (toolName: string): boolean =>
  SEMANTIC_CPU_TOOLS.has(toolName);

function safeJsonRecord(
  raw: string | undefined,
): Record<string, unknown> | null {
  if (raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function BlobPreviewChip({
  blobId,
  label,
}: {
  readonly blobId: string;
  readonly label?: string | undefined;
}) {
  const { t } = useI18n();
  const { token } = useSession();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<BlobTextPreviewDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleToggle = async (): Promise<void> => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (preview !== null || loading) return;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchBlobTextPreview(blobId, token);
      setPreview(data);
    } catch {
      setError(t("studio.cpuBlobError"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-1" data-testid="semantic-cpu-blob-viewer">
      <div className="flex flex-wrap items-center gap-1.5">
        <code className="rounded-xs border border-solid border-border/70 bg-surface-subtle px-1.5 py-0.5 font-mono text-caption text-foreground">
          {label ?? blobId.slice(0, 14)}
        </code>
        <Button
          type="button"
          variant="quiet"
          aria-expanded={open}
          className="h-6 min-h-6 px-2 py-0 text-caption text-primary"
          onClick={() => void handleToggle()}
        >
          {open ? t("studio.cpuBlobHideCta") : t("studio.cpuBlobOpenCta")}
        </Button>
      </div>
      {open ? (
        <div className="rounded-md border border-solid border-border/65 bg-surface-subtle/80 p-2">
          {loading ? (
            <span className="text-caption text-muted-foreground">
              {t("studio.cpuBlobLoading")}
            </span>
          ) : error !== null ? (
            <span className="text-caption text-destructive">{error}</span>
          ) : preview !== null ? (
            <div className="flex flex-col gap-1">
              {preview.truncated ? (
                <span className="text-caption text-subtle">
                  {t("studio.cpuBlobTruncatedHint", {
                    bytes: preview.byteLength,
                  })}
                </span>
              ) : null}
              <pre className="arbor-thin-scroll m-0 max-h-64 overflow-auto rounded-sm border border-solid border-border/60 bg-card px-2 py-1.5 font-mono text-caption leading-snug whitespace-pre-wrap text-foreground">
                {preview.content}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function SemanticCpuToolCard({
  event,
}: {
  readonly event: InlineToolEventSummary;
}) {
  const { t } = useI18n();
  const args = safeJsonRecord(event.argumentsPreview);
  const result = safeJsonRecord(event.resultPreview);

  if (event.toolName === "dispatch_executor") {
    const mode =
      (typeof result?.mode === "string" ? result.mode : undefined) ??
      (typeof args?.mode === "string" ? args.mode : "WarmMain");
    const modeLabel =
      mode === "ParallelReadOnly"
        ? t("studio.cpuExecutorModeReadOnly")
        : mode === "PureExtract"
          ? t("studio.cpuExecutorModeExtract")
          : t("studio.cpuExecutorModeWarm");
    const status = typeof result?.status === "string" ? result.status : null;
    const statusMeta =
      status === "OK"
        ? { label: t("studio.cpuExecutorStatusOk"), tone: "leaf" as const }
        : status === "SUSPENDED_APPROVAL"
          ? {
              label: t("studio.cpuExecutorStatusApproval"),
              tone: "attention" as const,
            }
          : status === "YIELDED_WATERMARK"
            ? {
                label: t("studio.cpuExecutorStatusYielded"),
                tone: "sky" as const,
              }
            : status === "REJECTED_BY_HUMAN"
              ? {
                  label: t("studio.cpuExecutorStatusRejected"),
                  tone: "danger" as const,
                }
              : status === "FAILED"
                ? {
                    label: t("studio.cpuExecutorStatusFailed"),
                    tone: "danger" as const,
                  }
                : null;
    const goal = typeof args?.goal === "string" ? args.goal : undefined;
    const summary =
      typeof result?.summary === "string" ? result.summary : undefined;
    const avoidanceMemo =
      typeof result?.avoidanceMemo === "string"
        ? result.avoidanceMemo
        : undefined;
    const flushedDirtyTrace = result?.flushedDirtyTrace === true;
    const metrics =
      typeof result?.metrics === "object" && result.metrics !== null
        ? (result.metrics as {
            readonly toolCalls?: unknown;
            readonly executorTurns?: unknown;
          })
        : null;
    const changes = Array.isArray(result?.effectiveChanges)
      ? result.effectiveChanges.filter(
          (item): item is { readonly path: string; readonly action?: string } =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as { path?: unknown }).path === "string",
        )
      : [];
    const verifiedFacts = Array.isArray(result?.verifiedFacts)
      ? result.verifiedFacts.filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0,
        )
      : [];
    const blobRefs = Array.isArray(result?.blobRefs)
      ? result.blobRefs.filter(
          (
            item,
          ): item is {
            readonly blobId: string;
            readonly label?: string;
          } =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as { blobId?: unknown }).blobId === "string",
        )
      : [];

    return (
      <div
        data-testid="semantic-cpu-executor-card"
        className="mt-1 mb-0.5 flex flex-col gap-2 rounded-md border border-solid border-border/55 bg-surface-subtle/35 p-2.5 font-sans text-caption text-foreground"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={mode === "ParallelReadOnly" ? "sky" : "branch"}>
            {modeLabel}
          </Badge>
          {statusMeta !== null ? (
            <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
          ) : null}
          {flushedDirtyTrace ? (
            <Badge tone="muted">{t("studio.cpuExecutorFlushedBadge")}</Badge>
          ) : null}
          {metrics !== null &&
          typeof metrics.toolCalls === "number" &&
          typeof metrics.executorTurns === "number" ? (
            <span className="text-subtle tabular-nums">
              {t("studio.cpuExecutorMetricsLine", {
                tools: metrics.toolCalls,
                turns: metrics.executorTurns,
              })}
            </span>
          ) : null}
        </div>

        {goal !== undefined ? (
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-subtle">
              {t("studio.cpuExecutorGoalLabel")}
            </span>
            <p className="m-0 leading-relaxed text-foreground">{goal}</p>
          </div>
        ) : null}

        {summary !== undefined ? (
          <p className="m-0 rounded-sm bg-surface-subtle/70 px-2 py-1.5 leading-relaxed whitespace-pre-wrap text-foreground">
            {summary}
          </p>
        ) : null}

        {changes.length > 0 ? (
          <div className="flex flex-col gap-1">
            <span className="font-medium text-subtle">
              {t("studio.cpuExecutorChangesLabel")}
            </span>
            <div className="flex flex-wrap gap-1">
              {changes.map((change) => (
                <code
                  key={`${change.action ?? "mod"}:${change.path}`}
                  className="rounded-xs border border-solid border-border/70 bg-surface-subtle px-1.5 py-0.5 font-mono text-caption text-foreground"
                >
                  {change.path}
                </code>
              ))}
            </div>
          </div>
        ) : null}

        {verifiedFacts.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-subtle">
              {t("studio.cpuExecutorVerifiedLabel")}
            </span>
            <ul className="m-0 list-disc space-y-0.5 pl-4 text-muted-foreground">
              {verifiedFacts.map((fact) => (
                <li key={fact}>{fact}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {avoidanceMemo !== undefined ? (
          <div className="flex flex-col gap-0.5 rounded-sm border border-solid border-border/60 bg-surface-subtle/60 px-2 py-1.5">
            <span className="font-medium text-subtle">
              {t("studio.cpuExecutorAvoidanceLabel")}
            </span>
            <span className="text-muted-foreground">{avoidanceMemo}</span>
          </div>
        ) : null}

        {blobRefs.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <span className="font-medium text-subtle">
              {t("studio.cpuExecutorBlobsLabel")}
            </span>
            <div className="flex flex-col gap-1.5">
              {blobRefs.map((blob) => (
                <BlobPreviewChip
                  key={blob.blobId}
                  blobId={blob.blobId}
                  label={blob.label}
                />
              ))}
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  if (event.toolName === "mem") {
    const action = typeof args?.action === "string" ? args.action : "LOAD";
    const key = typeof args?.key === "string" ? args.key : "";
    const actionLabel =
      action === "STORE"
        ? t("studio.cpuMemActionStore")
        : action === "INVALIDATE"
          ? t("studio.cpuMemActionInvalidate")
          : t("studio.cpuMemActionLoad");
    const blobId =
      typeof result?.blobId === "string" && result.blobId.length > 0
        ? result.blobId
        : null;
    return (
      <div
        data-testid="semantic-cpu-mem-card"
        className="mt-1 mb-0.5 flex flex-col gap-1.5 rounded-md border border-solid border-border/55 bg-surface-subtle/35 p-2 font-sans text-caption"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="muted">{actionLabel}</Badge>
          {key.length > 0 ? (
            <code className="font-mono text-foreground">{key}</code>
          ) : null}
          {typeof result?.version === "number" ? (
            <span className="text-subtle">v{result.version}</span>
          ) : null}
        </div>
        {blobId !== null ? (
          <BlobPreviewChip blobId={blobId} label={key || undefined} />
        ) : event.resultPreview ? (
          <pre className="arbor-thin-scroll m-0 max-h-36 overflow-auto rounded-sm bg-surface-subtle px-2 py-1 font-mono text-caption whitespace-pre-wrap text-muted-foreground">
            {event.resultPreview}
          </pre>
        ) : null}
      </div>
    );
  }

  if (event.toolName === "wait_external") {
    const reason =
      typeof args?.reason === "string"
        ? args.reason
        : typeof result?.reason === "string"
          ? result.reason
          : t("studio.cpuWaitExternalLabel");
    return (
      <div
        data-testid="semantic-cpu-wait-external-card"
        className="mt-1 mb-0.5 flex items-center gap-2 rounded-md border border-solid border-border/70 bg-surface-subtle/60 px-2.5 py-2 font-sans text-caption text-foreground"
      >
        <Icon name="activity" size={12} className="shrink-0 text-sky" />
        <Badge tone="sky">{t("studio.waitingExternalStatus")}</Badge>
        <span className="min-w-0 truncate text-muted-foreground">{reason}</span>
      </div>
    );
  }

  const slug = typeof args?.slug === "string" ? args.slug : undefined;
  const content =
    typeof result?.content === "string" ? result.content : event.resultPreview;
  return (
    <div
      data-testid="semantic-cpu-memory-read-card"
      className="mt-1 mb-0.5 flex flex-col gap-1.5 rounded-md border border-solid border-border/55 bg-surface-subtle/35 p-2 font-sans text-caption"
    >
      {slug !== undefined ? (
        <div className="flex items-center gap-1.5">
          <Badge tone="sky">{t("studio.inspectorTabMemory")}</Badge>
          <code className="font-mono text-foreground">{slug}.md</code>
        </div>
      ) : null}
      {content ? (
        <pre className="arbor-thin-scroll m-0 max-h-48 overflow-auto rounded-sm bg-surface-subtle px-2 py-1.5 font-mono text-caption whitespace-pre-wrap text-muted-foreground">
          {content}
        </pre>
      ) : null}
    </div>
  );
}
