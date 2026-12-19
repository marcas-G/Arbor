import type { PortableInputItem } from "@arbor/ports";
import { DELIVERY_GATE_REWORK_SOURCE_PREFIX } from "./verification-feedback.js";

/**
 * Insert live workspace context snapshots (workspace-placement, accepted
 * workspace knowledge, local plan, verification feedback) without appending
 * them after an active ToolResult or the human turn that initiated this
 * execution.
 *
 * Keeping workspace context right before the active human turn (or active
 * WorkEpisode tool tail):
 * 1. Prevents models from mistaking a trailing `ContextUpdate` after a
 *    `ToolResult` for a brand-new user turn.
 * 2. Preserves an identical prefix between turn 0 and subsequent tool turns
 *    for provider-side KV prompt caching.
 * 3. Preserves `compressibleInputItemIndexes` alignment by shifting any index
 *    at or after the insertion point.
 */
export const mergeWorkspaceContextInputItems = (input: {
  readonly inputItems: ReadonlyArray<PortableInputItem>;
  readonly workspaceContextItems: ReadonlyArray<PortableInputItem>;
  readonly compressibleInputItemIndexes: ReadonlyArray<number>;
}): {
  readonly inputItems: PortableInputItem[];
  readonly compressibleInputItemIndexes: ReadonlyArray<number>;
} => {
  if (input.workspaceContextItems.length === 0) {
    return {
      inputItems: [...input.inputItems],
      compressibleInputItemIndexes: input.compressibleInputItemIndexes,
    };
  }

  let insertAt = input.inputItems.length;
  let sawActiveToolTail = false;
  while (insertAt > 0) {
    const prev = input.inputItems[insertAt - 1];
    if (
      prev?._tag === "ToolResult" ||
      prev?._tag === "ControlResult" ||
      prev?._tag === "ToolCall" ||
      prev?._tag === "ReasoningAttachment" ||
      (prev?._tag === "Message" && prev.role === "tool")
    ) {
      sawActiveToolTail = true;
      insertAt -= 1;
      continue;
    }
    if (
      sawActiveToolTail &&
      prev?._tag === "Message" &&
      prev.role === "assistant"
    ) {
      insertAt -= 1;
      continue;
    }
    break;
  }

  while (insertAt > 0) {
    const prev = input.inputItems[insertAt - 1];
    if (
      prev?._tag === "AttachmentRef" ||
      (prev?._tag === "Message" && prev.role === "user") ||
      (prev?._tag === "ContextUpdate" &&
        prev.sourceRef.startsWith(DELIVERY_GATE_REWORK_SOURCE_PREFIX))
    ) {
      insertAt -= 1;
      continue;
    }
    break;
  }

  const merged: PortableInputItem[] = [
    ...input.inputItems.slice(0, insertAt),
    ...input.workspaceContextItems,
    ...input.inputItems.slice(insertAt),
  ];
  const shift = input.workspaceContextItems.length;
  const adjustedCompressible = input.compressibleInputItemIndexes.map((idx) =>
    idx >= insertAt ? idx + shift : idx,
  );

  return {
    inputItems: merged,
    compressibleInputItemIndexes: adjustedCompressible,
  };
};
