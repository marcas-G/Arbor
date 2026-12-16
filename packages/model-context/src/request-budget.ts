import type {
  ModelFacingControlToolDefinition,
  ModelFacingToolDefinition,
  PortableInputItem,
  PortableLegacyMessage,
} from "@arbor/ports";
import type { InstructionFragment } from "./prompt.js";

const CODE_SYMBOL_SET = new Set([
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
  ";",
  ":",
  ",",
  "=",
  "<",
  ">",
  "+",
  "-",
  "*",
  "/",
  "&",
  "|",
  "!",
  "?",
  "~",
  "^",
  "@",
  "#",
  "$",
  "%",
  "\\",
  "`",
  '"',
  "'",
]);

const clampCalibrationFactor = (factor: number): number =>
  Number.isFinite(factor) ? Math.min(4, Math.max(0.5, factor)) : 1;

/**
 * Compute a bounded calibration multiplier from real provider-observed input
 * token usage vs. prior estimated tokens (optional EMA smoothing).
 */
export const computeTokenCalibrationFactor = (input: {
  readonly estimatedTokens: number;
  readonly providerObservedTokens: number;
  readonly previousFactor?: number;
}): number => {
  if (
    !Number.isFinite(input.estimatedTokens) ||
    !Number.isFinite(input.providerObservedTokens) ||
    input.estimatedTokens <= 0 ||
    input.providerObservedTokens <= 0
  ) {
    return clampCalibrationFactor(input.previousFactor ?? 1);
  }
  const observedRatio = clampCalibrationFactor(
    input.providerObservedTokens / input.estimatedTokens,
  );
  if (input.previousFactor === undefined) {
    return observedRatio;
  }
  return clampCalibrationFactor(
    input.previousFactor * 0.6 + observedRatio * 0.4,
  );
};

/**
 * Script- and code-aware token estimator:
 * - CJK / full-width codepoints (>= 0x3000): ~1.35 tokens/char
 * - Other non-ASCII (>= 0x80): ~0.6 tokens/char
 * - Code punctuation/operators: ~0.5 tokens/char
 * - Plain ASCII prose/alphanumerics: ~0.25 tokens/char (chars/4)
 */
export const estimateTextTokens = (
  text: string,
  calibrationFactor = 1,
): number => {
  if (text.length === 0) return 1;
  let units = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0x3000) {
      units += 1.35;
    } else if (code >= 0x80) {
      units += 0.6;
    } else if (CODE_SYMBOL_SET.has(text[index] as string)) {
      units += 0.5;
    } else {
      units += 0.25;
    }
  }
  return Math.max(
    1,
    Math.ceil(units * clampCalibrationFactor(calibrationFactor)),
  );
};

const extractTextArray = (value: unknown): ReadonlyArray<string> => {
  if (!Array.isArray(value)) return [];
  const texts: string[] = [];
  for (const part of value) {
    if (
      typeof part === "object" &&
      part !== null &&
      "text" in part &&
      typeof (part as { readonly text?: unknown }).text === "string"
    ) {
      texts.push((part as { readonly text: string }).text);
    }
  }
  return texts;
};

const estimateReasoningAttachmentTokens = (
  opaquePayload: string,
  calibrationFactor: number,
): number => {
  const factor = clampCalibrationFactor(calibrationFactor);
  const lines = opaquePayload
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return 4;
  }
  let total = 0;
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      total += 4 + estimateTextTokens(line, factor);
      continue;
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      total += 4 + estimateTextTokens(line, factor);
      continue;
    }
    const record = parsed as Record<string, unknown>;
    const visibleParts: string[] = [
      ...extractTextArray(record.content),
      ...extractTextArray(record.summary),
      ...extractTextArray(record.parts),
    ];
    if (typeof record.thinking === "string" && record.thinking.length > 0) {
      visibleParts.push(record.thinking);
    }
    if (visibleParts.length > 0) {
      total += 4 + estimateTextTokens(visibleParts.join("\n"), factor);
      continue;
    }
    const opaqueCiphertext =
      typeof record.encrypted_content === "string" &&
      record.encrypted_content.length > 0
        ? record.encrypted_content
        : typeof record.data === "string" && record.data.length > 0
          ? record.data
          : undefined;
    if (opaqueCiphertext !== undefined) {
      total +=
        4 + Math.max(16, Math.ceil(opaqueCiphertext.length * 0.2 * factor));
      continue;
    }
    total += 4 + estimateTextTokens(line, factor);
  }
  return total;
};

export const estimatePortableInputItemTokens = (
  item: PortableInputItem,
  calibrationFactor = 1,
): number => {
  if (item._tag === "ReasoningAttachment") {
    return estimateReasoningAttachmentTokens(
      item.opaquePayload,
      calibrationFactor,
    );
  }
  if (
    item._tag === "AttachmentRef" &&
    typeof item.base64Data === "string" &&
    item.base64Data.length > 0
  ) {
    if (item.mediaType.startsWith("image/")) {
      return 1600;
    }
    if (item.mediaType === "application/pdf") {
      return Math.min(
        16_000,
        Math.max(1600, Math.ceil(item.base64Data.length / 256)),
      );
    }
  }
  return 4 + estimateTextTokens(JSON.stringify(item), calibrationFactor);
};

export const estimateFixedRequestTokens = (input: {
  readonly instructions: ReadonlyArray<InstructionFragment>;
  readonly instructionContents?: ReadonlyMap<string, string>;
  readonly messages: ReadonlyArray<PortableLegacyMessage>;
  readonly inputItems?: ReadonlyArray<PortableInputItem>;
  readonly excludedInputItemIndexes?: ReadonlyArray<number>;
  readonly tools: ReadonlyArray<ModelFacingToolDefinition>;
  readonly controlTools: ReadonlyArray<ModelFacingControlToolDefinition>;
  readonly calibrationFactor?: number;
}): number => {
  const factor = clampCalibrationFactor(input.calibrationFactor ?? 1);
  const instructionTokens = input.instructions.reduce(
    (sum, fragment) =>
      sum +
      estimateTextTokens(
        input.instructionContents?.get(fragment.contentRef) ??
          fragment.contentRef,
        factor,
      ),
    0,
  );
  const messageTokens = input.messages.reduce(
    (sum, message) => sum + 4 + estimateTextTokens(message.text, factor),
    0,
  );
  const excludedInputItemIndexes = new Set(
    input.excludedInputItemIndexes ?? [],
  );
  const inputItemTokens = (input.inputItems ?? []).reduce(
    (sum, item, index) =>
      excludedInputItemIndexes.has(index)
        ? sum
        : sum + estimatePortableInputItemTokens(item, factor),
    0,
  );
  const toolTokens = [...input.tools, ...input.controlTools].reduce(
    (sum, tool) =>
      sum +
      estimateTextTokens(tool.name, factor) +
      estimateTextTokens(tool.description, factor) +
      estimateTextTokens(tool.schemaJson, factor),
    0,
  );
  return instructionTokens + messageTokens + inputItemTokens + toolTokens;
};
