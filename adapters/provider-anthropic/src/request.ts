import type {
  PortableInputItem,
  PortableModelRequest,
  PortableRequestCompatibility,
  ProviderReasoningConfig,
} from "@arbor/ports";
import {
  portableInputItems,
  validatePortableRequestCompatibility,
  validatePortableToolPairing,
} from "@arbor/ports";
import {
  type AnthropicContentBlock,
  type AnthropicMessage,
  coalesceMessages,
  EPHEMERAL_CACHE_CONTROL,
  formatUntrustedInstructions,
  isPlainObject,
  isUntrustedInstruction,
  lowerToolCallBlock,
  parseJsonObject,
  parseReasoningBlocks,
  resultContent,
  verifyContiguousToolPairing,
  verifyStrictToolPairing,
} from "./request-helpers.js";
import { AnthropicSdkError } from "./sdk.js";

const ANTHROPIC_MESSAGES_COMPATIBILITY = {
  operationKinds: ["Inference", "CompactionSummary"],
  inputItemKinds: [
    "Message",
    "ToolCall",
    "ToolResult",
    "ControlResult",
    "ContextUpdate",
    "AttachmentRef",
    "ReasoningAttachment",
  ],
} as const satisfies PortableRequestCompatibility;

const lowerMessagesAndSystem = (
  request: PortableModelRequest,
): {
  readonly systemText: string | undefined;
  readonly dynamicSystemText: string | undefined;
  readonly messages: ReadonlyArray<AnthropicMessage>;
} => {
  const compatible = validatePortableRequestCompatibility(
    request,
    ANTHROPIC_MESSAGES_COMPATIBILITY,
  );
  if (!compatible.ok) {
    throw new AnthropicSdkError(400, "portable_request_incompatible");
  }
  const items = portableInputItems(request);
  const pairing = validatePortableToolPairing(items);
  if (!pairing.ok) {
    throw new AnthropicSdkError(400, "portable_tool_pairing_invalid");
  }
  verifyContiguousToolPairing(items);

  const systemParts: string[] = [];
  const dynamicSystemParts: string[] = [];
  const untrustedParts: string[] = [];
  const dynamicUntrustedParts: string[] = [];
  let untrustedHasCacheBreakpoint = false;
  for (const instruction of request.instructions) {
    if (instruction.text.length === 0) continue;
    if (isUntrustedInstruction(instruction)) {
      if (instruction.cacheClass === "TurnDynamic") {
        dynamicUntrustedParts.push(instruction.text);
      } else {
        untrustedParts.push(instruction.text);
        if (instruction.cacheBreakpoint === true) {
          untrustedHasCacheBreakpoint = true;
        }
      }
    } else if (instruction.cacheClass === "TurnDynamic") {
      dynamicSystemParts.push(instruction.text);
    } else {
      systemParts.push(instruction.text);
    }
  }
  const rawMessages: AnthropicMessage[] = [];
  if (untrustedParts.length > 0) {
    rawMessages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: formatUntrustedInstructions(untrustedParts),
          ...(untrustedHasCacheBreakpoint
            ? { cache_control: EPHEMERAL_CACHE_CONTROL }
            : {}),
        },
      ],
    });
  }

  for (let index = 0; index < items.length; ) {
    const item = items[index] as PortableInputItem;
    if (item._tag === "Message") {
      if (item.role === "system") {
        if (item.text.length > 0) {
          systemParts.push(item.text);
        }
        index += 1;
        continue;
      }
      if (item.role === "assistant") {
        let cursor = index + 1;
        const reasoningItem =
          items[cursor]?._tag === "ReasoningAttachment"
            ? (items[cursor] as Extract<
                PortableInputItem,
                { _tag: "ReasoningAttachment" }
              >)
            : undefined;
        const reasoningBlocks =
          reasoningItem === undefined
            ? []
            : parseReasoningBlocks(reasoningItem);
        if (reasoningItem !== undefined) {
          cursor += 1;
        }
        const toolCalls: Array<
          Extract<PortableInputItem, { _tag: "ToolCall" }>
        > = [];
        while (cursor < items.length && items[cursor]?._tag === "ToolCall") {
          toolCalls.push(
            items[cursor] as Extract<PortableInputItem, { _tag: "ToolCall" }>,
          );
          cursor += 1;
        }
        const content: AnthropicContentBlock[] = [...reasoningBlocks];
        if (
          item.text.length > 0 ||
          (reasoningBlocks.length === 0 && toolCalls.length === 0)
        ) {
          content.push({ type: "text", text: item.text });
        }
        for (const call of toolCalls) {
          content.push(lowerToolCallBlock(call));
        }
        rawMessages.push({ role: "assistant", content });
        index = cursor;
        continue;
      }
      rawMessages.push({
        role: "user",
        content: [
          {
            type: "text",
            text:
              item.role === "tool"
                ? `Legacy tool observation:\n${item.text}`
                : item.text,
          },
        ],
      });
      index += 1;
      continue;
    }

    if (item._tag === "ToolCall") {
      const toolCalls: Array<Extract<PortableInputItem, { _tag: "ToolCall" }>> =
        [];
      while (index < items.length && items[index]?._tag === "ToolCall") {
        toolCalls.push(
          items[index] as Extract<PortableInputItem, { _tag: "ToolCall" }>,
        );
        index += 1;
      }
      rawMessages.push({
        role: "assistant",
        content: toolCalls.map(lowerToolCallBlock),
      });
      continue;
    }

    if (item._tag === "ToolResult" || item._tag === "ControlResult") {
      rawMessages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: item.callRef,
            content: resultContent(item),
            ...(item.status !== "Succeeded" ? { is_error: true as const } : {}),
          },
        ],
      });
      index += 1;
      continue;
    }

    if (item._tag === "ContextUpdate") {
      rawMessages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `[Context ${item.updateKind} ${item.sourceRef}@${item.revision}]\n${item.text}`,
          },
        ],
      });
      index += 1;
      continue;
    }

    if (item._tag === "AttachmentRef") {
      if (
        typeof item.base64Data === "string" &&
        item.base64Data.length > 0 &&
        (item.mediaType === "image/png" ||
          item.mediaType === "image/jpeg" ||
          item.mediaType === "image/webp" ||
          item.mediaType === "image/gif")
      ) {
        rawMessages.push({
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: item.mediaType,
                data: item.base64Data,
              },
            },
          ],
        });
        index += 1;
        continue;
      }
      if (
        typeof item.base64Data === "string" &&
        item.base64Data.length > 0 &&
        item.mediaType === "application/pdf"
      ) {
        rawMessages.push({
          role: "user",
          content: [
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: item.base64Data,
              },
              ...(item.filename !== undefined ? { title: item.filename } : {}),
            },
          ],
        });
        index += 1;
        continue;
      }
      if (typeof item.textExcerpt === "string" && item.textExcerpt.length > 0) {
        rawMessages.push({
          role: "user",
          content: [
            {
              type: "text",
              text: `[Attachment ${item.filename ?? item.ref} (${item.mediaType})]\n${item.textExcerpt}`,
            },
          ],
        });
        index += 1;
        continue;
      }
      throw new AnthropicSdkError(400, "portable_request_incompatible");
    }

    if (item._tag === "ReasoningAttachment") {
      throw new AnthropicSdkError(400, "portable_reasoning_attachment_orphan");
    }

    throw new AnthropicSdkError(400, "portable_request_incompatible");
  }

  if (dynamicUntrustedParts.length > 0) {
    rawMessages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: formatUntrustedInstructions(dynamicUntrustedParts),
        },
      ],
    });
  }

  const messages = coalesceMessages(rawMessages);
  if (messages.length === 0) {
    if (systemParts.length === 0 && dynamicSystemParts.length === 0) {
      throw new AnthropicSdkError(400, "invalid_request_error");
    }
    messages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: "Proceed with the instructions and context above for this turn.",
        },
      ],
    });
  } else if (messages[0]?.role === "assistant") {
    messages.unshift({
      role: "user",
      content: [{ type: "text", text: "Continue." }],
    });
  }
  verifyStrictToolPairing(messages);

  const systemText =
    systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
  const dynamicSystemText =
    dynamicSystemParts.length > 0 ? dynamicSystemParts.join("\n\n") : undefined;
  return { systemText, dynamicSystemText, messages };
};

const effortBudgetTokens = (
  effort: ProviderReasoningConfig["effort"],
): number => {
  switch (effort) {
    case "low":
      return 1024;
    case "high":
      return 8192;
    case "xhigh":
      return 16384;
    case "medium":
    case "none":
    case undefined:
      return 4096;
  }
};

const normalizeTopLevelToolSchema = (
  schema: Record<string, unknown>,
): Record<string, unknown> => {
  if (
    !Array.isArray(schema.oneOf) &&
    !Array.isArray(schema.anyOf) &&
    !Array.isArray(schema.allOf)
  ) {
    return schema;
  }
  const { oneOf, anyOf, allOf, ...rest } = schema;
  const properties: Record<string, unknown> = {
    ...(isPlainObject(rest.properties) ? rest.properties : {}),
  };
  const required = new Set<string>(
    Array.isArray(rest.required)
      ? rest.required.filter((k): k is string => typeof k === "string")
      : [],
  );
  const mergeBranches = (branches: unknown, unionRequired: boolean): void => {
    if (!Array.isArray(branches)) return;
    for (const branch of branches) {
      if (!isPlainObject(branch)) continue;
      if (isPlainObject(branch.properties)) {
        for (const [k, v] of Object.entries(branch.properties)) {
          if (!(k in properties)) properties[k] = v;
        }
      }
      if (unionRequired && Array.isArray(branch.required)) {
        for (const reqKey of branch.required) {
          if (typeof reqKey === "string") required.add(reqKey);
        }
      }
    }
  };
  mergeBranches(allOf, true);
  mergeBranches(oneOf, false);
  mergeBranches(anyOf, false);
  return {
    ...rest,
    type: "object",
    properties,
    ...(required.size > 0 ? { required: [...required] } : {}),
  };
};

const MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4;

const withTailCacheBreakpoint = (
  messages: ReadonlyArray<AnthropicMessage>,
  remainingBudget: number,
): ReadonlyArray<AnthropicMessage> => {
  if (messages.length === 0 || remainingBudget <= 0) return messages;
  const lastIndex = messages.length - 1;
  const lastMessage = messages[lastIndex] as AnthropicMessage;
  let targetBlockIndex = -1;
  for (let i = lastMessage.content.length - 1; i >= 0; i -= 1) {
    const block = lastMessage.content[i];
    if (
      block !== undefined &&
      block.type !== "thinking" &&
      block.type !== "redacted_thinking"
    ) {
      if ("cache_control" in block && block.cache_control !== undefined) {
        return messages;
      }
      targetBlockIndex = i;
      break;
    }
  }
  if (targetBlockIndex < 0) return messages;
  const updatedContent = lastMessage.content.map((block, idx) =>
    idx === targetBlockIndex &&
    block.type !== "thinking" &&
    block.type !== "redacted_thinking"
      ? { ...block, cache_control: EPHEMERAL_CACHE_CONTROL }
      : block,
  );
  return messages.map((msg, idx) =>
    idx === lastIndex ? { ...msg, content: updatedContent } : msg,
  );
};

const enforceMaxMessageBreakpoints = (
  messages: ReadonlyArray<AnthropicMessage>,
  maxAllowed: number,
): {
  readonly messages: ReadonlyArray<AnthropicMessage>;
  readonly used: number;
} => {
  let used = 0;
  const normalized = messages.map((msg) => ({
    ...msg,
    content: msg.content.map((block) => {
      if (
        block.type !== "thinking" &&
        block.type !== "redacted_thinking" &&
        "cache_control" in block &&
        block.cache_control !== undefined
      ) {
        if (used < maxAllowed) {
          used += 1;
          return block;
        }
        const { cache_control: _dropped, ...rest } = block;
        return rest as AnthropicContentBlock;
      }
      return block;
    }),
  }));
  return { messages: normalized, used };
};

const thinkingConfigOf = (
  maxOutputTokens: number,
  reasoning?: ProviderReasoningConfig,
): Record<string, unknown> | undefined => {
  if (reasoning === undefined) {
    return undefined;
  }
  // Read dialect as string | undefined so it stays compatible before and after
  // ports widens ProviderReasoningConfig.dialect to include "anthropic".
  const dialect: string | undefined = reasoning.dialect;
  if (dialect !== "anthropic") {
    if (reasoning.enabled === false) {
      return undefined;
    }
    if (
      reasoning.enabled !== true &&
      !(
        (dialect === "deepseek" || dialect === "qwen") &&
        reasoning.effort !== undefined &&
        reasoning.effort !== "none"
      )
    ) {
      return undefined;
    }
  }
  if (
    reasoning.enabled === false ||
    (dialect === "anthropic" &&
      reasoning.effort === "none" &&
      reasoning.enabled !== true)
  ) {
    return { type: "disabled" };
  }
  if (maxOutputTokens <= 1024) {
    return undefined;
  }
  const desired = effortBudgetTokens(reasoning.effort);
  const reserveOutputTokens = Math.min(
    4096,
    Math.max(1024, Math.floor(maxOutputTokens * 0.25)),
  );
  const maxSafeBudget = Math.max(1024, maxOutputTokens - reserveOutputTokens);
  const budgetTokens = Math.max(
    1024,
    Math.min(desired, maxSafeBudget, maxOutputTokens - 1),
  );
  return { type: "enabled", budget_tokens: budgetTokens };
};

const mergeReasoningConfig = (
  configReasoning: ProviderReasoningConfig | undefined,
  effortOverride: PortableModelRequest["reasoningEffort"],
): ProviderReasoningConfig | undefined => {
  if (effortOverride === undefined) {
    return configReasoning;
  }
  if (configReasoning === undefined) {
    return {
      dialect: "anthropic",
      effort: effortOverride,
      enabled: effortOverride !== "none",
    };
  }
  return {
    ...configReasoning,
    effort: effortOverride,
    enabled: effortOverride !== "none",
  };
};

export const anthropicRequestBody = (
  modelRef: string,
  request: PortableModelRequest,
  reasoning?: ProviderReasoningConfig,
): Record<string, unknown> => {
  const { systemText, dynamicSystemText, messages } =
    lowerMessagesAndSystem(request);
  const effectiveReasoning = mergeReasoningConfig(
    reasoning,
    request.reasoningEffort,
  );
  const thinking = thinkingConfigOf(
    request.budget.maxOutputTokens,
    effectiveReasoning,
  );
  const hasTools = request.toolDefinitions.length > 0;
  const hasStaticSystem = systemText !== undefined;
  let remainingBreakpoints =
    MAX_ANTHROPIC_CACHE_BREAKPOINTS -
    (hasTools ? 1 : 0) -
    (hasStaticSystem ? 1 : 0);
  // Reserve 1 slot for the tail breakpoint when at least 1 slot remains so
  // Seg 2 explicit breakpoints never starve the append-only Seg 3 tail.
  const explicitMessageLimit = Math.max(0, remainingBreakpoints - 1);
  const { messages: boundedMessages, used: explicitUsed } =
    enforceMaxMessageBreakpoints(messages, explicitMessageLimit);
  remainingBreakpoints -= explicitUsed;
  const cachedMessages = withTailCacheBreakpoint(
    boundedMessages,
    remainingBreakpoints,
  );
  const systemBlocks = [
    ...(systemText !== undefined
      ? [
          {
            type: "text" as const,
            text: systemText,
            cache_control: EPHEMERAL_CACHE_CONTROL,
          },
        ]
      : []),
    ...(dynamicSystemText !== undefined
      ? [{ type: "text" as const, text: dynamicSystemText }]
      : []),
  ];

  return {
    model: modelRef,
    max_tokens: request.budget.maxOutputTokens,
    stream: true,
    ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
    messages: cachedMessages,
    ...(hasTools
      ? {
          tools: request.toolDefinitions.map((tool, index) => ({
            name: tool.name,
            description: tool.description,
            input_schema: normalizeTopLevelToolSchema(
              parseJsonObject(tool.schemaJson, "portable_tool_schema_invalid"),
            ),
            ...(index === request.toolDefinitions.length - 1
              ? { cache_control: EPHEMERAL_CACHE_CONTROL }
              : {}),
          })),
          ...(request.toolChoice === "none"
            ? { tool_choice: { type: "none" } }
            : {}),
        }
      : {}),
    ...(thinking !== undefined ? { thinking } : {}),
  };
};
