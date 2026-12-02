/**
 * P14 `04` §2 + Batch 1 (Issue 210): conversation composer with `/` slash command
 * palette (`/compact`, `/clear`, `/plan`, `/ask`, `/status`, `/context`,
 * `/init`, `/review`, skills, custom `.arbor/commands/*.md`), `@` workspace
 * context mention chips, and non-blocking queued follow-up messages.
 */
import type {
  UploadedAttachmentDto,
  WorkspaceContextMention,
  WorkspaceCustomizationsResponse,
  WorkspaceMentionCandidate,
} from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Resolver, useForm } from "react-hook-form";
import {
  fetchWorkspaceCustomizations,
  fetchWorkspaceMentions,
  resolveWorkspaceMentionsApi,
  runWorkspaceSessionAction,
  switchWorkspacePermissionModeApi,
} from "../../api/workspaceInteractions.js";
import { Button } from "../../components/Button.js";
import { Field } from "../../components/Field.js";
import { Icon } from "../../components/Icon.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { makeSubmitHumanMessageSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { uuidv7 } from "../uuid7.js";
import {
  ComposerMediaToolbar,
  type ReasoningEffortLevel,
} from "./ComposerMediaToolbar.js";
import { FormFeedback } from "./FormFeedback.js";
import {
  buildComposerCommandCatalog,
  parseComposerSlashInput,
} from "./slashCommandParser.js";

type MessageValues = { bodyRef: string };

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
  onSubmitted,
  onMessageSubmitted,
}: {
  readonly actor: string;
  readonly token?: string | undefined;
  readonly projectId: string;
  readonly targetWorkspaceId: string;
  readonly isResponseRunning?: boolean | undefined;
  readonly onSubmitted?: ((receipt: CommandReceiptView) => void) | undefined;
  readonly onMessageSubmitted?:
    | ((messageId: string, body: string) => void)
    | undefined;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeSubmitHumanMessageSchema(t), [t]);
  const queryClient = useQueryClient();
  const idsRef = useRef<{
    readonly messageId: string;
    readonly bodyRef: string;
  } | null>(null);
  const { handleSubmit, setValue, watch, reset, formState, clearErrors } =
    useForm<MessageValues>({
      resolver: zodResolver(schema) as Resolver<MessageValues>,
      defaultValues: { bodyRef: "" },
    });
  const bodyRef = watch("bodyRef");

  const [customizations, setCustomizations] =
    useState<WorkspaceCustomizationsResponse | null>(null);
  const [selectedMentions, setSelectedMentions] = useState<
    WorkspaceContextMention[]
  >([]);
  const [mentionCandidates, setMentionCandidates] = useState<
    ReadonlyArray<WorkspaceMentionCandidate>
  >([]);
  const [commandBanner, setCommandBanner] = useState<string | null>(null);
  const [queuedMessages, setQueuedMessages] = useState<
    ReadonlyArray<{ readonly id: string; readonly text: string }>
  >([]);
  const [attachments, setAttachments] = useState<
    ReadonlyArray<UploadedAttachmentDto>
  >([]);
  const [effort, setEffort] = useState<ReasoningEffortLevel>("medium");
  const [activeIndex, setActiveIndex] = useState(0);

  const slashQuery = useMemo(() => {
    const trimmed = bodyRef.trimStart();
    if (!trimmed.startsWith("/") || /\s/u.test(trimmed)) return null;
    return trimmed.slice(1).toLowerCase();
  }, [bodyRef]);

  const mentionQuery = useMemo(
    () => (slashQuery === null ? extractMentionToken(bodyRef) : null),
    [bodyRef, slashQuery],
  );

  // Lazily fetch discovered skills/commands when user types `/` or runs inspect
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
    );
    return catalog.filter(
      (item) =>
        slashQuery.length === 0 ||
        item.name.toLowerCase().includes(slashQuery) ||
        item.description.toLowerCase().includes(slashQuery),
    );
  }, [slashQuery, customizations]);

  const {
    state,
    isLocked,
    submit,
    retryPending,
    abandonAndUnlock,
    clearCommitted,
  } = useCommandSubmission({
    actor,
    token,
    onSubmitted: (receipt) => {
      const submitted = idsRef.current;
      if (submitted !== null) {
        onMessageSubmitted?.(submitted.messageId, submitted.bodyRef);
      }
      idsRef.current = null;
      reset({ bodyRef: "" });
      setSelectedMentions([]);
      setAttachments([]);
      clearCommitted();
      void queryClient.invalidateQueries({ queryKey: ["view"] });
      onSubmitted?.(receipt);
    },
    onReleasePending: () => {
      idsRef.current = null;
    },
  });

  const submitFinalText = useCallback(
    async (rawText: string): Promise<void> => {
      let finalBody = rawText;
      if (attachments.length > 0) {
        const attachmentHeader = attachments
          .map(
            (att) =>
              `[Attachment ${att.filename} (${att.mediaType}, ${att.ref})]`,
          )
          .join("\n");
        finalBody = `${attachmentHeader}\n\n${finalBody}`.slice(0, 8192);
      }
      if (selectedMentions.length > 0) {
        try {
          const blocks = await resolveWorkspaceMentionsApi(
            targetWorkspaceId,
            selectedMentions,
            token,
          );
          if (blocks.length > 0) {
            const contextPrefix = blocks
              .map(
                (block) => `[Context ${block.mention.label}]\n${block.content}`,
              )
              .join("\n\n");
            finalBody = `${contextPrefix}\n\n${rawText}`.slice(0, 8192);
          }
        } catch {
          // Proceed with user message even if mention resolution fails
        }
      }
      const ids = idsRef.current ?? {
        messageId: `msg_${uuidv7()}`,
        bodyRef: finalBody,
      };
      idsRef.current = ids;
      void submit("SubmitHumanMessage", projectId, {
        messageId: ids.messageId,
        targetWorkspaceId,
        bodyRef: finalBody,
      });
    },
    [
      attachments,
      projectId,
      selectedMentions,
      submit,
      targetWorkspaceId,
      token,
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
      if (trimmed.startsWith("/")) {
        const loaded = (await ensureCustomizations()) ?? customizations;
        const intent = parseComposerSlashInput(
          values.bodyRef,
          loaded?.skills ?? [],
          loaded?.customCommands ?? [],
        );
        if (intent.kind === "session-action") {
          const res = await runWorkspaceSessionAction(
            targetWorkspaceId,
            intent.action,
            intent.focusHint,
            token,
          );
          reset({ bodyRef: "" });
          setCommandBanner(
            res?.summary ??
              (intent.action === "compact"
                ? "上下文压缩请求失败。"
                : "会话重置请求失败。"),
          );
          void queryClient.invalidateQueries({ queryKey: ["view"] });
          return;
        }
        if (intent.kind === "permission-mode") {
          const ok = await switchWorkspacePermissionModeApi(
            targetWorkspaceId,
            intent.mode,
            token,
          );
          reset({ bodyRef: "" });
          setCommandBanner(
            ok
              ? `已切换工作区权限模式为 ${intent.mode}。`
              : `切换为 ${intent.mode} 未生效，请检查权限上限或通过顶栏开关操作。`,
          );
          void queryClient.invalidateQueries({ queryKey: ["view"] });
          return;
        }
        if (intent.kind === "inspect") {
          const inst =
            loaded?.projectInstructions.map((i) => i.relativePath).join(", ") ||
            "无";
          const sk =
            loaded?.skills.map((s) => `/${s.skillId}`).join(", ") || "无";
          const cmds =
            loaded?.customCommands.map((c) => `/${c.name}`).join(", ") || "无";
          reset({ bodyRef: "" });
          setCommandBanner(
            `[${intent.topic}] 项目规则: ${inst} · 可用技能: ${sk} · 自定义命令: ${cmds}`,
          );
          return;
        }
        if (intent.kind === "expanded") {
          if (isResponseRunning) {
            setQueuedMessages((prev) => [
              ...prev,
              { id: uuidv7(), text: intent.text },
            ]);
            reset({ bodyRef: "" });
            return;
          }
          await submitFinalText(intent.text);
          return;
        }
      }

      if (isResponseRunning) {
        setQueuedMessages((prev) => [
          ...prev,
          { id: uuidv7(), text: values.bodyRef },
        ]);
        reset({ bodyRef: "" });
        return;
      }

      await submitFinalText(values.bodyRef);
    })();
  };

  const applySlashSelection = (name: string): void => {
    setValue("bodyRef", `/${name} `);
    setActiveIndex(0);
  };

  const applyMentionSelection = (
    candidate: WorkspaceMentionCandidate,
  ): void => {
    const cleaned = bodyRef.replace(/(?:^|\s)@([^\s@]*)$/u, " ").trimStart();
    setValue("bodyRef", cleaned);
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

  return (
    <form
      className={cn(
        "arbor-command-form arbor-conversation-composer relative",
        "flex flex-col gap-1.5 rounded-md border border-solid border-border bg-card p-2 transition-colors focus-within:border-primary/70 [&_.arbor-field-label]:sr-only [&_textarea]:min-h-[52px] [&_textarea]:resize-none [&_textarea]:border-0 [&_textarea]:bg-transparent [&_textarea]:px-1.5 [&_textarea]:py-1 [&_textarea]:leading-[1.55] [&_textarea:focus-visible]:outline-none",
      )}
      onSubmit={doSubmit}
    >
      {slashItems.length > 0 ? (
        <div
          role="listbox"
          aria-label="Slash Commands"
          className="absolute right-0 bottom-full left-0 z-20 mb-1 max-h-56 overflow-y-auto rounded-md border border-solid border-border bg-card p-1 shadow-float"
        >
          {slashItems.map((item, idx) => (
            <button
              key={`${item.kind}-${item.name}`}
              type="button"
              role="option"
              aria-selected={idx === activeIndex}
              onClick={() => applySlashSelection(item.name)}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-2 rounded border-0 px-2.5 py-1.5 text-left text-caption",
                idx === activeIndex
                  ? "bg-accent text-foreground"
                  : "bg-transparent text-muted-foreground hover:bg-surface-subtle",
              )}
            >
              <span className="font-mono font-semibold text-foreground">
                /{item.name}
              </span>
              <span className="truncate text-subtle">{item.description}</span>
            </button>
          ))}
        </div>
      ) : null}

      {mentionCandidates.length > 0 ? (
        <div
          role="listbox"
          aria-label="Workspace Mentions"
          className="absolute right-0 bottom-full left-0 z-20 mb-1 max-h-56 overflow-y-auto rounded-md border border-solid border-border bg-card p-1 shadow-float"
        >
          {mentionCandidates.map((candidate, idx) => (
            <button
              key={candidate.label}
              type="button"
              role="option"
              aria-selected={idx === activeIndex}
              onClick={() => applyMentionSelection(candidate)}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-2 rounded border-0 px-2.5 py-1.5 text-left text-caption",
                idx === activeIndex
                  ? "bg-accent text-foreground"
                  : "bg-transparent text-muted-foreground hover:bg-surface-subtle",
              )}
            >
              <span className="font-mono text-foreground">
                {candidate.label}
              </span>
              <span className="font-mono text-subtle">{candidate.kind}</span>
            </button>
          ))}
        </div>
      ) : null}

      {selectedMentions.length > 0 ? (
        <div className="flex flex-wrap gap-1 px-1">
          {selectedMentions.map((mention) => (
            <span
              key={mention.label}
              className="inline-flex items-center gap-1 rounded border border-solid border-border bg-surface-subtle px-2 py-0.5 font-mono text-caption text-foreground"
            >
              {mention.label}
              <button
                type="button"
                aria-label={`Remove ${mention.label}`}
                onClick={() =>
                  setSelectedMentions((prev) =>
                    prev.filter((item) => item.label !== mention.label),
                  )
                }
                className="cursor-pointer border-0 bg-transparent p-0 text-subtle hover:text-foreground"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {queuedMessages.length > 0 ? (
        <div className="flex flex-col gap-1 rounded border border-solid border-border/70 bg-surface-subtle/60 px-2.5 py-1.5 text-caption">
          <span className="font-mono text-subtle">
            已排队续发 / Queued ({queuedMessages.length})
          </span>
          {queuedMessages.map((msg) => (
            <div
              key={msg.id}
              className="flex items-center justify-between gap-2 text-foreground"
            >
              <span className="truncate">{msg.text}</span>
              <button
                type="button"
                onClick={() =>
                  setQueuedMessages((prev) =>
                    prev.filter((item) => item.id !== msg.id),
                  )
                }
                className="cursor-pointer border-0 bg-transparent text-caption text-subtle hover:text-destructive"
              >
                取消
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {commandBanner !== null ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded border border-solid border-primary/40 bg-surface-subtle px-2.5 py-1.5 text-caption text-foreground"
        >
          <span>{commandBanner}</span>
          <button
            type="button"
            onClick={() => setCommandBanner(null)}
            className="cursor-pointer border-0 bg-transparent text-subtle hover:text-foreground"
          >
            ×
          </button>
        </div>
      ) : null}

      <ComposerMediaToolbar
        token={token}
        attachments={attachments}
        onAttach={(item) => setAttachments((prev) => [...prev, item])}
        onRemoveAttachment={(ref) =>
          setAttachments((prev) => prev.filter((item) => item.ref !== ref))
        }
        effort={effort}
        onEffortChange={setEffort}
        onVoiceTranscript={(transcript) =>
          setValue("bodyRef", bodyRef ? `${bodyRef} ${transcript}` : transcript)
        }
        contextPercent={Math.min(
          100,
          Math.round((bodyRef.length / 8192) * 100),
        )}
      />

      <Field
        control="textarea"
        label={t("governance.forms.messageLabel")}
        disabled={isLocked}
        rows={2}
        placeholder={t("governance.forms.messagePlaceholder")}
        error={formState.errors.bodyRef?.message}
        value={bodyRef}
        onChange={(next) => {
          setValue("bodyRef", next);
          clearErrors("bodyRef");
          clearCommitted();
          setActiveIndex(0);
        }}
        onKeyDown={(event) => {
          const activeList =
            slashItems.length > 0 ? slashItems : mentionCandidates;
          if (activeList.length > 0) {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setActiveIndex((prev) => (prev + 1) % activeList.length);
              return;
            }
            if (event.key === "ArrowUp") {
              event.preventDefault();
              setActiveIndex(
                (prev) => (prev - 1 + activeList.length) % activeList.length,
              );
              return;
            }
            if (event.key === "Tab") {
              event.preventDefault();
              if (slashItems.length > 0) {
                const chosen = slashItems[activeIndex];
                if (chosen !== undefined) applySlashSelection(chosen.name);
              } else {
                const chosen = mentionCandidates[activeIndex];
                if (chosen !== undefined) applyMentionSelection(chosen);
              }
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setMentionCandidates([]);
              return;
            }
          }
          if (
            !isLocked &&
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            event.nativeEvent.keyCode !== 229
          ) {
            event.preventDefault();
            doSubmit();
          }
        }}
      />
      <FormFeedback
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
      <div
        className={cn(
          "arbor-composer-footer",
          "flex items-center justify-between gap-ui-2 border-0 border-t border-solid border-border/60 px-1.5 pt-1.5",
        )}
      >
        <span
          className={cn(
            "arbor-composer-hint",
            "font-mono text-caption text-subtle",
          )}
        >
          {t("governance.forms.messageHint")} · / 命令 · @ 引用
        </span>
        <Button
          type="submit"
          variant="primary"
          disabled={isLocked || bodyRef.trim().length === 0}
        >
          <Icon name="send" size={14} />
          {isResponseRunning
            ? "排队发送 / Queue"
            : t("governance.forms.messageSubmit")}
        </Button>
      </div>
    </form>
  );
}
