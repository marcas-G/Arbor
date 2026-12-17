import { useState } from "react";
import { Badge } from "../../components/Badge.js";
import { Icon } from "../../components/Icon.js";
import { MarkdownContent } from "../../components/MarkdownContent.js";
import { parseClarificationFollowUpPrefix } from "../../conversation/ClarificationCard.js";
import {
  type ParsedProposalFollowUpHeader,
  parseProposalFollowUpPrefix,
} from "../../conversation/ProposalFollowUpThread.js";
import type { ConversationMessage } from "../../conversation/useConversation.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { TimeText } from "../../views/shared.js";

interface ParsedHumanAttachment {
  readonly filename: string;
  readonly mediaType: string;
}

interface ParsedHumanContextBlock {
  readonly label: string;
  readonly content: string;
}

type ParsedHumanFollowUpTag =
  | { readonly kind: "clarification" }
  | Exclude<ParsedProposalFollowUpHeader, never>;

export function parseHumanMessageBody(raw: string): {
  readonly attachments: ReadonlyArray<ParsedHumanAttachment>;
  readonly contextBlocks: ReadonlyArray<ParsedHumanContextBlock>;
  readonly followUpTag: ParsedHumanFollowUpTag | null;
  readonly promptText: string;
} {
  let rest = raw;
  const attachments: ParsedHumanAttachment[] = [];
  const attachmentLineRe =
    /^\[Attachment ([^\n()]+?) \(([^,\n)]+),\s*([^\n)]+)\)\]\r?\n?/u;
  while (true) {
    const match = attachmentLineRe.exec(rest);
    if (match === null) break;
    attachments.push({
      filename: (match[1] ?? "").trim(),
      mediaType: (match[2] ?? "").trim(),
    });
    rest = rest.slice(match[0].length);
  }
  if (attachments.length > 0) {
    rest = rest.replace(/^\r?\n/u, "");
  }

  const contextBlocks: ParsedHumanContextBlock[] = [];
  if (rest.startsWith("[Context ")) {
    const segments = rest.split(/\n\[Context /u);
    const lastSeg = segments[segments.length - 1] ?? "";
    const lastBreak = lastSeg.lastIndexOf("\n\n");
    if (lastBreak > 0) {
      const trailingPrompt = lastSeg.slice(lastBreak + 2);
      const contextPortion = rest.slice(
        0,
        rest.length - trailingPrompt.length - 2,
      );
      const rawBlocks = contextPortion.split(/\n\n(?=\[Context )/u);
      for (const block of rawBlocks) {
        const headerMatch = /^\[Context ([^\]]+)\]\r?\n([\s\S]*)$/u.exec(block);
        if (headerMatch !== null) {
          contextBlocks.push({
            label: (headerMatch[1] ?? "").trim(),
            content: (headerMatch[2] ?? "").trim(),
          });
        }
      }
      if (contextBlocks.length > 0 && trailingPrompt.trim().length > 0) {
        rest = trailingPrompt;
      }
    }
  }

  let followUpTag: ParsedHumanFollowUpTag | null = null;
  const clarificationFollowUp = parseClarificationFollowUpPrefix(rest);
  if (clarificationFollowUp !== null) {
    followUpTag = { kind: "clarification" };
    rest = clarificationFollowUp.promptText;
  } else {
    const proposalFollowUp = parseProposalFollowUpPrefix(rest);
    if (proposalFollowUp !== null) {
      followUpTag = proposalFollowUp;
      rest = proposalFollowUp.promptText;
    }
  }

  return {
    attachments,
    contextBlocks,
    followUpTag,
    promptText: rest,
  };
}

const LONG_PROMPT_CHAR_THRESHOLD = 640;
const LONG_PROMPT_LINE_THRESHOLD = 10;

export function HumanTurnCard({
  message,
  workspaceId,
  canInteract,
  copied,
  onCopy,
}: {
  readonly message: ConversationMessage;
  readonly workspaceId: string;
  readonly canInteract: boolean;
  readonly copied: boolean;
  readonly onCopy: (text: string) => void;
}) {
  const { t } = useI18n();
  const [promptExpanded, setPromptExpanded] = useState(false);

  const parsed = parseHumanMessageBody(message.body);
  const lineCount = parsed.promptText.split(/\r?\n/u).length;
  const isLongPrompt =
    parsed.promptText.length > LONG_PROMPT_CHAR_THRESHOLD ||
    lineCount > LONG_PROMPT_LINE_THRESHOLD;

  const isChildReport = message.senderKind === "child_report";
  const isParentOrigin =
    message.senderKind === "ParentWorkspace" ||
    message.senderKind === "parent_workspace";

  if (isChildReport) {
    const reportBadgeText =
      message.senderLabel !== undefined && message.senderLabel.trim().length > 0
        ? t("studio.childReportBadge", {
            name: message.senderLabel.trim(),
          })
        : t("studio.childReportBadgeFallback");

    return (
      <article
        className="group/turn my-3.5 flex w-full min-w-0 flex-col gap-1.5 text-foreground"
        data-phase="authoritative"
        data-sender-kind="child_report"
        data-testid="child-report-card"
      >
        <div className="flex w-full min-w-0 flex-col gap-2 rounded-xl border border-solid border-primary/30 bg-[color-mix(in_srgb,var(--arbor-leaf)_6%,var(--arbor-surface))] px-4 py-3 shadow-card">
          <header className="flex flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/55 pb-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Badge tone="leaf">{reportBadgeText}</Badge>
            </div>
            <TimeText
              at={message.occurredAt}
              className="font-mono text-caption text-subtle tabular-nums"
            />
          </header>
          <div className="min-w-0 wrap-break-word">
            <MarkdownContent
              content={parsed.promptText}
              className="text-body leading-[1.68]"
            />
          </div>
          <footer className="flex items-center gap-2 pt-0.5 opacity-0 transition-opacity group-hover/turn:opacity-100 group-focus-within/turn:opacity-100">
            <button
              type="button"
              title={copied ? t("studio.msgCopied") : t("studio.msgCopy")}
              aria-label={copied ? t("studio.msgCopied") : t("studio.msgCopy")}
              onClick={() => onCopy(parsed.promptText)}
              className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1 py-0.5 font-sans text-caption text-subtle hover:bg-surface-subtle hover:text-foreground"
            >
              <Icon name={copied ? "check" : "copy"} size={11} />
              <span>
                {copied ? t("studio.msgCopied") : t("studio.msgCopy")}
              </span>
            </button>
          </footer>
        </div>
      </article>
    );
  }

  const parentBadgeText =
    message.senderLabel !== undefined && message.senderLabel.trim().length > 0
      ? t("studio.parentWorkspaceBadge", {
          name: message.senderLabel.trim(),
        })
      : t("studio.parentWorkspaceBadgeFallback");

  return (
    <article
      className="group/turn my-3 flex w-full min-w-0 flex-col items-start gap-1 text-foreground"
      data-phase="authoritative"
      data-sender-kind={message.senderKind ?? "Human"}
    >
      {isParentOrigin ? (
        <header className="flex flex-wrap items-center gap-1.5 px-0.5">
          <Badge tone="sky">{parentBadgeText}</Badge>
        </header>
      ) : null}
      {parsed.followUpTag !== null ||
      parsed.attachments.length > 0 ||
      parsed.contextBlocks.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 px-0.5">
          {parsed.followUpTag !== null ? (
            <Badge tone="muted">
              {parsed.followUpTag.kind === "clarification"
                ? t("studio.humanTurnClarificationBadge")
                : parsed.followUpTag.kind === "batch"
                  ? t("studio.humanTurnBatchProposalBadge", {
                      count: parsed.followUpTag.count,
                    })
                  : parsed.followUpTag.proposalName !== null
                    ? t("studio.humanTurnProposalBadge", {
                        name: parsed.followUpTag.proposalName,
                      })
                    : t("studio.humanTurnProposalBadgeFallback")}
            </Badge>
          ) : null}
          {parsed.attachments.map((att, idx) => (
            <span
              key={`att-${String(idx)}-${att.filename}`}
              className="inline-flex items-center gap-1 rounded-md border border-solid border-border/75 bg-card px-2 py-0.5 font-sans text-caption text-muted-foreground"
            >
              <Icon
                name={
                  att.mediaType.startsWith("image/") ? "image" : "paperclip"
                }
                size={11}
                className="shrink-0 text-subtle"
              />
              <span className="max-w-48 truncate">{att.filename}</span>
            </span>
          ))}
          {parsed.contextBlocks.map((ctx) => (
            <span
              key={`ctx-${ctx.label}`}
              className="inline-flex items-center gap-1 rounded-md border border-solid border-border/75 bg-card px-2 py-0.5 font-mono text-caption text-muted-foreground"
            >
              {ctx.label}
            </span>
          ))}
        </div>
      ) : null}

      <div
        className={cn(
          "w-fit max-w-[92%] min-w-0 rounded-xl px-4 py-2.5 text-body leading-[1.6] text-foreground wrap-break-word",
          isParentOrigin
            ? "border border-solid border-[color-mix(in_srgb,var(--arbor-sky)_35%,transparent)] bg-[color-mix(in_srgb,var(--arbor-sky)_8%,var(--arbor-surface))]"
            : "bg-surface-subtle",
        )}
      >
        {isParentOrigin ? (
          <div
            className={cn(
              "min-w-0",
              isLongPrompt && !promptExpanded ? "max-h-56 overflow-hidden" : "",
            )}
          >
            <MarkdownContent
              content={parsed.promptText}
              className="text-body leading-[1.68]"
            />
          </div>
        ) : (
          <div
            className={cn(
              "whitespace-pre-wrap",
              isLongPrompt && !promptExpanded ? "line-clamp-8" : "",
            )}
          >
            {parsed.promptText}
          </div>
        )}
        {isLongPrompt ? (
          <button
            type="button"
            aria-expanded={promptExpanded}
            onClick={() => setPromptExpanded((prev) => !prev)}
            className="mt-1.5 inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-sans text-caption font-medium text-muted-foreground hover:text-foreground"
          >
            <Icon
              name={promptExpanded ? "chevron-up" : "chevron-down"}
              size={12}
            />
            <span>
              {promptExpanded
                ? t("studio.msgShowLess")
                : t("studio.msgShowMore")}
            </span>
          </button>
        ) : null}
        {parsed.contextBlocks.length > 0 ? (
          <details className="mt-1.5 text-caption text-muted-foreground">
            <summary className="cursor-pointer select-none hover:text-foreground">
              {t("studio.msgContextInspect", {
                count: parsed.contextBlocks.length,
              })}
            </summary>
            <pre className="arbor-thin-scroll mt-1 max-h-40 overflow-auto rounded-md border border-solid border-border/65 bg-card px-2.5 py-1.5 font-mono text-caption whitespace-pre-wrap text-muted-foreground">
              {parsed.contextBlocks
                .map((c) => `# ${c.label}\n${c.content}`)
                .join("\n\n")}
            </pre>
          </details>
        ) : null}
      </div>

      <div className="flex items-center gap-2 px-1 opacity-0 transition-opacity group-hover/turn:opacity-100 group-focus-within/turn:opacity-100">
        <TimeText
          at={message.occurredAt}
          className="font-mono text-caption text-subtle tabular-nums"
        />
        <button
          type="button"
          title={copied ? t("studio.msgCopied") : t("studio.msgCopy")}
          aria-label={copied ? t("studio.msgCopied") : t("studio.msgCopy")}
          onClick={() => onCopy(parsed.promptText)}
          className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1 py-0.5 font-sans text-caption text-subtle hover:bg-surface-subtle hover:text-foreground"
        >
          <Icon name={copied ? "check" : "copy"} size={11} />
          <span>{copied ? t("studio.msgCopied") : t("studio.msgCopy")}</span>
        </button>
        {canInteract && !isParentOrigin ? (
          <button
            type="button"
            title={t("studio.msgEditPrompt")}
            aria-label={t("studio.msgEditPrompt")}
            onClick={() => {
              window.dispatchEvent(
                new CustomEvent("arbor:composer-prefill", {
                  detail: { workspaceId, text: parsed.promptText },
                }),
              );
            }}
            className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1 py-0.5 font-sans text-caption text-subtle hover:bg-surface-subtle hover:text-foreground"
          >
            <Icon name="edit" size={11} />
            <span>{t("studio.msgEditPrompt")}</span>
          </button>
        ) : null}
      </div>
    </article>
  );
}
