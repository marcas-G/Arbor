import type {
  ResolvedContextMentionBlock,
  WorkspaceContextMention,
} from "@arbor/api-contracts";
import type { HostModelsSnapshot } from "../../api/hostConfig.js";
import { resolveModelContextWindow } from "../../api/modelCatalog.js";
import { readBootModelName } from "../../api/modelConfigurationEvents.js";
import type { ComposerAttachmentItem } from "./ComposerMediaToolbar.js";

export interface QueuedComposerMessage {
  readonly id: string;
  readonly text: string;
  readonly attachments: ReadonlyArray<ComposerAttachmentItem>;
  readonly mentions: ReadonlyArray<WorkspaceContextMention>;
}

const MAX_PROMPT_HISTORY = 30;
const DRAFT_STORAGE_PREFIX = "arbor.composer.draft.v1:";
const draftByWorkspace = new Map<string, string>();
const promptHistoryByWorkspace = new Map<string, ReadonlyArray<string>>();
const queuedMessagesByWorkspace = new Map<
  string,
  ReadonlyArray<QueuedComposerMessage>
>();

export function readWorkspaceQueuedMessages(
  workspaceId: string,
): ReadonlyArray<QueuedComposerMessage> {
  return queuedMessagesByWorkspace.get(workspaceId) ?? [];
}

export function writeWorkspaceQueuedMessages(
  workspaceId: string,
  messages: ReadonlyArray<QueuedComposerMessage>,
): void {
  if (messages.length > 0) {
    queuedMessagesByWorkspace.set(workspaceId, messages);
  } else {
    queuedMessagesByWorkspace.delete(workspaceId);
  }
}

export function readWorkspaceDraft(workspaceId: string): string {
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

export function writeWorkspaceDraft(workspaceId: string, text: string): void {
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

export function clearWorkspaceDraft(workspaceId: string): void {
  writeWorkspaceDraft(workspaceId, "");
}

export function getWorkspacePromptHistory(
  workspaceId: string,
): ReadonlyArray<string> {
  return promptHistoryByWorkspace.get(workspaceId) ?? [];
}

export function pushWorkspacePromptHistory(
  workspaceId: string,
  text: string,
): void {
  const clean = text.trim();
  if (clean.length === 0) return;
  const current = promptHistoryByWorkspace.get(workspaceId) ?? [];
  if (current[current.length - 1] === clean) return;
  const next = [...current, clean].slice(-MAX_PROMPT_HISTORY);
  promptHistoryByWorkspace.set(workspaceId, next);
}

function truncateBaseBody(
  attachmentHeader: string,
  userText: string,
  baseBody: string,
  maxLength: number,
): string {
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

export function composeHumanMessageBody(input: {
  readonly rawText: string;
  readonly attachments: ReadonlyArray<ComposerAttachmentItem>;
  readonly resolvedBlocks: ReadonlyArray<ResolvedContextMentionBlock>;
  readonly maxLength?: number | undefined;
}): string {
  const maxLength = input.maxLength;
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
    return maxLength === undefined
      ? baseBody
      : truncateBaseBody(attachmentHeader, userText, baseBody, maxLength);
  }

  const formattedBlocks = input.resolvedBlocks.map(
    (block) => `[Context ${block.mention.label}]\n${block.content}`,
  );
  const fullContext = formattedBlocks.join("\n\n");

  if (maxLength === undefined) {
    return [
      ...(attachmentHeader.length > 0 ? [attachmentHeader] : []),
      ...(fullContext.length > 0 ? [fullContext] : []),
      ...(userText.length > 0 ? [userText] : []),
    ].join("\n\n");
  }

  const separatorOverhead =
    (attachmentHeader.length > 0 ? 2 : 0) + (userText.length > 0 ? 2 : 0);
  const fixedLen =
    attachmentHeader.length + userText.length + separatorOverhead;
  const remainingForContext = maxLength - fixedLen;

  if (remainingForContext <= 0) {
    return truncateBaseBody(attachmentHeader, userText, baseBody, maxLength);
  }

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

export function resolveContextWindowFromModels(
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

export const extractMentionToken = (text: string): string | null => {
  const match = /(?:^|\s)@([^\s@]*)$/u.exec(text);
  return match !== null ? (match[1] ?? "") : null;
};
