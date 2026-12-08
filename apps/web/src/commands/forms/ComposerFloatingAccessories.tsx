import type {
  WorkspaceContextMention,
  WorkspaceCustomizationsResponse,
  WorkspaceMentionCandidate,
} from "@arbor/api-contracts";
import type { KeyboardEvent, ReactNode } from "react";
import { requestModelSetupDialog } from "../../api/modelConfigurationEvents.js";
import {
  runWorkspaceSessionAction,
  switchWorkspacePermissionModeApi,
} from "../../api/workspaceInteractions.js";
import { Button } from "../../components/Button.js";
import { Icon } from "../../components/Icon.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import type { useCommandSubmission } from "../useCommandSubmission.js";
import { FormFeedback } from "./FormFeedback.js";
import type {
  ActiveWorkSteerTarget,
  ComposerStopAction,
} from "./SubmitHumanMessageForm.js";
import {
  type buildComposerCommandCatalog,
  parseComposerSlashInput,
} from "./slashCommandParser.js";

type SubmissionState = ReturnType<typeof useCommandSubmission>["state"];
type ComposerSlashCatalogEntry = ReturnType<
  typeof buildComposerCommandCatalog
>[number];

export async function resolveSlashCommandDispatch(input: {
  readonly rawText: string;
  readonly customizations: WorkspaceCustomizationsResponse | null;
  readonly targetWorkspaceId: string;
  readonly token: string | undefined;
  readonly locale: string;
}): Promise<
  | {
      readonly kind: "banner";
      readonly message: string;
      readonly invalidate: boolean;
    }
  | { readonly kind: "send"; readonly text: string }
> {
  const intent = parseComposerSlashInput(
    input.rawText,
    input.customizations?.skills ?? [],
    input.customizations?.customCommands ?? [],
  );
  if (intent.kind === "session-action") {
    const res = await runWorkspaceSessionAction(
      input.targetWorkspaceId,
      intent.action,
      intent.focusHint,
      input.token,
    );
    if (res !== null) {
      const hintText =
        typeof res.focusHint === "string" && res.focusHint.trim().length > 0
          ? input.locale === "en"
            ? ` (focus: ${res.focusHint.trim()})`
            : `（焦点：${res.focusHint.trim()}）`
          : "";
      const localized =
        res.action === "clear"
          ? input.locale === "en"
            ? `Started fresh conversation epoch #${res.newEpoch} (durable audit history preserved).`
            : `已开启第 #${res.newEpoch} 轮新对话上下文（历史审计记录已保留）。`
          : input.locale === "en"
            ? `Compacted conversation to epoch #${res.newEpoch}${hintText}.`
            : `已将对话压缩至第 #${res.newEpoch} 轮${hintText}。`;
      return {
        kind: "banner",
        invalidate: true,
        message: localized,
      };
    }
    return {
      kind: "banner",
      invalidate: true,
      message:
        intent.action === "compact"
          ? input.locale === "en"
            ? "Context compaction failed."
            : "上下文压缩请求失败。"
          : input.locale === "en"
            ? "Session reset failed."
            : "会话重置请求失败。",
    };
  }
  if (intent.kind === "permission-mode") {
    const ok = await switchWorkspacePermissionModeApi(
      input.targetWorkspaceId,
      intent.mode,
      input.token,
    );
    return {
      kind: "banner",
      invalidate: true,
      message: ok
        ? input.locale === "en"
          ? `Switched workspace permission mode to ${intent.mode}.`
          : `已切换工作区权限模式为 ${intent.mode}。`
        : input.locale === "en"
          ? `Could not switch to ${intent.mode}. Check the workspace permission ceiling.`
          : `切换为 ${intent.mode} 未生效，请检查权限上限。`,
    };
  }
  if (intent.kind === "inspect") {
    const noneWord = input.locale === "en" ? "none" : "无";
    const inst =
      input.customizations?.projectInstructions
        .map((i) => i.relativePath)
        .join(", ") || noneWord;
    const sk =
      input.customizations?.skills.map((s) => `/${s.skillId}`).join(", ") ||
      noneWord;
    const cmds =
      input.customizations?.customCommands
        .map((c) => `/${c.name}`)
        .join(", ") || noneWord;
    return {
      kind: "banner",
      invalidate: false,
      message:
        input.locale === "en"
          ? `[${intent.topic}] Rules: ${inst} · Skills: ${sk} · Commands: ${cmds}`
          : `[${intent.topic}] 项目规则: ${inst} · 可用技能: ${sk} · 自定义命令: ${cmds}`,
    };
  }
  if (intent.kind === "expanded") {
    return { kind: "send", text: intent.text };
  }
  return { kind: "send", text: input.rawText };
}

export function handleComposerKeyNavigation(
  event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ctx: {
    readonly bodyRef: string;
    readonly slashItems: ReadonlyArray<ComposerSlashCatalogEntry>;
    readonly mentionCandidates: ReadonlyArray<WorkspaceMentionCandidate>;
    readonly activeIndex: number;
    readonly setActiveIndex: (updater: (prev: number) => number) => void;
    readonly applySlashSelection: (name: string) => void;
    readonly applyMentionSelection: (
      candidate: WorkspaceMentionCandidate,
    ) => void;
    readonly onDismissPopups: () => void;
    readonly history: ReadonlyArray<string>;
    readonly historyCursor: number | null;
    readonly setHistoryCursor: (next: number | null) => void;
    readonly getSavedDraft: () => string;
    readonly setSavedDraft: (val: string) => void;
    readonly updateBodyText: (next: string, preserveCursor?: boolean) => void;
    readonly canSubmitOnEnter: boolean;
    readonly doSubmit: () => void;
  },
): void {
  const isIme =
    event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  const activeList =
    ctx.slashItems.length > 0 ? ctx.slashItems : ctx.mentionCandidates;
  if (activeList.length > 0 && !isIme) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      ctx.setActiveIndex((prev) => (prev + 1) % activeList.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      ctx.setActiveIndex(
        (prev) => (prev - 1 + activeList.length) % activeList.length,
      );
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      if (ctx.slashItems.length > 0) {
        const chosen = ctx.slashItems[ctx.activeIndex];
        if (chosen !== undefined) ctx.applySlashSelection(chosen.name);
      } else {
        const chosen = ctx.mentionCandidates[ctx.activeIndex];
        if (chosen !== undefined) ctx.applyMentionSelection(chosen);
      }
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      if (ctx.mentionCandidates.length > 0) {
        const chosen = ctx.mentionCandidates[ctx.activeIndex];
        if (chosen !== undefined) {
          event.preventDefault();
          ctx.applyMentionSelection(chosen);
          return;
        }
      } else if (ctx.slashItems.length > 0) {
        const trimmedNow = ctx.bodyRef.trim();
        const isExactSlash = ctx.slashItems.some(
          (item) => `/${item.name}` === trimmedNow,
        );
        if (!isExactSlash) {
          const chosen = ctx.slashItems[ctx.activeIndex];
          if (chosen !== undefined) {
            event.preventDefault();
            ctx.applySlashSelection(chosen.name);
            return;
          }
        }
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      ctx.onDismissPopups();
      return;
    }
  }

  if (
    !isIme &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    (event.key === "ArrowUp" || event.key === "ArrowDown") &&
    ctx.history.length > 0
  ) {
    if (
      event.key === "ArrowUp" &&
      (ctx.bodyRef.length === 0 || ctx.historyCursor !== null)
    ) {
      const nextCursor =
        ctx.historyCursor === null
          ? ctx.history.length - 1
          : Math.max(0, ctx.historyCursor - 1);
      if (ctx.historyCursor === null) {
        ctx.setSavedDraft(ctx.bodyRef);
      }
      const recalled = ctx.history[nextCursor];
      if (recalled !== undefined) {
        event.preventDefault();
        ctx.setHistoryCursor(nextCursor);
        ctx.updateBodyText(recalled, true);
        return;
      }
    }
    if (event.key === "ArrowDown" && ctx.historyCursor !== null) {
      event.preventDefault();
      if (ctx.historyCursor + 1 < ctx.history.length) {
        const nextCursor = ctx.historyCursor + 1;
        const recalled = ctx.history[nextCursor];
        if (recalled !== undefined) {
          ctx.setHistoryCursor(nextCursor);
          ctx.updateBodyText(recalled, true);
        }
      } else {
        ctx.setHistoryCursor(null);
        ctx.updateBodyText(ctx.getSavedDraft(), true);
      }
      return;
    }
  }

  if (
    ctx.canSubmitOnEnter &&
    event.key === "Enter" &&
    !event.shiftKey &&
    !isIme
  ) {
    event.preventDefault();
    ctx.doSubmit();
  }
}

export function ComposerActionButtons({
  trailingToolbar,
  stopAction,
  canSendNow,
  isLocked,
  isSubmitting,
  isResponseRunning,
}: {
  readonly trailingToolbar?: ReactNode | undefined;
  readonly stopAction?: ComposerStopAction | undefined;
  readonly canSendNow: boolean;
  readonly isLocked: boolean;
  readonly isSubmitting: boolean;
  readonly isResponseRunning: boolean;
}) {
  const { t } = useI18n();
  const submitLabel = isResponseRunning
    ? t("studio.composerQueueSubmit")
    : t("governance.forms.messageSubmit");
  return (
    <div className="ml-auto flex shrink-0 items-center gap-2">
      {trailingToolbar}
      {stopAction !== undefined ? (
        <button
          type="button"
          disabled={stopAction.disabled}
          aria-busy={stopAction.busy || undefined}
          title={stopAction.title ?? stopAction.label}
          onClick={stopAction.onStop}
          className="arbor-ui-ease inline-flex h-8 min-h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-solid border-transparent bg-foreground px-3 py-0 font-sans text-small font-medium text-background shadow-card hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Icon
            name="square"
            size={10}
            className="shrink-0 fill-current"
            aria-hidden="true"
          />
          <span>{stopAction.label}</span>
          {stopAction.srLabel !== undefined ? (
            <span className="sr-only">{stopAction.srLabel}</span>
          ) : null}
        </button>
      ) : null}
      {stopAction === undefined || canSendNow ? (
        <button
          type="submit"
          disabled={isLocked}
          aria-busy={isSubmitting || undefined}
          aria-label={submitLabel}
          title={submitLabel}
          className="arbor-ui-ease inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-primary text-primary-foreground shadow-card hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Icon name="arrow-up" size={15} />
          <span className="sr-only">{submitLabel}</span>
        </button>
      ) : null}
    </div>
  );
}

export function ComposerFloatingPopups({
  isDragOver,
  slashItems,
  mentionCandidates,
  activeIndex,
  onSelectSlash,
  onSelectMention,
}: {
  readonly isDragOver: boolean;
  readonly slashItems: ReadonlyArray<ComposerSlashCatalogEntry>;
  readonly mentionCandidates: ReadonlyArray<WorkspaceMentionCandidate>;
  readonly activeIndex: number;
  readonly onSelectSlash: (name: string) => void;
  readonly onSelectMention: (candidate: WorkspaceMentionCandidate) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {isDragOver ? (
        <div
          aria-hidden="true"
          className="pointer-events-none flex items-center gap-1.5 rounded-lg bg-accent/70 px-2.5 py-1 font-sans text-caption font-medium text-accent-foreground"
        >
          <Icon name="paperclip" size={12} />
          <span>{t("studio.composerDropHint")}</span>
        </div>
      ) : null}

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
              onClick={() => onSelectSlash(item.name)}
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
              onClick={() => onSelectMention(candidate)}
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
    </>
  );
}

export function ComposerContextBars({
  selectedMentions,
  onRemoveMention,
  queuedMessages,
  onRemoveQueued,
  commandBanner,
  onDismissBanner,
  activeWorkSteerTarget,
  urgentSteer,
  onToggleUrgentSteer,
  onOpenInspector,
}: {
  readonly selectedMentions: ReadonlyArray<WorkspaceContextMention>;
  readonly onRemoveMention: (label: string) => void;
  readonly queuedMessages: ReadonlyArray<{
    readonly id: string;
    readonly text: string;
  }>;
  readonly onRemoveQueued: (id: string) => void;
  readonly commandBanner: string | null;
  readonly onDismissBanner: () => void;
  readonly activeWorkSteerTarget?: ActiveWorkSteerTarget | undefined;
  readonly urgentSteer: boolean;
  readonly onToggleUrgentSteer: () => void;
  readonly onOpenInspector?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  return (
    <>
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
                onClick={() => onRemoveMention(mention.label)}
                className="cursor-pointer border-0 bg-transparent p-0 text-subtle hover:text-foreground"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {queuedMessages.length > 0 ? (
        <div className="flex flex-col gap-1 rounded-lg border border-solid border-border/70 bg-surface-subtle/60 px-3 py-1.5 text-caption">
          <span className="font-sans font-medium text-subtle">
            {t("studio.composerQueuedCount", { count: queuedMessages.length })}
          </span>
          {queuedMessages.map((msg) => (
            <div
              key={msg.id}
              className="flex items-center justify-between gap-2 text-foreground"
            >
              <span className="truncate">{msg.text}</span>
              <button
                type="button"
                onClick={() => onRemoveQueued(msg.id)}
                className="cursor-pointer border-0 bg-transparent text-caption text-subtle hover:text-destructive"
              >
                {t("studio.composerCancel")}
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {commandBanner !== null ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-lg border border-solid border-primary/40 bg-surface-subtle px-3 py-1.5 text-caption text-foreground"
        >
          <span>{commandBanner}</span>
          <button
            type="button"
            onClick={onDismissBanner}
            className="cursor-pointer border-0 bg-transparent text-subtle hover:text-foreground"
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      ) : null}

      {activeWorkSteerTarget !== undefined ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-solid border-border/60 bg-surface-subtle/60 px-2.5 py-1 text-caption"
          data-testid="composer-active-work-bar"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                activeWorkSteerTarget.activeExecutionPresent
                  ? "bg-primary"
                  : "bg-attention",
              )}
              aria-hidden="true"
            />
            <span className="shrink-0 font-medium text-muted-foreground">
              {t("studio.activeWorkRunningLabel")}
            </span>
            <span className="truncate text-foreground">
              {activeWorkSteerTarget.objective}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-pressed={urgentSteer}
              onClick={onToggleUrgentSteer}
              className={cn(
                "arbor-ui-ease inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-sm border border-solid px-2 py-0 font-sans text-caption",
                urgentSteer
                  ? "border-attention/50 bg-[color-mix(in_srgb,var(--arbor-attention)_12%,transparent)] font-medium text-attention"
                  : "border-transparent bg-transparent text-muted-foreground hover:bg-card hover:text-foreground",
              )}
            >
              <span>
                {urgentSteer
                  ? t("studio.composerSteerModeCritical")
                  : t("studio.composerSteerModeNormal")}
              </span>
            </button>
            {onOpenInspector !== undefined ? (
              <Button
                variant="quiet"
                type="button"
                className="min-h-6 h-6 px-2 py-0 text-caption"
                onClick={onOpenInspector}
              >
                {t("studio.openChangesAndVerify")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

export function ComposerSubmissionDiagnostics({
  state,
  onRetry,
  onAbandon,
}: {
  readonly state: SubmissionState;
  readonly onRetry: () => void;
  readonly onAbandon: () => void;
}) {
  const { t } = useI18n();
  if (state.problem?.code === "model/configuration-required") {
    return (
      <div
        role="alert"
        className="my-1 flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-solid border-attention/45 bg-[color-mix(in_srgb,var(--arbor-attention)_8%,var(--arbor-surface))] px-3 py-2.5 text-small text-foreground"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <strong className="font-sans text-small font-semibold text-foreground">
            {t("shell.modelSetup.title")}
          </strong>
          <p className="m-0 text-caption text-muted-foreground">
            {t("settings.modelServices.gate.inlineComposerPrompt")}
          </p>
        </div>
        <Button
          type="button"
          variant="primary"
          onClick={() => requestModelSetupDialog("manual")}
        >
          {t("settings.modelServices.gate.openModelSetupAction")}
        </Button>
      </div>
    );
  }
  if (state.problem?.code === "local-configuration-required") {
    return (
      <div
        role="alert"
        className="my-1 rounded-md border border-solid border-destructive/45 bg-surface-subtle px-3 py-2.5 text-small text-destructive"
      >
        {t("settings.modelServices.gate.localConfigurationRequired")}
      </div>
    );
  }
  return (
    <>
      {state.problem?.code === "transport/unavailable" ? (
        <p className="m-0 pt-1 text-caption text-destructive">
          {t("shell.modelSetup.unavailable")}
        </p>
      ) : null}
      <FormFeedback state={state} onRetry={onRetry} onAbandon={onAbandon} />
    </>
  );
}
