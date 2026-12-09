import type { PortableInputItem } from "@arbor/ports";

const DEFAULT_COMPACTION_MAX_INPUT_TOKENS = 24_000;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const COMPACTION_TRUNCATION_SUFFIX = "\n...[truncated for compaction]\n";

const estimateItemChars = (item: PortableInputItem): number => {
  switch (item._tag) {
    case "Message":
      return item.text.length + 32;
    case "ToolCall":
      return item.toolName.length + item.argumentsJson.length + 48;
    case "ToolResult":
    case "ControlResult":
      return item.outputText.length + 64;
    case "ContextUpdate":
      return item.text.length + 48;
    case "CompactionCheckpoint":
      return (item.summaryText?.length ?? 0) + 64;
    case "AttachmentRef":
      return (item.textExcerpt?.length ?? 64) + 64;
    case "ReasoningAttachment":
      return item.opaquePayload.length + 64;
  }
};

const truncateText = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  const available = maxChars - COMPACTION_TRUNCATION_SUFFIX.length;
  if (maxChars < 256 || available < 128) {
    const keep = Math.max(64, maxChars - COMPACTION_TRUNCATION_SUFFIX.length);
    return `${text.slice(0, keep)}${COMPACTION_TRUNCATION_SUFFIX.trimEnd()}`;
  }
  const headChars = Math.floor(available * 0.6);
  const tailChars = available - headChars;
  return `${text.slice(0, headChars)}${COMPACTION_TRUNCATION_SUFFIX}${text.slice(-tailChars)}`;
};

const trimOversizedCompactionItem = (
  item: PortableInputItem,
  perItemCharLimit: number,
): PortableInputItem => {
  switch (item._tag) {
    case "Message":
      return item.text.length <= perItemCharLimit
        ? item
        : { ...item, text: truncateText(item.text, perItemCharLimit) };
    case "ToolCall":
      return item.argumentsJson.length <= perItemCharLimit
        ? item
        : {
            ...item,
            argumentsJson: JSON.stringify({
              _truncated: true,
              preview: item.argumentsJson.slice(
                0,
                Math.max(64, perItemCharLimit - 32),
              ),
            }),
          };
    case "ToolResult":
      return item.outputText.length <= perItemCharLimit
        ? item
        : {
            ...item,
            outputText: truncateText(item.outputText, perItemCharLimit),
            truncated: true,
          };
    case "ControlResult":
      return item.outputText.length <= perItemCharLimit
        ? item
        : {
            ...item,
            outputText: truncateText(item.outputText, perItemCharLimit),
          };
    case "ContextUpdate":
      return item.text.length <= perItemCharLimit
        ? item
        : { ...item, text: truncateText(item.text, perItemCharLimit) };
    case "AttachmentRef": {
      const stripped =
        item.base64Data === undefined
          ? item
          : {
              _tag: item._tag,
              ref: item.ref,
              mediaType: item.mediaType,
              trust: item.trust,
              ...(item.filename !== undefined
                ? { filename: item.filename }
                : {}),
              textExcerpt:
                item.textExcerpt ??
                `[Attachment ${item.filename ?? item.ref} (${item.mediaType}) omitted during compaction]`,
            };
      return stripped.textExcerpt !== undefined &&
        stripped.textExcerpt.length > perItemCharLimit
        ? {
            ...stripped,
            textExcerpt: truncateText(stripped.textExcerpt, perItemCharLimit),
          }
        : stripped;
    }
    case "CompactionCheckpoint":
    case "ReasoningAttachment":
      return item;
  }
};

/** Deterministically trim/chunk oversized compaction input items so the
 * compaction prompt stays within the model window without mutating
 * normal-sized inputs or invalidating replay hashing. */
export const boundCompactionInputItems = (
  items: ReadonlyArray<PortableInputItem>,
  maxInputTokens?: number,
): ReadonlyArray<PortableInputItem> => {
  if (items.length === 0) return items;
  let hasBinaryAttachment = false;
  const normalizedItems = items.map((item) => {
    if (item._tag === "AttachmentRef" && item.base64Data !== undefined) {
      hasBinaryAttachment = true;
      return trimOversizedCompactionItem(item, 512);
    }
    return item;
  });
  const workingItems = hasBinaryAttachment ? normalizedItems : items;
  const effectiveTokens = Math.max(
    1024,
    maxInputTokens ?? DEFAULT_COMPACTION_MAX_INPUT_TOKENS,
  );
  const maxChars = effectiveTokens * CHARS_PER_TOKEN_ESTIMATE;
  let totalChars = 0;
  for (const item of workingItems) {
    totalChars += estimateItemChars(item);
  }
  if (totalChars <= maxChars) return workingItems;

  const perItemCap = Math.max(
    512,
    Math.floor(maxChars / Math.min(workingItems.length, 16)),
  );
  const trimmed = workingItems.map((item) =>
    trimOversizedCompactionItem(item, perItemCap),
  );
  let trimmedChars = 0;
  for (const item of trimmed) {
    trimmedChars += estimateItemChars(item);
  }
  if (trimmedChars <= maxChars) return trimmed;

  const checkpoints = trimmed.filter(
    (item) => item._tag === "CompactionCheckpoint",
  );
  const nonCheckpoints = trimmed.filter(
    (item) => item._tag !== "CompactionCheckpoint",
  );
  let budget = maxChars;
  for (const cp of checkpoints) {
    budget -= estimateItemChars(cp);
  }
  budget = Math.max(512, budget - 160);
  // Group ToolCall/ToolResult and leading ReasoningAttachment items atomically
  // so tail slicing never leaves an orphaned ToolResult or ReasoningAttachment.
  const groups: PortableInputItem[][] = [];
  let pendingReasoning: PortableInputItem[] = [];
  for (const item of nonCheckpoints) {
    if (item._tag === "ReasoningAttachment") {
      pendingReasoning.push(item);
      continue;
    }
    if (item._tag === "ToolResult" && groups.length > 0) {
      const targetGroup = groups.at(-1);
      if (targetGroup !== undefined) {
        if (pendingReasoning.length > 0) {
          targetGroup.push(...pendingReasoning);
          pendingReasoning = [];
        }
        targetGroup.push(item);
        continue;
      }
    }
    groups.push([...pendingReasoning, item]);
    pendingReasoning = [];
  }
  if (pendingReasoning.length > 0) {
    groups.push(pendingReasoning);
  }

  const keptTail: PortableInputItem[] = [];
  for (let gIndex = groups.length - 1; gIndex >= 0; gIndex -= 1) {
    const group = groups[gIndex];
    if (group === undefined) continue;
    let groupCost = 0;
    for (const candidate of group) {
      groupCost += estimateItemChars(candidate);
    }
    if (keptTail.length > 0 && budget - groupCost < 0) break;
    if (budget - groupCost < 0 && keptTail.length === 0) {
      const perFallbackCap = Math.max(
        256,
        Math.floor(budget / Math.max(1, group.length)),
      );
      keptTail.unshift(
        ...group.map((item) =>
          trimOversizedCompactionItem(item, perFallbackCap),
        ),
      );
      break;
    }
    keptTail.unshift(...group);
    budget -= groupCost;
  }
  const omittedCount = nonCheckpoints.length - keptTail.length;
  if (omittedCount <= 0) {
    return [...checkpoints, ...keptTail];
  }
  const omissionNotice: PortableInputItem = {
    _tag: "ContextUpdate",
    sourceRef: "compaction:chunk-trimmed",
    revision: 0,
    updateKind: "Full",
    text: `[... ${omittedCount} earlier item(s) omitted to fit compaction input budget ...]`,
  };
  return [...checkpoints, omissionNotice, ...keptTail];
};
