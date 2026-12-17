import type {
  ReasoningEffort,
  UploadedAttachmentDto,
} from "@arbor/api-contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { uploadWorkspaceAttachment } from "../../api/workspaceFilesFinops.js";
import { Icon } from "../../components/Icon.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "../../components/ui/dialog.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import { cn } from "../../lib/utils.js";

export type ReasoningEffortLevel = ReasoningEffort;

export interface ComposerAttachmentItem extends UploadedAttachmentDto {
  readonly previewDataUrl?: string;
}

const EFFORT_LEVELS: ReadonlyArray<ReasoningEffortLevel> = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
];

function effortLabel(level: ReasoningEffortLevel, t: TranslateFn): string {
  switch (level) {
    case "none":
      return t("studio.composerEffortNone");
    case "low":
      return t("studio.composerEffortLow");
    case "medium":
      return t("studio.composerEffortStandard");
    case "high":
      return t("studio.composerEffortHigh");
    case "xhigh":
      return t("studio.composerEffortMax");
  }
}

function encodeBytesBase64(bytes: Uint8Array): string {
  const chunkSize = 8192;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

export async function uploadComposerAttachmentFile(
  file: File,
  token: string | null | undefined,
): Promise<ComposerAttachmentItem | null> {
  try {
    const arrayBuf = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuf);
    const base64Data = encodeBytesBase64(bytes);
    const mediaType = file.type || "text/plain";
    const filename =
      file.name && file.name.trim().length > 0
        ? file.name
        : `screenshot-${Date.now()}.png`;
    const uploaded = await uploadWorkspaceAttachment(
      {
        filename,
        mediaType,
        base64Data,
      },
      token,
    );
    if (uploaded === null) return null;
    const isImage = mediaType.startsWith("image/");
    return {
      ...uploaded,
      ...(isImage
        ? { previewDataUrl: `data:${mediaType};base64,${base64Data}` }
        : {}),
    };
  } catch {
    return null;
  }
}

export function ComposerAttachmentChips({
  attachments,
  onRemoveAttachment,
}: {
  readonly attachments: ReadonlyArray<ComposerAttachmentItem>;
  readonly onRemoveAttachment: (ref: string) => void;
}) {
  const { t } = useI18n();
  const [previewItem, setPreviewItem] = useState<ComposerAttachmentItem | null>(
    null,
  );
  if (attachments.length === 0) return null;
  return (
    <>
      <div className="flex flex-wrap gap-1.5 px-0.5 pb-1">
        {attachments.map((att) => (
          <span
            key={att.ref}
            className="inline-flex items-center gap-2 rounded-lg border border-solid border-border/75 bg-surface-subtle px-2 py-1 font-sans text-caption text-foreground"
          >
            {att.previewDataUrl ? (
              <button
                type="button"
                aria-label={t("studio.composerPreviewAttachment", {
                  filename: att.filename,
                })}
                title={t("studio.composerPreviewAttachment", {
                  filename: att.filename,
                })}
                onClick={() => setPreviewItem(att)}
                className="cursor-pointer rounded border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-ring"
              >
                <img
                  src={att.previewDataUrl}
                  alt={att.filename}
                  className="size-7 shrink-0 rounded object-cover"
                />
              </button>
            ) : (
              <Icon
                name="paperclip"
                size={12}
                className="shrink-0 text-subtle"
              />
            )}
            <span className="max-w-44 truncate">{att.filename}</span>
            <span className="font-mono text-subtle tabular-nums">
              {Math.max(1, Math.ceil(att.byteSize / 1024))} KB
            </span>
            <button
              type="button"
              aria-label={`Remove ${att.filename}`}
              onClick={() => onRemoveAttachment(att.ref)}
              className="grid size-4 cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-subtle hover:text-foreground"
            >
              <Icon name="close" size={11} />
            </button>
          </span>
        ))}
      </div>
      <Dialog
        open={previewItem !== null}
        onOpenChange={(next) => {
          if (!next) setPreviewItem(null);
        }}
      >
        <DialogPortal>
          <DialogOverlay className="arbor-scrim fixed inset-0 z-[1060] backdrop-blur-[2px]" />
          <DialogContent
            aria-describedby={undefined}
            className="fixed top-1/2 left-1/2 z-[1061] flex max-h-[86vh] max-w-[min(46rem,calc(100%-2rem))] -translate-1/2 flex-col gap-3 rounded-lg border border-solid border-border/75 bg-card p-4 text-foreground shadow-float focus:outline-none"
          >
            <div className="flex items-center justify-between gap-3">
              <DialogTitle className="m-0 truncate font-sans text-small font-semibold text-foreground">
                {previewItem?.filename ?? ""}
              </DialogTitle>
              <DialogClose asChild>
                <button
                  type="button"
                  aria-label={t("shell.sheet.close")}
                  className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md border border-solid border-border/75 bg-card text-subtle hover:text-foreground"
                >
                  <Icon name="close" size={13} />
                </button>
              </DialogClose>
            </div>
            {previewItem?.previewDataUrl ? (
              <img
                src={previewItem.previewDataUrl}
                alt={previewItem.filename}
                className="max-h-[68vh] max-w-full rounded object-contain"
              />
            ) : null}
            {previewItem !== null ? (
              <span className="font-mono text-caption text-muted-foreground tabular-nums">
                {previewItem.mediaType} ·{" "}
                {Math.max(1, Math.ceil(previewItem.byteSize / 1024))} KB
              </span>
            ) : null}
          </DialogContent>
        </DialogPortal>
      </Dialog>
    </>
  );
}

export function ComposerMediaToolbar({
  token,
  onAttach,
  onAttachFiles,
  effort,
  onEffortChange,
  onVoiceTranscript,
  modelSlot,
  onOpenTranscript,
  onExportMarkdown,
  onCompactContext,
  onClearSession,
  onOpenSearch,
  contextPercent,
}: {
  readonly token?: string | null | undefined;
  readonly attachments?: ReadonlyArray<ComposerAttachmentItem> | undefined;
  readonly onAttach: (item: ComposerAttachmentItem) => void;
  readonly onAttachFiles?:
    | ((files: ReadonlyArray<File>) => Promise<void>)
    | undefined;
  readonly onRemoveAttachment?: ((ref: string) => void) | undefined;
  readonly effort: ReasoningEffortLevel;
  readonly onEffortChange: (next: ReasoningEffortLevel) => void;
  readonly onVoiceTranscript: (text: string) => void;
  readonly modelSlot?: ReactNode | undefined;
  readonly onOpenTranscript?: (() => void) | undefined;
  readonly onExportMarkdown?: (() => void) | undefined;
  readonly onCompactContext?: (() => void) | undefined;
  readonly onClearSession?: (() => void) | undefined;
  readonly onOpenSearch?: (() => void) | undefined;
  readonly contextPercent?: number | undefined;
}) {
  const { locale, t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const recognizerRef = useRef<{
    stop: () => void;
    abort?: () => void;
  } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [listening, setListening] = useState(false);

  const rawSpeechCtor: unknown =
    typeof window !== "undefined"
      ? (Reflect.get(window, "SpeechRecognition") ??
        Reflect.get(window, "webkitSpeechRecognition"))
      : undefined;
  const voiceSupported = typeof rawSpeechCtor === "function";

  useEffect(
    () => () => {
      recognizerRef.current?.abort?.();
      recognizerRef.current = null;
    },
    [],
  );

  const handleFiles = async (files: FileList | ReadonlyArray<File>) => {
    setUploading(true);
    try {
      const list = Array.from(files);
      if (onAttachFiles !== undefined) {
        await onAttachFiles(list);
        return;
      }
      for (const file of list) {
        const uploaded = await uploadComposerAttachmentFile(file, token);
        if (uploaded !== null) onAttach(uploaded);
      }
    } catch {
      // Attachment helper returns null on network failures; keep UI responsive.
    } finally {
      setUploading(false);
    }
  };

  const toggleVoice = (): void => {
    if (recognizerRef.current !== null && listening) {
      recognizerRef.current.stop();
      return;
    }
    if (!voiceSupported) return;
    const Ctor = rawSpeechCtor as new () => {
      lang: string;
      onresult: (event: {
        results: ArrayLike<ArrayLike<{ transcript: string }>>;
      }) => void;
      onerror: () => void;
      onend: () => void;
      start: () => void;
      stop: () => void;
      abort?: () => void;
    };
    const rec = new Ctor();
    rec.lang = locale === "en" ? "en-US" : "zh-CN";
    recognizerRef.current = rec;
    setListening(true);
    rec.onresult = (event) => {
      const text = event.results[0]?.[0]?.transcript ?? "";
      if (text.trim().length > 0) onVoiceTranscript(text.trim());
    };
    rec.onerror = () => {
      recognizerRef.current = null;
      setListening(false);
    };
    rec.onend = () => {
      recognizerRef.current = null;
      setListening(false);
    };
    try {
      rec.start();
    } catch {
      recognizerRef.current = null;
      setListening(false);
    }
  };

  const roundedContext =
    contextPercent !== undefined
      ? Math.min(100, Math.max(0, Math.round(contextPercent)))
      : 0;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 max-sm:flex-1 max-sm:flex-nowrap max-sm:gap-1">
      <input
        ref={inputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,.txt,.md,.json,.csv,.ts,.tsx,.js,.py,.sh,.yaml,.yml,.sql"
        className="hidden"
        onChange={(e) => {
          if (e.target.files !== null && e.target.files.length > 0) {
            void handleFiles(e.target.files);
          }
          e.target.value = "";
        }}
      />

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            disabled={uploading}
            aria-label={t("studio.composerAddContext")}
            title={t("studio.composerAddContext")}
            className={cn(
              "arbor-ui-ease inline-flex size-7.5 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-solid border-border/80 bg-surface-subtle text-muted-foreground hover:border-border-strong hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50 max-sm:size-7",
              listening && "border-primary bg-accent text-primary",
            )}
          >
            <Icon
              name={uploading ? "loader" : listening ? "mic" : "plus"}
              size={14}
              className={uploading ? "motion-safe:animate-spin" : undefined}
            />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="start"
          className="w-56 rounded-lg border-border/75 p-1 shadow-float"
        >
          <DropdownMenuItem
            disabled={uploading}
            onSelect={() => inputRef.current?.click()}
            className="gap-2.5"
          >
            <Icon
              name="paperclip"
              size={14}
              className="shrink-0 text-muted-foreground"
            />
            <span>
              {uploading
                ? t("studio.composerUploading")
                : t("studio.composerAttachFile")}
            </span>
          </DropdownMenuItem>
          {voiceSupported ? (
            <DropdownMenuItem onSelect={toggleVoice} className="gap-2.5">
              <Icon
                name="mic"
                size={14}
                className="shrink-0 text-muted-foreground"
              />
              <span>
                {listening
                  ? t("studio.composerListening")
                  : t("studio.composerVoiceInput")}
              </span>
            </DropdownMenuItem>
          ) : null}
          {onOpenSearch !== undefined ||
          onCompactContext !== undefined ||
          onClearSession !== undefined ? (
            <DropdownMenuSeparator />
          ) : null}
          {onOpenSearch !== undefined ? (
            <DropdownMenuItem onSelect={onOpenSearch} className="gap-2.5">
              <Icon
                name="command"
                size={14}
                className="shrink-0 text-muted-foreground"
              />
              <span>{t("studio.composerSearchMessages")}</span>
            </DropdownMenuItem>
          ) : null}
          {onCompactContext !== undefined ? (
            <DropdownMenuItem onSelect={onCompactContext} className="gap-2.5">
              <Icon
                name="layers"
                size={14}
                className="shrink-0 text-muted-foreground"
              />
              <span>{t("studio.composerCompactContext")}</span>
            </DropdownMenuItem>
          ) : null}
          {onClearSession !== undefined ? (
            <DropdownMenuItem onSelect={onClearSession} className="gap-2.5">
              <Icon
                name="reset"
                size={14}
                className="shrink-0 text-muted-foreground"
              />
              <span>{t("studio.composerClearSession")}</span>
            </DropdownMenuItem>
          ) : null}
          {onOpenTranscript !== undefined || onExportMarkdown !== undefined ? (
            <DropdownMenuSeparator />
          ) : null}
          {onOpenTranscript !== undefined ? (
            <DropdownMenuItem onSelect={onOpenTranscript} className="gap-2.5">
              <Icon
                name="activity"
                size={14}
                className="shrink-0 text-muted-foreground"
              />
              <span>{t("studio.composerExecutionLog")}</span>
            </DropdownMenuItem>
          ) : null}
          {onExportMarkdown !== undefined ? (
            <DropdownMenuItem onSelect={onExportMarkdown} className="gap-2.5">
              <Icon
                name="download"
                size={14}
                className="shrink-0 text-muted-foreground"
              />
              <span>{t("studio.composerExportMarkdown")}</span>
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      {modelSlot}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Reasoning effort"
            className="arbor-ui-ease inline-flex h-7.5 min-h-7.5 shrink-0 cursor-pointer items-center gap-1 rounded-lg border-0 bg-transparent px-2.5 py-0 font-sans text-small text-muted-foreground hover:bg-surface-subtle hover:text-foreground data-[state=open]:bg-surface-subtle data-[state=open]:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-sm:px-1"
          >
            <span>
              <span className="max-sm:hidden">
                {t("studio.composerThinking")} ·{" "}
              </span>
              {effortLabel(effort, t)}
            </span>
            <Icon
              name="chevron-down"
              size={12}
              className="shrink-0 opacity-65"
            />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="start"
          className="w-40 rounded-lg border-border/75 p-1 shadow-float"
        >
          {EFFORT_LEVELS.map((level) => {
            const active = effort === level;
            return (
              <DropdownMenuItem
                key={level}
                onSelect={() => onEffortChange(level)}
                className="flex items-center justify-between gap-2"
              >
                <span>{effortLabel(level, t)}</span>
                {active ? (
                  <Icon
                    name="check"
                    size={13}
                    className="shrink-0 text-primary"
                  />
                ) : null}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>

      {roundedContext >= 5 ? (
        <span className="px-1 font-sans text-caption text-subtle tabular-nums max-sm:hidden">
          {t("studio.composerContextUsed", { percent: roundedContext })}
        </span>
      ) : null}
    </div>
  );
}
