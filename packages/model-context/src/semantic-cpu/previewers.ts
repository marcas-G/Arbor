import { PREVIEW_MAX_CHARS } from "@arbor/domain";
import type { DeterministicPreviewer } from "@arbor/ports";

const decodeUtf8Pure = (
  bytes: Uint8Array,
  maxSliceBytes = 64 * 1024,
): string => {
  const len = Math.min(bytes.byteLength, maxSliceBytes);
  const chars: string[] = [];
  let i = 0;
  while (i < len) {
    const b0 = bytes[i] ?? 0;
    if (b0 < 0x80) {
      chars.push(String.fromCharCode(b0));
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < len) {
      const b1 = bytes[i + 1] ?? 0;
      chars.push(String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f)));
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < len) {
      const b1 = bytes[i + 1] ?? 0;
      const b2 = bytes[i + 2] ?? 0;
      chars.push(
        String.fromCharCode(
          ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f),
        ),
      );
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < len) {
      const b1 = bytes[i + 1] ?? 0;
      const b2 = bytes[i + 2] ?? 0;
      const b3 = bytes[i + 3] ?? 0;
      const cp =
        (((b0 & 0x07) << 18) |
          ((b1 & 0x3f) << 12) |
          ((b2 & 0x3f) << 6) |
          (b3 & 0x3f)) -
        0x10000;
      chars.push(
        String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)),
      );
      i += 4;
    } else {
      chars.push("\uFFFD");
      i += 1;
    }
  }
  return chars.join("");
};

const clampChars = (text: string, maxChars: number): string => {
  const limit = Math.max(32, Math.min(maxChars, PREVIEW_MAX_CHARS));
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 3))}...`;
};

const safeDecode = (bytes: Uint8Array, maxSliceBytes = 64 * 1024): string =>
  decodeUtf8Pure(bytes, maxSliceBytes);

const clampHeadTailChars = (
  text: string,
  maxChars: number,
  headRatio = 0.35,
): string => {
  const limit = Math.max(16, maxChars);
  if (text.length <= limit) return text;
  const marker = "\n...\n";
  const budget = Math.max(8, limit - marker.length);
  const headLen = Math.max(4, Math.floor(budget * headRatio));
  const tailLen = Math.max(4, budget - headLen);
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
};

const tryParseJsonObject = (text: string): Record<string, unknown> | null => {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON payload; fall back to plain-text preview.
  }
  return null;
};

export const shellOutputPreviewer: DeterministicPreviewer = {
  id: "shell_output",
  supports: (kind) =>
    kind === "shell_output" || kind === "shell" || kind === "command_output",
  preview: ({ bytes, maxChars }) => {
    const limit = Math.max(32, Math.min(maxChars, PREVIEW_MAX_CHARS));
    const text = safeDecode(bytes);
    const parsed = tryParseJsonObject(text);
    if (
      parsed !== null &&
      typeof parsed.exitCode === "number" &&
      (typeof parsed.stdout === "string" || typeof parsed.stderr === "string")
    ) {
      const stdout =
        typeof parsed.stdout === "string" ? parsed.stdout.trim() : "";
      const stderr =
        typeof parsed.stderr === "string" ? parsed.stderr.trim() : "";
      const timedOut = parsed.timedOut === true ? " TIMEOUT" : "";
      const header = `[shell exit=${parsed.exitCode}${timedOut}, ${bytes.byteLength}B, out=${stdout.length}c, err=${stderr.length}c]`;
      const bodyBudget = Math.max(24, limit - header.length - 1);
      const parts: string[] = [];
      if (stderr.length > 0 && stdout.length > 0) {
        const errBudget = Math.min(
          Math.floor(bodyBudget * 0.45),
          stderr.length + 8,
        );
        const outBudget = Math.max(16, bodyBudget - errBudget - 1);
        parts.push(
          `stderr: ${clampHeadTailChars(stderr, Math.max(16, errBudget - 8), 0.25)}`,
        );
        parts.push(
          `stdout: ${clampHeadTailChars(stdout, Math.max(16, outBudget - 8), 0.25)}`,
        );
      } else if (stderr.length > 0) {
        parts.push(
          `stderr: ${clampHeadTailChars(stderr, Math.max(16, bodyBudget - 8), 0.25)}`,
        );
      } else if (stdout.length > 0) {
        parts.push(clampHeadTailChars(stdout, bodyBudget, 0.3));
      }
      return clampChars(
        parts.length > 0 ? `${header}\n${parts.join("\n")}` : header,
        limit,
      );
    }
    const lines = text.split(/\r?\n/u);
    const totalLines = lines.length;
    const header = `[shell ${bytes.byteLength}B, ${totalLines} lines]`;
    const bodyBudget = Math.max(24, limit - header.length - 1);
    const trimmed = text.trim();
    const body = clampHeadTailChars(trimmed, bodyBudget, 0.35);
    return clampChars(`${header}\n${body}`.trim(), limit);
  },
};

export const jsonPreviewer: DeterministicPreviewer = {
  id: "json",
  supports: (kind, mediaType) =>
    kind === "json" ||
    kind === "structured_json" ||
    mediaType === "application/json",
  preview: ({ bytes, maxChars }) => {
    const text = safeDecode(bytes);
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) {
        const sample = parsed.length > 0 ? JSON.stringify(parsed[0]) : "empty";
        return clampChars(
          `[json array len=${parsed.length}, ${bytes.byteLength}B] first=${sample}`,
          maxChars,
        );
      }
      if (typeof parsed === "object" && parsed !== null) {
        const keys = Object.keys(parsed as Record<string, unknown>);
        return clampChars(
          `[json object keys=${keys.length} (${keys.slice(0, 10).join(", ")}), ${bytes.byteLength}B] ${text.slice(0, 180)}`,
          maxChars,
        );
      }
      return clampChars(
        `[json ${typeof parsed}, ${bytes.byteLength}B] ${String(parsed)}`,
        maxChars,
      );
    } catch {
      return clampChars(
        `[json-raw ${bytes.byteLength}B] ${text.slice(0, 260)}`,
        maxChars,
      );
    }
  },
};

export const diffPreviewer: DeterministicPreviewer = {
  id: "diff",
  supports: (kind) => kind === "diff" || kind === "unified_diff",
  preview: ({ bytes, maxChars }) => {
    const text = safeDecode(bytes);
    const lines = text.split(/\r?\n/u);
    const files: string[] = [];
    let added = 0;
    let removed = 0;
    for (const line of lines) {
      if (line.startsWith("+++ b/") || line.startsWith("+++ ")) {
        files.push(line.replace(/^\+\+\+\s+(?:b\/)?/u, ""));
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        added += 1;
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        removed += 1;
      }
    }
    const fileList =
      files.length > 0 ? files.slice(0, 6).join(", ") : "(no file headers)";
    return clampChars(
      `[diff ${bytes.byteLength}B, files=${files.length}, +${added}/-${removed}] ${fileList}`,
      maxChars,
    );
  },
};

export const codeTextPreviewer: DeterministicPreviewer = {
  id: "code_text",
  supports: (kind, mediaType) =>
    kind === "code_text" ||
    kind === "file_content" ||
    kind === "text" ||
    kind === "markdown" ||
    mediaType?.startsWith("text/") === true,
  preview: ({ bytes, maxChars }) => {
    const text = safeDecode(bytes);
    const parsed = tryParseJsonObject(text);
    const unwrapped =
      parsed !== null && typeof parsed.numberedText === "string"
        ? parsed.numberedText
        : parsed !== null && typeof parsed.content === "string"
          ? parsed.content
          : text;
    const fileLabel =
      parsed !== null &&
      typeof parsed.path === "string" &&
      parsed.path.length > 0
        ? `${parsed.path} `
        : "";
    const lines = unwrapped.split(/\r?\n/u);
    const head = lines.slice(0, 6).join("\n");
    return clampChars(
      `[text ${fileLabel}${bytes.byteLength}B, ${lines.length} lines]\n${head}`,
      maxChars,
    );
  },
};

export const binaryMediaPreviewer: DeterministicPreviewer = {
  id: "binary_media",
  supports: (kind, mediaType) =>
    kind === "binary_media" ||
    kind === "binary" ||
    kind === "image" ||
    (mediaType !== undefined &&
      (mediaType.startsWith("image/") ||
        mediaType === "application/octet-stream")),
  preview: ({ kind, bytes, maxChars }) =>
    clampChars(
      `[binary ${kind} ${bytes.byteLength}B; stored in .blobs, inspect via blob handle]`,
      maxChars,
    ),
};

export const BUILTIN_DETERMINISTIC_PREVIEWERS: ReadonlyArray<DeterministicPreviewer> =
  [
    shellOutputPreviewer,
    jsonPreviewer,
    diffPreviewer,
    codeTextPreviewer,
    binaryMediaPreviewer,
  ];

export const previewPayloadBytes = (input: {
  readonly kind: string;
  readonly bytes: Uint8Array;
  readonly mediaType?: string;
  readonly maxChars?: number;
  readonly extraPreviewers?: ReadonlyArray<DeterministicPreviewer>;
}): string => {
  const maxChars = input.maxChars ?? PREVIEW_MAX_CHARS;
  const registry = [
    ...(input.extraPreviewers ?? []),
    ...BUILTIN_DETERMINISTIC_PREVIEWERS,
  ];
  for (const previewer of registry) {
    if (previewer.supports(input.kind, input.mediaType)) {
      return clampChars(
        previewer.preview({
          kind: input.kind,
          bytes: input.bytes,
          maxChars,
        }),
        maxChars,
      );
    }
  }
  return clampChars(
    codeTextPreviewer.preview({
      kind: input.kind,
      bytes: input.bytes,
      maxChars,
    }),
    maxChars,
  );
};
