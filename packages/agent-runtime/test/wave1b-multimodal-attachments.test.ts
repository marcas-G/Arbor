import { parse, WorkspaceId } from "@arbor/domain";
import { estimatePortableInputItemTokens } from "@arbor/model-context";
import type { ModelCapability, PortableInputItem } from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { boundCompactionInputItems } from "../src/compaction-input-bounds.js";
import { expandMultimodalInputItems } from "../src/decision/context/multimodal-attachments.js";

const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const shaA = "a".repeat(64);
const shaB = "b".repeat(64);
const pngBytes = Buffer.from("fake-png-binary-payload-1234", "utf8");

const multimodalCapability: ModelCapability = {
  modelRef: "model-anthropic",
  family: "anthropic",
  contextWindow: 200000,
  outputCeiling: 16384,
  toolProtocol: "json",
  portableRequestCompatibility: {
    operationKinds: ["Inference", "CompactionSummary"],
    inputItemKinds: [
      "Message",
      "ToolCall",
      "ToolResult",
      "ControlResult",
      "ContextUpdate",
      "ReasoningAttachment",
      "AttachmentRef",
    ],
  },
  capabilities: ["text", "tools", "reasoning"],
};

const textOnlyCapability: ModelCapability = {
  modelRef: "model-text-only",
  family: "custom",
  contextWindow: 128000,
  outputCeiling: 8192,
  toolProtocol: "json",
  portableRequestCompatibility: {
    operationKinds: ["Inference", "CompactionSummary"],
    inputItemKinds: ["Message", "ToolCall", "ToolResult"],
  },
  capabilities: ["text", "tools"],
};

describe("Wave 1B — multimodal AttachmentRef expansion, budgeting, and compaction bounds", () => {
  it("expands composer [Attachment ...] markers for AttachmentRef-capable models and preserves compressibility alignment", async () => {
    const inputItems: ReadonlyArray<PortableInputItem> = [
      {
        _tag: "Message",
        role: "user",
        text: `[Attachment ui.png (image/png, blob:${shaA})]\n\nCheck this layout`,
      },
      {
        _tag: "Message",
        role: "assistant",
        text: "Looking closely.",
      },
      {
        _tag: "Message",
        role: "user",
        text: "Latest turn without attachment",
      },
    ];

    const expanded = await Effect.runPromise(
      expandMultimodalInputItems({
        inputItems,
        historySourceRefs: ["turn-0", "turn-1", "turn-2"],
        compressibleHistoryIndexes: [0, 1],
        capability: multimodalCapability,
        workspaceId,
        loadAttachmentBlob: (sha) => (sha === shaA ? pngBytes : undefined),
      }),
    );

    expect(expanded.inputItems).toHaveLength(4);
    expect(expanded.inputItems[1]).toEqual({
      _tag: "AttachmentRef",
      ref: `blob:${shaA}`,
      mediaType: "image/png",
      filename: "ui.png",
      trust: "DataOnly",
      base64Data: pngBytes.toString("base64"),
    });
    expect(expanded.compressibleHistoryIndexes).toEqual([0, 1, 2]);
    expect(expanded.historySourceRefs).toEqual([
      "turn-0",
      `attachment:turn-0:${shaA.slice(0, 12)}`,
      "turn-1",
      "turn-2",
    ]);

    const skipped = await Effect.runPromise(
      expandMultimodalInputItems({
        inputItems,
        historySourceRefs: ["turn-0", "turn-1", "turn-2"],
        compressibleHistoryIndexes: [0, 1],
        capability: textOnlyCapability,
        workspaceId,
        loadAttachmentBlob: () => pngBytes,
      }),
    );
    expect(skipped.inputItems).toHaveLength(3);
  });

  it("expands both inline <=16 KiB and >16 KiB workspace read image results via loadWorkspaceMediaBlob", async () => {
    const mediaLoader = vi.fn((_wsId, path: string, expectedSha: string) =>
      path === "assets/hero.png" && expectedSha === shaB
        ? Effect.succeed(pngBytes)
        : Effect.succeed(undefined),
    );

    const inputItems: ReadonlyArray<PortableInputItem> = [
      {
        _tag: "ToolResult",
        callRef: "call_inline",
        toolName: "read",
        status: "Succeeded",
        observationRef: "obs_inline",
        artifactRefs: [],
        outputText: JSON.stringify({
          text: JSON.stringify({
            mediaType: "image/png",
            mediaPath: "assets/small.png",
            byteSize: 8,
            sha256: shaA,
            inlineIncluded: true,
            base64Data: pngBytes.toString("base64"),
          }),
          truncated: false,
          byteSize: 8,
        }),
        truncated: false,
      },
      {
        _tag: "ToolResult",
        callRef: "call_large",
        toolName: "read",
        status: "Succeeded",
        observationRef: "obs_large",
        artifactRefs: [],
        outputText: JSON.stringify({
          text: JSON.stringify({
            mediaType: "image/png",
            mediaPath: "assets/hero.png",
            byteSize: 40_000,
            sha256: shaB,
            inlineIncluded: false,
          }),
          truncated: true,
          byteSize: 40_000,
        }),
        truncated: true,
      },
    ];

    const expanded = await Effect.runPromise(
      expandMultimodalInputItems({
        inputItems,
        historySourceRefs: ["r0", "r1"],
        compressibleHistoryIndexes: [0],
        capability: multimodalCapability,
        workspaceId,
        loadWorkspaceMediaBlob: mediaLoader,
      }),
    );

    expect(mediaLoader).toHaveBeenCalledTimes(1);
    expect(expanded.inputItems).toHaveLength(4);
    expect(expanded.inputItems[2]).toMatchObject({
      _tag: "AttachmentRef",
      mediaType: "image/png",
      filename: "assets/small.png",
      base64Data: pngBytes.toString("base64"),
    });
    expect(expanded.inputItems[3]).toMatchObject({
      _tag: "AttachmentRef",
      mediaType: "image/png",
      filename: "assets/hero.png",
      base64Data: pngBytes.toString("base64"),
    });
    expect(expanded.compressibleHistoryIndexes).toEqual([0, 2]);
    expect(
      (expanded.inputItems[0] as { outputText?: string } | undefined)
        ?.outputText,
    ).not.toContain("base64Data");
    expect(
      (expanded.inputItems[0] as { outputText?: string } | undefined)
        ?.outputText,
    ).toContain('"attachedAsMultimodal":true');
  });

  it("budgets native images cleanly and strips base64Data during compaction", () => {
    const bigBase64 = "A".repeat(200_000);
    const imgItem: PortableInputItem = {
      _tag: "AttachmentRef",
      ref: `blob:${shaA}`,
      mediaType: "image/png",
      filename: "screenshot.png",
      trust: "DataOnly",
      base64Data: bigBase64,
    };

    expect(estimatePortableInputItemTokens(imgItem)).toBe(1600);

    const pdfItem: PortableInputItem = {
      _tag: "AttachmentRef",
      ref: `blob:${shaB}`,
      mediaType: "application/pdf",
      filename: "spec.pdf",
      trust: "DataOnly",
      base64Data: bigBase64,
    };
    expect(estimatePortableInputItemTokens(pdfItem)).toBe(1600);

    const bounded = boundCompactionInputItems([imgItem], 24_000);
    expect(bounded).toHaveLength(1);
    expect(bounded[0]).toMatchObject({
      _tag: "AttachmentRef",
      ref: `blob:${shaA}`,
      mediaType: "image/png",
      filename: "screenshot.png",
    });
    expect(
      (bounded[0] as { base64Data?: unknown } | undefined)?.base64Data,
    ).toBeUndefined();
    expect(
      (bounded[0] as { textExcerpt?: string } | undefined)?.textExcerpt,
    ).toContain("omitted during compaction");
  });
});
