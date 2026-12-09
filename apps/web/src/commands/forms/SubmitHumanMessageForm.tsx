/**
 * P14 `04` §2 + Batch 1 (Issue 210): conversation composer with `/` slash command
 * palette (`/compact`, `/clear`, `/plan`, `/ask`, `/status`, `/context`,
 * `/init`, `/review`, skills, custom `.arbor/commands/*.md`), `@` workspace
 * context mention chips, clipboard image/file paste, drag-and-drop upload,
 * per-workspace draft preservation, `↑`/`↓` prompt history recall, and
 * non-blocking queued follow-up messages.
 */
import type {
  ResolvedContextMentionBlock,
  WorkspaceContextMention,
  WorkspaceMentionCandidate,
} from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Resolver, useForm } from "react-hook-form";
import { estimateContextPercent } from "../../api/modelCatalog.js";
import { subscribeModelConfigured } from "../../api/modelConfigurationEvents.js";
import {
  resolveWorkspaceMentionsApi,
  runWorkspaceSessionAction,
} from "../../api/workspaceInteractions.js";
import { Field } from "../../components/Field.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { makeSubmitHumanMessageSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { uuidv7 } from "../uuid7.js";
import {
  ComposerActionButtons,
  ComposerContextBars,
  ComposerFloatingPopups,
  ComposerSubmissionDiagnostics,
  handleComposerKeyNavigation,
  resolveSlashCommandDispatch,
} from "./ComposerFloatingAccessories.js";
import {
  ComposerAttachmentChips,
  type ComposerAttachmentItem,
  ComposerMediaToolbar,
  type ReasoningEffortLevel,
} from "./ComposerMediaToolbar.js";
import {
  clearWorkspaceDraft,
  composeHumanMessageBody,
  getWorkspacePromptHistory,
  pushWorkspacePromptHistory,
  type QueuedComposerMessage,
  readWorkspaceDraft,
  readWorkspaceQueuedMessages,
  writeWorkspaceDraft,
  writeWorkspaceQueuedMessages,
} from "./composerDraftAndBody.js";
import { useComposerAttachments } from "./useComposerAttachments.js";
import {
  useComposerQueriesAndMentions,
  useResolvedContextWindow,
} from "./useComposerQueriesAndMentions.js";

export { composeHumanMessageBody };

type MessageValues = { bodyRef: string };

export interface ComposerStopAction {
  readonly onStop: () => void;
  readonly disabled?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly label: string;
  readonly title?: string | undefined;
  readonly srLabel?: string | undefined;
  readonly feedback?: ReactNode | undefined;
}

export interface ActiveWorkSteerTarget {
  readonly workId: string;
  readonly objective: string;
  readonly expectedWorkRevision: number;
  readonly activeExecutionPresent: boolean;
}

export function SubmitHumanMessageForm({
  actor,
  token,
  projectId,
  targetWorkspaceId,
  isResponseRunning = false,
  activeWorkSteerTarget,
  conversationCharCount = 0,
  contextWindowTokens,
  onOpenInspector,
  leadingToolbar,
  trailingToolbar,
  onOpenTranscript,
  onExportMarkdown,
  onOpenSearch,
  stopAction,
  onSubmitted,
  onMessageSubmitted,
}: {
  readonly actor: string;
  readonly token?: string | undefined;
  readonly projectId: string;
  readonly targetWorkspaceId: string;
  readonly isResponseRunning?: boolean | undefined;
  readonly activeWorkSteerTarget?: ActiveWorkSteerTarget | undefined;
  readonly conversationCharCount?: number | undefined;
  readonly contextWindowTokens?: number | undefined;
  readonly onOpenInspector?: (() => void) | undefined;
  readonly leadingToolbar?: ReactNode | undefined;
  readonly trailingToolbar?: ReactNode | undefined;
  readonly onOpenTranscript?: (() => void) | undefined;
  readonly onExportMarkdown?: (() => void) | undefined;
  readonly onOpenSearch?: (() => void) | undefined;
  readonly stopAction?: ComposerStopAction | undefined;
  readonly onSubmitted?: ((receipt: CommandReceiptView) => void) | undefined;
  readonly onMessageSubmitted?:
    | ((messageId: string, body: string) => void)
    | undefined;
}) {
  const { locale, t } = useI18n();
  const formElRef = useRef<HTMLFormElement | null>(null);
  const {
    attachments,
    setAttachments,
    isDragOver,
    uploadError,
    clearUploadError,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  } = useComposerAttachments(token);
  const hasAttachments = attachments.length > 0;
  const schema = useMemo(
    () => makeSubmitHumanMessageSchema(t, { allowEmptyBody: hasAttachments }),
    [t, hasAttachments],
  );
  const schemaRef = useRef(schema);
  schemaRef.current = schema;
  const queryClient = useQueryClient();
  const idsRef = useRef<{
    readonly targetWorkspaceId: string;
    readonly messageId: string;
    readonly bodyRef: string;
  } | null>(null);
  const submittedWorkspaceIdRef = useRef<string | null>(null);
  const { handleSubmit, setValue, watch, reset, formState, clearErrors } =
    useForm<MessageValues>({
      resolver: ((values, context, options) =>
        (zodResolver(schemaRef.current) as Resolver<MessageValues>)(
          values,
          context,
          options,
        )) as Resolver<MessageValues>,
      defaultValues: {
        bodyRef: readWorkspaceDraft(targetWorkspaceId),
      },
    });
  const bodyRef = watch("bodyRef");

  const resolvedContextWindow = useResolvedContextWindow(
    contextWindowTokens,
    token,
  );

  const {
    customizations,
    setCustomizations,
    selectedMentions,
    setSelectedMentions,
    mentionCandidates,
    setMentionCandidates,
    setSlashDismissedFor,
    ensureCustomizations,
    slashItems,
  } = useComposerQueriesAndMentions({
    bodyRef,
    targetWorkspaceId,
    token,
    locale,
  });

  const [commandBanner, setCommandBanner] = useState<string | null>(null);
  const [queuedMessages, setQueuedMessagesState] = useState<
    ReadonlyArray<QueuedComposerMessage>
  >(() => readWorkspaceQueuedMessages(targetWorkspaceId));
  const setQueuedMessages = useCallback(
    (
      updater:
        | ReadonlyArray<QueuedComposerMessage>
        | ((
            prev: ReadonlyArray<QueuedComposerMessage>,
          ) => ReadonlyArray<QueuedComposerMessage>),
    ) => {
      setQueuedMessagesState((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        writeWorkspaceQueuedMessages(targetWorkspaceId, next);
        return next;
      });
    },
    [targetWorkspaceId],
  );
  const [effort, setEffort] = useState<ReasoningEffortLevel>("medium");
  const [activeIndex, setActiveIndex] = useState(0);
  const [historyCursor, setHistoryCursor] = useState<number | null>(null);
  const [urgentSteer, setUrgentSteer] = useState(false);
  const lastSubmittedSteerSeverityRef = useRef<"Normal" | "Critical" | null>(
    null,
  );
  const savedDraftBeforeHistoryRef = useRef<string>("");

  // Restore saved draft and clear per-workspace transient composer state
  const prevWorkspaceRef = useRef<string>(targetWorkspaceId);
  useEffect(() => {
    if (prevWorkspaceRef.current === targetWorkspaceId) return;
    prevWorkspaceRef.current = targetWorkspaceId;
    idsRef.current = null;
    submittedWorkspaceIdRef.current = null;
    lastSubmittedSteerSeverityRef.current = null;
    const saved = readWorkspaceDraft(targetWorkspaceId);
    reset({ bodyRef: saved });
    setHistoryCursor(null);
    setQueuedMessagesState(readWorkspaceQueuedMessages(targetWorkspaceId));
    setSelectedMentions([]);
    setAttachments([]);
    clearUploadError();
    setCustomizations(null);
    setCommandBanner(null);
    setUrgentSteer(false);
  }, [
    clearUploadError,
    reset,
    setAttachments,
    setCustomizations,
    setSelectedMentions,
    targetWorkspaceId,
  ]);

  const updateBodyText = useCallback(
    (next: string, preserveHistoryCursor = false) => {
      setValue("bodyRef", next);
      writeWorkspaceDraft(targetWorkspaceId, next);
      if (!preserveHistoryCursor) {
        setHistoryCursor(null);
      }
    },
    [setValue, targetWorkspaceId],
  );

  const {
    state,
    isLocked,
    submit,
    retryPending,
    abandonAndUnlock,
    clearCommitted,
    reset: resetSubmission,
  } = useCommandSubmission({
    actor,
    token,
    onSubmitted: (receipt) => {
      const submitted = idsRef.current;
      if (submitted !== null) {
        onMessageSubmitted?.(submitted.messageId, submitted.bodyRef);
      }
      const steerSev = lastSubmittedSteerSeverityRef.current;
      lastSubmittedSteerSeverityRef.current = null;
      if (steerSev !== null && receipt.resolution === "Committed") {
        setCommandBanner(
          steerSev === "Critical"
            ? t("studio.composerSteerSentCritical")
            : t("studio.composerSteerSentNormal"),
        );
        setUrgentSteer(false);
      }
      const targetWs = submittedWorkspaceIdRef.current ?? targetWorkspaceId;
      submittedWorkspaceIdRef.current = null;
      idsRef.current = null;
      clearWorkspaceDraft(targetWs);
      setHistoryCursor(null);
      reset({ bodyRef: "" });
      setSelectedMentions([]);
      setAttachments([]);
      clearCommitted();
      void queryClient.invalidateQueries({ queryKey: ["view"] });
      onSubmitted?.(receipt);
    },
    onReleasePending: () => {
      idsRef.current = null;
      submittedWorkspaceIdRef.current = null;
      lastSubmittedSteerSeverityRef.current = null;
    },
  });

  useEffect(() => {
    return subscribeModelConfigured(() => {
      resetSubmission();
    });
  }, [resetSubmission]);

  useEffect(() => {
    const onPrefill = (event: Event): void => {
      const detail = (
        event as CustomEvent<{
          readonly workspaceId?: string;
          readonly text?: string;
          readonly append?: boolean;
        }>
      ).detail;
      if (detail === undefined || typeof detail.text !== "string") return;
      if (
        detail.workspaceId !== undefined &&
        detail.workspaceId !== targetWorkspaceId
      ) {
        return;
      }
      const nextValue =
        detail.append && bodyRef.trim().length > 0
          ? `${bodyRef}\n${detail.text}`
          : detail.text;
      updateBodyText(nextValue);
      clearErrors("bodyRef");
      queueMicrotask(() => {
        const textarea = formElRef.current?.querySelector("textarea");
        if (textarea) {
          textarea.focus();
          const len = textarea.value.length;
          textarea.setSelectionRange(len, len);
        }
      });
    };
    window.addEventListener("arbor:composer-prefill", onPrefill);
    return () =>
      window.removeEventListener("arbor:composer-prefill", onPrefill);
  }, [bodyRef, clearErrors, targetWorkspaceId, updateBodyText]);

  const runDirectSessionAction = useCallback(
    async (action: "compact" | "clear") => {
      setCommandBanner(null);
      const res = await runWorkspaceSessionAction(
        targetWorkspaceId,
        action,
        undefined,
        token,
      );
      if (res !== null) {
        const hintText =
          typeof res.focusHint === "string" && res.focusHint.trim().length > 0
            ? locale === "en"
              ? ` (focus: ${res.focusHint.trim()})`
              : `（焦点：${res.focusHint.trim()}）`
            : "";
        setCommandBanner(
          res.action === "clear"
            ? locale === "en"
              ? `Started fresh conversation epoch #${res.newEpoch} (durable audit history preserved).`
              : `已开启第 #${res.newEpoch} 轮新对话上下文（历史审计记录已保留）。`
            : locale === "en"
              ? `Compacted conversation to epoch #${res.newEpoch}${hintText}.`
              : `已将对话压缩至第 #${res.newEpoch} 轮${hintText}。`,
        );
      } else {
        setCommandBanner(
          action === "compact"
            ? locale === "en"
              ? "Context compaction failed."
              : "上下文压缩请求失败。"
            : locale === "en"
              ? "Session reset failed."
              : "会话重置请求失败。",
        );
      }
      void queryClient.invalidateQueries({ queryKey: ["view"] });
    },
    [locale, queryClient, targetWorkspaceId, token],
  );

  const submitFinalText = useCallback(
    async (
      rawText: string,
      overrides?: {
        readonly attachments?: ReadonlyArray<ComposerAttachmentItem>;
        readonly mentions?: ReadonlyArray<WorkspaceContextMention>;
      },
    ): Promise<void> => {
      const effectiveAttachments = overrides?.attachments ?? attachments;
      const effectiveMentions = overrides?.mentions ?? selectedMentions;
      let resolvedBlocks: ReadonlyArray<ResolvedContextMentionBlock> = [];
      if (effectiveMentions.length > 0) {
        try {
          resolvedBlocks = await resolveWorkspaceMentionsApi(
            targetWorkspaceId,
            effectiveMentions,
            token,
          );
        } catch {
          // Proceed with user message even if mention resolution fails
        }
      }
      const finalBody = composeHumanMessageBody({
        rawText,
        attachments: effectiveAttachments,
        resolvedBlocks,
      });
      if (activeWorkSteerTarget !== undefined) {
        const severity: "Normal" | "Critical" = urgentSteer
          ? "Critical"
          : "Normal";
        lastSubmittedSteerSeverityRef.current = severity;
        submittedWorkspaceIdRef.current = targetWorkspaceId;
        void submit("SteerWork", projectId, {
          workId: activeWorkSteerTarget.workId,
          workspaceId: targetWorkspaceId,
          steer: {
            severity,
            urgency: severity,
            operation: {
              kind: "DirectionGuidance",
              guidance: finalBody,
            },
          },
          expectedWorkRevision: activeWorkSteerTarget.expectedWorkRevision,
          provenance: { source: "HumanInput" },
          reasoningEffort: effort,
        });
        return;
      }
      lastSubmittedSteerSeverityRef.current = null;
      const ids =
        idsRef.current !== null &&
        idsRef.current.targetWorkspaceId === targetWorkspaceId
          ? idsRef.current
          : {
              targetWorkspaceId,
              messageId: `msg_${uuidv7()}`,
              bodyRef: finalBody,
            };
      idsRef.current = ids;
      submittedWorkspaceIdRef.current = targetWorkspaceId;
      void submit("SubmitHumanMessage", projectId, {
        messageId: ids.messageId,
        targetWorkspaceId,
        bodyRef: finalBody,
        reasoningEffort: effort,
      });
    },
    [
      activeWorkSteerTarget,
      attachments,
      effort,
      projectId,
      selectedMentions,
      submit,
      targetWorkspaceId,
      token,
      urgentSteer,
    ],
  );

  // Auto-drain next queued follow-up message once current response settles
  useEffect(() => {
    if (isResponseRunning || isLocked || queuedMessages.length === 0) return;
    const [next, ...rest] = queuedMessages;
    if (next === undefined) return;
    setQueuedMessages(rest);
    void submitFinalText(next.text, {
      attachments: next.attachments,
      mentions: next.mentions,
    });
  }, [
    isResponseRunning,
    isLocked,
    queuedMessages,
    setQueuedMessages,
    submitFinalText,
  ]);

  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit(async (values) => {
      setCommandBanner(null);
      const trimmed = values.bodyRef.trim();
      const shouldQueue =
        isResponseRunning &&
        !(activeWorkSteerTarget !== undefined && urgentSteer);
      pushWorkspacePromptHistory(targetWorkspaceId, values.bodyRef);
      if (trimmed.startsWith("/")) {
        const loaded = (await ensureCustomizations()) ?? customizations;
        const slashRes = await resolveSlashCommandDispatch({
          rawText: values.bodyRef,
          customizations: loaded,
          targetWorkspaceId,
          token,
          locale,
        });
        if (slashRes.kind === "banner") {
          clearWorkspaceDraft(targetWorkspaceId);
          reset({ bodyRef: "" });
          setCommandBanner(slashRes.message);
          if (slashRes.invalidate) {
            void queryClient.invalidateQueries({ queryKey: ["view"] });
            void queryClient.invalidateQueries({
              queryKey: ["workspace-permission-mode"],
            });
          }
          return;
        }
        if (shouldQueue) {
          setQueuedMessages((prev) => [
            ...prev,
            {
              id: uuidv7(),
              text: slashRes.text,
              attachments: [...attachments],
              mentions: [...selectedMentions],
            },
          ]);
          clearWorkspaceDraft(targetWorkspaceId);
          setAttachments([]);
          setSelectedMentions([]);
          reset({ bodyRef: "" });
          return;
        }
        await submitFinalText(slashRes.text);
        return;
      }

      if (shouldQueue) {
        setQueuedMessages((prev) => [
          ...prev,
          {
            id: uuidv7(),
            text: values.bodyRef,
            attachments: [...attachments],
            mentions: [...selectedMentions],
          },
        ]);
        clearWorkspaceDraft(targetWorkspaceId);
        setAttachments([]);
        setSelectedMentions([]);
        reset({ bodyRef: "" });
        return;
      }

      await submitFinalText(values.bodyRef);
    })();
  };

  const applySlashSelection = (name: string): void => {
    updateBodyText(`/${name} `);
    setActiveIndex(0);
  };

  const applyMentionSelection = (
    candidate: WorkspaceMentionCandidate,
  ): void => {
    const cleaned = bodyRef.replace(/(?:^|\s)@([^\s@]*)$/u, " ").trimStart();
    updateBodyText(cleaned);
    setSelectedMentions((prev) =>
      prev.some((m) => m.label === candidate.label)
        ? prev
        : [
            ...prev,
            {
              kind: candidate.kind,
              ...(candidate.path !== undefined ? { path: candidate.path } : {}),
              label: candidate.label,
            },
          ],
    );
    setMentionCandidates([]);
    setActiveIndex(0);
  };

  const canSendNow = bodyRef.trim().length > 0 || attachments.length > 0;

  return (
    <form
      ref={formElRef}
      className={cn(
        "arbor-command-form arbor-conversation-composer arbor-ui-ease relative",
        "flex flex-col gap-2 rounded-2xl border border-solid bg-card px-4 pt-3.5 pb-2.5 shadow-card transition-[border-color,box-shadow,background-color] focus-within:border-primary/55 focus-within:shadow-float focus-within:ring-2 focus-within:ring-primary/10 [&_.arbor-field-label]:sr-only [&_textarea]:min-h-11 [&_textarea]:max-h-40 [&_textarea]:resize-none [&_textarea]:overflow-y-auto [&_textarea]:border-0 [&_textarea]:bg-transparent [&_textarea]:px-0.5 [&_textarea]:py-0.5 [&_textarea]:leading-[1.6] [&_textarea]:[field-sizing:content] [&_textarea:focus-visible]:outline-none",
        isDragOver ? "border-primary bg-accent/35" : "border-border/80",
      )}
      onSubmit={doSubmit}
      onPaste={handlePaste}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <ComposerFloatingPopups
        isDragOver={isDragOver}
        slashItems={slashItems}
        mentionCandidates={mentionCandidates}
        activeIndex={activeIndex}
        onSelectSlash={applySlashSelection}
        onSelectMention={applyMentionSelection}
      />

      <ComposerContextBars
        selectedMentions={selectedMentions}
        onRemoveMention={(label) =>
          setSelectedMentions((prev) =>
            prev.filter((item) => item.label !== label),
          )
        }
        queuedMessages={queuedMessages}
        onRemoveQueued={(id) =>
          setQueuedMessages((prev) => prev.filter((item) => item.id !== id))
        }
        commandBanner={commandBanner}
        onDismissBanner={() => setCommandBanner(null)}
        activeWorkSteerTarget={activeWorkSteerTarget}
        urgentSteer={urgentSteer}
        onToggleUrgentSteer={() => setUrgentSteer((prev) => !prev)}
        onOpenInspector={onOpenInspector}
      />

      <ComposerAttachmentChips
        attachments={attachments}
        onRemoveAttachment={(ref) =>
          setAttachments((prev) => prev.filter((item) => item.ref !== ref))
        }
      />
      {uploadError !== null ? (
        <p role="alert" className="m-0 text-caption text-danger">
          {locale === "en"
            ? `Attachment upload failed: ${uploadError}`
            : `附件上传失败：${uploadError}`}
        </p>
      ) : null}

      <Field
        control="textarea"
        label={t("governance.forms.messageLabel")}
        disabled={isLocked}
        rows={2}
        placeholder={
          activeWorkSteerTarget !== undefined
            ? t("studio.composerSteerPlaceholder")
            : t("governance.forms.messagePlaceholder")
        }
        error={formState.errors.bodyRef?.message}
        value={bodyRef}
        onChange={(next) => {
          updateBodyText(next);
          clearErrors("bodyRef");
          clearCommitted();
          setSlashDismissedFor(null);
          setActiveIndex(0);
        }}
        onKeyDown={(event) =>
          handleComposerKeyNavigation(event, {
            bodyRef,
            slashItems,
            mentionCandidates,
            activeIndex,
            setActiveIndex,
            applySlashSelection,
            applyMentionSelection,
            onDismissPopups: () => {
              setMentionCandidates([]);
              setSlashDismissedFor(bodyRef);
            },
            history: getWorkspacePromptHistory(targetWorkspaceId),
            historyCursor,
            setHistoryCursor,
            getSavedDraft: () => savedDraftBeforeHistoryRef.current,
            setSavedDraft: (val) => {
              savedDraftBeforeHistoryRef.current = val;
            },
            updateBodyText,
            canSubmitOnEnter:
              !isLocked && !(stopAction !== undefined && !canSendNow),
            doSubmit,
          })
        }
      />
      <ComposerSubmissionDiagnostics
        state={state}
        onRetry={() => void retryPending()}
        onAbandon={() =>
          abandonAndUnlock(() => {
            void queryClient.invalidateQueries({
              queryKey: ["view", "transcript"],
            });
          })
        }
      />
      {stopAction?.feedback}
      <div
        className={cn(
          "arbor-composer-footer",
          "flex flex-wrap items-center justify-between gap-2 pt-1",
        )}
      >
        <ComposerMediaToolbar
          token={token}
          onAttach={(item) => {
            setAttachments((prev) => [...prev, item]);
            clearErrors("bodyRef");
            clearUploadError();
          }}
          effort={effort}
          onEffortChange={setEffort}
          onVoiceTranscript={(transcript) =>
            updateBodyText(bodyRef ? `${bodyRef} ${transcript}` : transcript)
          }
          modelSlot={leadingToolbar}
          onOpenTranscript={onOpenTranscript}
          onExportMarkdown={onExportMarkdown}
          onOpenSearch={onOpenSearch}
          onCompactContext={() => void runDirectSessionAction("compact")}
          onClearSession={() => void runDirectSessionAction("clear")}
          contextPercent={estimateContextPercent({
            conversationChars: conversationCharCount,
            draftChars: bodyRef.length,
            contextWindowTokens: resolvedContextWindow,
          })}
        />
        <ComposerActionButtons
          trailingToolbar={trailingToolbar}
          stopAction={stopAction}
          canSendNow={canSendNow}
          isLocked={isLocked}
          isSubmitting={state.phase === "submitting"}
          isResponseRunning={isResponseRunning}
        />
      </div>
    </form>
  );
}
