import type { Execution } from "@arbor/domain";
import type { ModelCapability, PortableInputItem } from "@arbor/ports";
import { Effect } from "effect";
import type { ModelDecisionOptions } from "../contract.js";

const NATIVE_MULTIMODAL_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
]);

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_MESSAGE = 4;
const ATTACHMENT_PREFIX = "[Attachment ";
const SHA256_LOWER_RE = /^[0-9a-f]{64}$/u;

interface ParsedAttachmentMarker {
  readonly filename: string;
  readonly mediaType: string;
  readonly sha: string;
}

const parseAttachmentMarkers = (
  text: string,
): readonly ParsedAttachmentMarker[] => {
  const markers: ParsedAttachmentMarker[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(ATTACHMENT_PREFIX, cursor);
    if (start < 0) break;
    const closeBracket = text.indexOf("]", start + ATTACHMENT_PREFIX.length);
    if (closeBracket < 0) break;
    cursor = closeBracket + 1;
    const inner = text.slice(start + ATTACHMENT_PREFIX.length, closeBracket);
    if (inner.includes("\n") || inner.includes("\r") || !inner.endsWith(")")) {
      continue;
    }
    const openParen = inner.lastIndexOf(" (");
    if (openParen <= 0) continue;
    const filename = inner.slice(0, openParen).trim();
    const meta = inner.slice(openParen + 2, -1);
    const commaIdx = meta.lastIndexOf(",");
    if (commaIdx <= 0) continue;
    const mediaType = meta.slice(0, commaIdx).trim().toLowerCase();
    const blobPart = meta.slice(commaIdx + 1).trim();
    if (!blobPart.toLowerCase().startsWith("blob:")) continue;
    const sha = blobPart.slice("blob:".length).trim().toLowerCase();
    if (filename.length === 0 || !SHA256_LOWER_RE.test(sha)) continue;
    markers.push({ filename, mediaType, sha });
  }
  return markers;
};

export const capabilitySupportsAttachmentRef = (
  capability: ModelCapability | undefined,
): boolean =>
  capability?.portableRequestCompatibility === undefined ||
  capability.portableRequestCompatibility.inputItemKinds.includes(
    "AttachmentRef",
  );

const appendUserAttachmentRefs = (input: {
  readonly text: string;
  readonly sourceRef: string;
  readonly isCompressible: boolean;
  readonly loadAttachmentBlob: NonNullable<
    ModelDecisionOptions["loadAttachmentBlob"]
  >;
  readonly outItems: PortableInputItem[];
  readonly outRefs: string[];
  readonly outCompressible: number[];
}): void => {
  const seenShas = new Set<string>();
  for (const { filename, mediaType, sha } of parseAttachmentMarkers(
    input.text,
  )) {
    if (seenShas.size >= MAX_ATTACHMENTS_PER_MESSAGE) break;
    if (
      !NATIVE_MULTIMODAL_MEDIA_TYPES.has(mediaType) ||
      seenShas.has(sha) ||
      filename.length === 0
    ) {
      continue;
    }
    const bytes = input.loadAttachmentBlob(sha);
    if (
      bytes === undefined ||
      bytes.byteLength === 0 ||
      bytes.byteLength > MAX_ATTACHMENT_BYTES
    ) {
      continue;
    }
    seenShas.add(sha);
    const nextIndex = input.outItems.length;
    input.outItems.push({
      _tag: "AttachmentRef",
      ref: `blob:${sha}`,
      mediaType,
      filename,
      trust: "DataOnly",
      base64Data: Buffer.from(bytes).toString("base64"),
    });
    input.outRefs.push(`attachment:${input.sourceRef}:${sha.slice(0, 12)}`);
    if (input.isCompressible) {
      input.outCompressible.push(nextIndex);
    }
  }
};

const parseReadMediaInner = (
  outputText: string,
): {
  readonly mediaType?: string;
  readonly mediaPath?: string;
  readonly sha256?: string;
  readonly base64Data?: string;
} | null => {
  try {
    const outer = JSON.parse(outputText) as { readonly text?: unknown };
    if (
      typeof outer !== "object" ||
      outer === null ||
      typeof outer.text !== "string"
    ) {
      return null;
    }
    const inner = JSON.parse(outer.text) as {
      readonly mediaType?: unknown;
      readonly mediaPath?: unknown;
      readonly sha256?: unknown;
      readonly base64Data?: unknown;
    };
    if (typeof inner !== "object" || inner === null) return null;
    return {
      ...(typeof inner.mediaType === "string"
        ? { mediaType: inner.mediaType }
        : {}),
      ...(typeof inner.mediaPath === "string"
        ? { mediaPath: inner.mediaPath }
        : {}),
      ...(typeof inner.sha256 === "string" ? { sha256: inner.sha256 } : {}),
      ...(typeof inner.base64Data === "string"
        ? { base64Data: inner.base64Data }
        : {}),
    };
  } catch {
    return null;
  }
};

/** Expand user `[Attachment ... (mime, blob:<sha>)]` markers and `read`
 * binary image/PDF tool results into native `PortableAttachmentRef` items for
 * multimodal-capable endpoints while keeping compressibility index mapping intact. */
export const expandMultimodalInputItems = (input: {
  readonly inputItems: ReadonlyArray<PortableInputItem>;
  readonly historySourceRefs: ReadonlyArray<string>;
  readonly compressibleHistoryIndexes: ReadonlyArray<number>;
  readonly capability: ModelCapability | undefined;
  readonly workspaceId: Execution["workspaceId"];
  readonly loadAttachmentBlob?: ModelDecisionOptions["loadAttachmentBlob"];
  readonly loadWorkspaceMediaBlob?: ModelDecisionOptions["loadWorkspaceMediaBlob"];
}): Effect.Effect<{
  readonly inputItems: PortableInputItem[];
  readonly historySourceRefs: string[];
  readonly compressibleHistoryIndexes: number[];
}> => {
  if (!capabilitySupportsAttachmentRef(input.capability)) {
    return Effect.succeed({
      inputItems: [...input.inputItems],
      historySourceRefs: [...input.historySourceRefs],
      compressibleHistoryIndexes: [...input.compressibleHistoryIndexes],
    });
  }

  return Effect.gen(function* () {
    const compressibleSet = new Set(input.compressibleHistoryIndexes);
    const outItems: PortableInputItem[] = [];
    const outRefs: string[] = [];
    const outCompressible: number[] = [];
    const pendingToolAttachments: Array<{
      readonly item: PortableInputItem;
      readonly sourceRef: string;
      readonly isCompressible: boolean;
    }> = [];

    const flushPendingToolAttachments = (): void => {
      for (const pending of pendingToolAttachments.splice(0)) {
        const attachmentIndex = outItems.length;
        outItems.push(pending.item);
        outRefs.push(pending.sourceRef);
        if (pending.isCompressible) {
          outCompressible.push(attachmentIndex);
        }
      }
    };

    for (let i = 0; i < input.inputItems.length; i += 1) {
      const item = input.inputItems[i];
      if (item === undefined) continue;
      const sourceRef = input.historySourceRefs[i] ?? `input:${i}`;
      const isCompressible = compressibleSet.has(i);

      if (item._tag !== "ToolResult" && item._tag !== "ControlResult") {
        flushPendingToolAttachments();
      }

      const newIndex = outItems.length;
      outItems.push(item);
      outRefs.push(sourceRef);
      if (isCompressible) {
        outCompressible.push(newIndex);
      }

      if (
        item._tag === "Message" &&
        item.role === "user" &&
        input.loadAttachmentBlob !== undefined
      ) {
        appendUserAttachmentRefs({
          text: item.text,
          sourceRef,
          isCompressible,
          loadAttachmentBlob: input.loadAttachmentBlob,
          outItems,
          outRefs,
          outCompressible,
        });
        continue;
      }

      if (item._tag === "ToolResult" && item.toolName === "read") {
        const media = parseReadMediaInner(item.outputText);
        if (media?.mediaType === undefined) continue;
        const normalizedMime = media.mediaType.trim().toLowerCase();
        if (!NATIVE_MULTIMODAL_MEDIA_TYPES.has(normalizedMime)) continue;

        let base64Data =
          media.base64Data !== undefined && media.base64Data.length > 0
            ? media.base64Data
            : undefined;
        if (
          base64Data === undefined &&
          media.mediaPath !== undefined &&
          media.sha256 !== undefined &&
          input.loadWorkspaceMediaBlob !== undefined
        ) {
          const bytes = yield* input.loadWorkspaceMediaBlob(
            input.workspaceId,
            media.mediaPath,
            media.sha256,
          );
          if (
            bytes !== undefined &&
            bytes.byteLength > 0 &&
            bytes.byteLength <= MAX_ATTACHMENT_BYTES
          ) {
            base64Data = Buffer.from(bytes).toString("base64");
          }
        }
        if (base64Data !== undefined) {
          outItems[newIndex] = {
            ...item,
            outputText: JSON.stringify({
              mediaType: normalizedMime,
              ...(media.mediaPath !== undefined
                ? { mediaPath: media.mediaPath }
                : {}),
              ...(media.sha256 !== undefined ? { sha256: media.sha256 } : {}),
              attachedAsMultimodal: true,
            }),
          };
          // Defer appending tool media attachments until the end of the contiguous
          // ToolResult/ControlResult block so multi-tool pairing invariants hold.
          pendingToolAttachments.push({
            item: {
              _tag: "AttachmentRef",
              ref: `read:${media.sha256 ?? item.callRef}`,
              mediaType: normalizedMime,
              ...(media.mediaPath !== undefined
                ? { filename: media.mediaPath }
                : {}),
              trust: "DataOnly",
              base64Data,
            },
            sourceRef: `tool-attachment:${sourceRef}`,
            isCompressible,
          });
        }
      }
    }
    flushPendingToolAttachments();

    return {
      inputItems: outItems,
      historySourceRefs: outRefs,
      compressibleHistoryIndexes: outCompressible,
    };
  });
};
