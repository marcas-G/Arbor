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
  WorkspaceCustomizationsResponse,
  WorkspaceMentionCandidate,
} from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Resolver, useForm } from "react-hook-form";
import type { HostModelsSnapshot } from "../../api/hostConfig.js";
import {
  estimateContextPercent,
  resolveModelContextWindow,
} from "../../api/modelCatalog.js";
import {
  readBootModelName,
  subscribeModelConfigured,
} from "../../api/modelConfigurationEvents.js";
import {
  fetchWorkspaceCustomizations,
  fetchWorkspaceMentions,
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
  uploadComposerAttachmentFile,
} from "./ComposerMediaToolbar.js";
import { buildComposerCommandCatalog } from "./slashCommandParser.js";

type MessageValues = { bodyRef: string };

const MAX_PROMPT_HISTORY = 30;
const MAX_COMPOSER_BODY_CHARS = 8192;
const DRAFT_STORAGE_PREFIX = "arbor.composer.draft.v1:";
const draftByWorkspace = new Map<string, string>();
const promptHistoryByWorkspace = new Map<string, ReadonlyArray<string>>();

function readWorkspaceDraft(workspaceId: string): string {
  if (typeof window !== "undefined") {
    try {
      const stored = window.localStorage.getItem(
        `${DRAFT_STORAGE_PREFIX}${workspaceId}`,
      );
      if (stored !== null) {
        draftByWorkspace.set(workspaceId, stored);
        return stored;
      }
      if (draftByWorkspace.has(workspaceId)) {
        // localStorage was cleared (e.g. between tests) -> drop stale map entry
        draftByWorkspace.delete(workspaceId);
      }
    } catch {
      // Ignore storage access errors in restricted environments
    }
  }
  return draftByWorkspace.get(workspaceId) ?? "";
}

function writeWorkspaceDraft(workspaceId: string, text: string): void {
  if (text.length > 0) {
    draftByWorkspace.set(workspaceId, text);
  } else {
    draftByWorkspace.delete(workspaceId);
  }
  if (typeof window !== "undefined") {
    try {
      const key = `${DRAFT_STORAGE_PREFIX}${workspaceId}`;
      if (text.length > 0) {
        window.localStorage.setItem(key, text);
      } else {
        window.localStorage.removeItem(key);
      }
    } catch {
      // Ignore storage quota/access errors
    }
  }
}

function clearWorkspaceDraft(workspaceId: string): void {
  writeWorkspaceDraft(workspaceId, "");
}

export function composeHumanMessageBody(input: {
  readonly rawText: string;
  readonly attachments: ReadonlyArray<ComposerAttachmentItem>;
  readonly resolvedBlocks: ReadonlyArray<ResolvedContextMentionBlock>;
  readonly maxLength?: number | undefined;
}): string {
  const maxLength = input.maxLength ?? MAX_COMPOSER_BODY_CHARS;
  const attachmentHeader =
    input.attachments.length > 0
      ? input.attachments
          .map(
            (att) =>
              `[Attachment ${att.filename} (${att.mediaType}, ${att.ref})]`,
          )
          .join("\n")
      : "";
  const userText = input.rawText;

  const baseParts = [
    ...(attachmentHeader.length > 0 ? [attachmentHeader] : []),
    ...(userText.length > 0 ? [userText] : []),
  ];
  const baseBody = baseParts.join("\n\n");
  if (input.resolvedBlocks.length === 0) {
    if (baseBody.length <= maxLength) return baseBody;
    if (attachmentHeader.length > 0 && userText.length > 0) {
      const remainingForPrompt = Math.max(
        0,
        maxLength - attachmentHeader.length - 2,
      );
      if (remainingForPrompt > 0) {
        return `${attachmentHeader}\n\n${userText.slice(0, remainingForPrompt)}`;
      }
    }
    return baseBody.slice(0, maxLength);
  }

  const separatorOverhead =
    (attachmentHeader.length > 0 ? 2 : 0) + (userText.length > 0 ? 2 : 0);
  const fixedLen =
    attachmentHeader.length + userText.length + separatorOverhead;
  const remainingForContext = maxLength - fixedLen;

  if (remainingForContext <= 0) {
    if (baseBody.length <= maxLength) return baseBody;
    if (attachmentHeader.length > 0 && userText.length > 0) {
      const remainingForPrompt = Math.max(
        0,
        maxLength - attachmentHeader.length - 2,
      );
      if (remainingForPrompt > 0) {
        return `${attachmentHeader}\n\n${userText.slice(0, remainingForPrompt)}`;
      }
    }
    return baseBody.slice(0, maxLength);
  }

  const formattedBlocks = input.resolvedBlocks.map(
    (block) => `[Context ${block.mention.label}]\n${block.content}`,
  );
  const fullContext = formattedBlocks.join("\n\n");
  let contextSection: string;
  if (fullContext.length <= remainingForContext) {
    contextSection = fullContext;
  } else {
    const fitted: string[] = [];
    let budget = remainingForContext;
    for (const block of input.resolvedBlocks) {
      const prefix = `[Context ${block.mention.label}]\n`;
      const sepCost = fitted.length > 0 ? 2 : 0;
      if (budget <= sepCost + prefix.length) {
        break;
      }
      const availableContent = budget - sepCost - prefix.length;
      if (block.content.length <= availableContent) {
        fitted.push(`${prefix}${block.content}`);
        budget -= sepCost + prefix.length + block.content.length;
      } else {
        const truncated =
          availableContent > 1
            ? `${block.content.slice(0, availableContent - 1)}…`
            : block.content.slice(0, availableContent);
        fitted.push(`${prefix}${truncated}`);
        break;
      }
    }
    contextSection = fitted.join("\n\n");
  }

  const allParts = [
    ...(attachmentHeader.length > 0 ? [attachmentHeader] : []),
    ...(contextSection.length > 0 ? [contextSection] : []),
    ...(userText.length > 0 ? [userText] : []),
  ];
  return allParts.join("\n\n").slice(0, maxLength);
}

function resolveContextWindowFromModels(
  hostModels: HostModelsSnapshot | undefined,
): number {
  if (hostModels?.ok === true) {
    if (hostModels.mode === "multi-model") {
      const active =
        hostModels.deployments.find((d) => d.isDefault) ??
        hostModels.deployments[0];
      if (active !== undefined) {
        return resolveModelContextWindow(
          active.model,
          active.protocol,
          active.contextWindow,
        );
      }
    } else if (hostModels.configured) {
      return resolveModelContextWindow(
        hostModels.activeModel,
        hostModels.protocol,
        hostModels.contextWindow,
      );
    }
  }
  return resolveModelContextWindow(readBootModelName());
}

function pushWorkspacePromptHistory(workspaceId: string, text: string): void {
  const clean = text.trim();
  if (clean.length === 0) return;
  const current = promptHistoryByWorkspace.get(workspaceId) ?? [];
  if (current[current.length - 1] === clean) return;
  const next = [...current, clean].slice(-MAX_PROMPT_HISTORY);
  promptHistoryByWorkspace.set(workspaceId, next);
}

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

const extractMentionToken = (text: string): string | null => {
  const match = /(?:^|\s)@([^\s@]*)$/u.exec(text);
  return match !== null ? (match[1] ?? "") : null;
};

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
  const schema = useMemo(() => makeSubmitHumanMessageSchema(t), [t]);
  const queryClient = useQueryClient();
  const idsRef = useRef<{
    readonly targetWorkspaceId: string;
    readonly messageId: string;
    readonly bodyRef: string;
  } | null>(null);
  const submittedWorkspaceIdRef = useRef<string | null>(null);
  const { handleSubmit, setValue, watch, reset, formState, clearErrors } =
    useForm<MessageValues>({
      resolver: zodResolver(schema) as Resolver<MessageValues>,
      defaultValues: {
        bodyRef: readWorkspaceDraft(targetWorkspaceId),
      },
    });
  const bodyRef = watch("bodyRef");

  const [modelCacheEpoch, setModelCacheEpoch] = useState(0);
  useEffect(() => {
    const unsubConfig = subscribeModelConfigured(() => {
      setModelCacheEpoch((n) => n + 1);
    });
    const unsubCache = queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey;
      if (key[0] === "host-config" && key[1] === "models") {
        setModelCacheEpoch((n) => n + 1);
      }
    });
    return () => {
      unsubConfig();
      unsubCache();
    };
  }, [queryClient]);

  const resolvedContextWindow = useMemo(() => {
    if (
      contextWindowTokens !== undefined &&
      Number.isFinite(contextWindowTokens) &&
      contextWindowTokens > 0
    ) {
      return contextWindowTokens;
    }
    void modelCacheEpoch;
    const cachedModels = queryClient.getQueryData<HostModelsSnapshot>([
      "host-config",
      "models",
      token ?? null,
    ]);
    return resolveContextWindowFromModels(cachedModels);
  }, [contextWindowTokens, modelCacheEpoch, queryClient, token]);

  const [customizations, setCustomizations] =
    useState<WorkspaceCustomizationsResponse | null>(null);
  const [selectedMentions, setSelectedMentions] = useState<
    WorkspaceContextMention[]
  >([]);
  const [mentionCandidates, setMentionCandidates] = useState<
    ReadonlyArray<WorkspaceMentionCandidate>
  >([]);
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(
    null,
  );
  const [commandBanner, setCommandBanner] = useState<string | null>(null);
  const [queuedMessages, setQueuedMessages] = useState<
    ReadonlyArray<{ readonly id: string; readonly text: string }>
  >([]);
  const [attachments, setAttachments] = useState<
    ReadonlyArray<ComposerAttachmentItem>
  >([]);
  const [effort, setEffort] = useState<ReasoningEffortLevel>("medium");
  const [activeIndex, setActiveIndex] = useState(0);
  const [isDragOver, setIsDragOver] = useState(false);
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
    setQueuedMessages([]);
    setSelectedMentions([]);
    setAttachments([]);
    setCustomizations(null);
    setCommandBanner(null);
    setUrgentSteer(false);
  }, [reset, targetWorkspaceId]);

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

  const slashQuery = useMemo(() => {
    if (slashDismissedFor === bodyRef) return null;
    const trimmed = bodyRef.trimStart();
    if (!trimmed.startsWith("/") || /\s/u.test(trimmed)) return null;
    return trimmed.slice(1).toLowerCase();
  }, [bodyRef, slashDismissedFor]);

  const mentionQuery = useMemo(
    () => (slashQuery === null ? extractMentionToken(bodyRef) : null),
    [bodyRef, slashQuery],
  );

  const ensureCustomizations =
    useCallback(async (): Promise<WorkspaceCustomizationsResponse | null> => {
      if (customizations !== null) return customizations;
      try {
        const loaded = await fetchWorkspaceCustomizations(
          targetWorkspaceId,
          token,
        );
        if (loaded !== null) setCustomizations(loaded);
        return loaded;
      } catch {
        return null;
      }
    }, [customizations, targetWorkspaceId, token]);

  useEffect(() => {
    if (slashQuery === null || customizations !== null) return;
    void ensureCustomizations();
  }, [slashQuery, customizations, ensureCustomizations]);

  useEffect(() => {
    if (mentionQuery === null) {
      setMentionCandidates([]);
      return;
    }
    const controller = new AbortController();
    void fetchWorkspaceMentions(
      targetWorkspaceId,
      mentionQuery,
      token,
      controller.signal,
    )
      .then((res) => {
        setMentionCandidates(res?.candidates ?? []);
      })
      .catch(() => {
        setMentionCandidates([]);
      });
    return () => controller.abort();
  }, [mentionQuery, targetWorkspaceId, token]);

  const slashItems = useMemo(() => {
    if (slashQuery === null) return [];
    const catalog = buildComposerCommandCatalog(
      customizations?.skills ?? [],
      customizations?.customCommands ?? [],
      locale,
    );
    return catalog.filter(
      (item) =>
        slashQuery.length === 0 ||
        item.name.toLowerCase().includes(slashQuery) ||
        item.description.toLowerCase().includes(slashQuery),
    );
  }, [slashQuery, customizations, locale]);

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
      setCommandBanner(
        res?.summary ??
          (action === "compact"
            ? locale === "en"
              ? "Context compaction failed."
              : "上下文压缩请求失败。"
            : locale === "en"
              ? "Session reset failed."
              : "会话重置请求失败。"),
      );
      void queryClient.invalidateQueries({ queryKey: ["view"] });
    },
    [locale, queryClient, targetWorkspaceId, token],
  );

  const attachFilesFromList = useCallback(
    async (files: ReadonlyArray<File>) => {
      for (const file of files) {
        const uploaded = await uploadComposerAttachmentFile(file, token);
        if (uploaded !== null) {
          setAttachments((prev) => [...prev, uploaded]);
        }
      }
    },
    [token],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLFormElement>) => {
      const items = Array.from(event.clipboardData?.items ?? []);
      const fileItems = items
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      if (fileItems.length === 0) return;
      event.preventDefault();
      void attachFilesFromList(fileItems);
    },
    [attachFilesFromList],
  );

  const handleDragOver = useCallback((event: DragEvent<HTMLFormElement>) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLFormElement>) => {
    if (
      event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    ) {
      return;
    }
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLFormElement>) => {
      setIsDragOver(false);
      const dropped = Array.from(event.dataTransfer?.files ?? []);
      if (dropped.length === 0) return;
      event.preventDefault();
      void attachFilesFromList(dropped);
    },
    [attachFilesFromList],
  );

  const submitFinalText = useCallback(
    async (rawText: string): Promise<void> => {
      let resolvedBlocks: ReadonlyArray<ResolvedContextMentionBlock> = [];
      if (selectedMentions.length > 0) {
        try {
          resolvedBlocks = await resolveWorkspaceMentionsApi(
            targetWorkspaceId,
            selectedMentions,
            token,
          );
        } catch {
          // Proceed with user message even if mention resolution fails
        }
      }
      const finalBody = composeHumanMessageBody({
        rawText,
        attachments,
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
    void submitFinalText(next.text);
  }, [isResponseRunning, isLocked, queuedMessages, submitFinalText]);

  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit(async (values) => {
      setCommandBanner(null);
      const trimmed = values.bodyRef.trim();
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
        if (isResponseRunning) {
          setQueuedMessages((prev) => [
            ...prev,
            { id: uuidv7(), text: slashRes.text },
          ]);
          clearWorkspaceDraft(targetWorkspaceId);
          reset({ bodyRef: "" });
          return;
        }
        await submitFinalText(slashRes.text);
        return;
      }

      if (isResponseRunning) {
        setQueuedMessages((prev) => [
          ...prev,
          { id: uuidv7(), text: values.bodyRef },
        ]);
        clearWorkspaceDraft(targetWorkspaceId);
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
            history: promptHistoryByWorkspace.get(targetWorkspaceId) ?? [],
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
          onAttach={(item) => setAttachments((prev) => [...prev, item])}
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
