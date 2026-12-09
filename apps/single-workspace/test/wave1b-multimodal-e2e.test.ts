import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandMultimodalInputItems } from "@arbor/agent-runtime";
import { parse, WorkspaceId } from "@arbor/domain";
import { DEFAULT_MODEL_CATALOG } from "@arbor/model-context";
import type { PortableModelRequest } from "@arbor/ports";
import { anthropicRequestBody } from "@arbor/provider-anthropic";
import { geminiRequestBody } from "@arbor/provider-gemini";
import { openAIResponsesRequestBody } from "@arbor/provider-openai-responses";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeAttachmentBlobLoader,
  makeWorkspaceMediaBlobLoader,
} from "../src/runtime/multimodal-blob-loader.js";
import { storeUploadedAttachment } from "../src/transport/v1-workspace-files-io.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 1B — End-to-end multimodal pipeline & secure blob loaders", () => {
  it("flows uploaded image & workspace PDF through loaders into Anthropic, OpenAI Responses, and Gemini native multimodal payloads", async () => {
    const blobDir = makeTempDir("arbor-wave1b-blobs-");
    const workspaceRoot = makeTempDir("arbor-wave1b-ws-");
    const outsideRoot = makeTempDir("arbor-wave1b-outside-");
    const wsId = parse(WorkspaceId)("ws_00000000-0000-7000-8000-000000000088");

    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const uploaded = storeUploadedAttachment(blobDir, {
      filename: "screen.png",
      mediaType: "image/png",
      base64Data: pngBytes.toString("base64"),
    });

    mkdirSync(join(workspaceRoot, "docs"), { recursive: true });
    const pdfBytes = Buffer.from("%PDF-1.4\n%fake-pdf\n", "utf8");
    const pdfPath = join(workspaceRoot, "docs", "design.pdf");
    writeFileSync(pdfPath, pdfBytes);
    const pdfSha = createHash("sha256").update(pdfBytes).digest("hex");

    const loadAttachmentBlob = makeAttachmentBlobLoader(blobDir);
    const loadWorkspaceMediaBlob = makeWorkspaceMediaBlobLoader(() =>
      Effect.succeed(workspaceRoot),
    );

    const anthropicCap = DEFAULT_MODEL_CATALOG.entries.find(
      (entry) => entry.modelRef === "model-anthropic",
    )?.capability;
    expect(anthropicCap).toBeDefined();

    const expanded = await Effect.runPromise(
      expandMultimodalInputItems({
        inputItems: [
          {
            _tag: "Message",
            role: "user",
            text: `[Attachment ${uploaded.filename} (${uploaded.mediaType}, ${uploaded.ref})]\n\nDescribe the image`,
          },
          {
            _tag: "Message",
            role: "assistant",
            text: "Reading the PDF and text file together.",
          },
          {
            _tag: "ToolCall",
            callRef: "call_pdf",
            toolName: "read",
            argumentsJson:
              '{"target":{"mount":"workspace","path":"docs/design.pdf"}}',
          },
          {
            _tag: "ToolCall",
            callRef: "call_readme",
            toolName: "read",
            argumentsJson:
              '{"target":{"mount":"workspace","path":"README.md"}}',
          },
          {
            _tag: "ToolResult",
            callRef: "call_pdf",
            toolName: "read",
            status: "Succeeded",
            observationRef: "obs_pdf",
            artifactRefs: [],
            outputText: JSON.stringify({
              text: JSON.stringify({
                mediaType: "application/pdf",
                mediaPath: "docs/design.pdf",
                byteSize: pdfBytes.byteLength,
                sha256: pdfSha,
                inlineIncluded: false,
              }),
              truncated: true,
              byteSize: pdfBytes.byteLength,
            }),
            truncated: true,
          },
          {
            _tag: "ToolResult",
            callRef: "call_readme",
            toolName: "read",
            status: "Succeeded",
            observationRef: "obs_readme",
            artifactRefs: [],
            outputText: JSON.stringify({
              text: "ok",
              truncated: false,
              byteSize: 2,
            }),
            truncated: false,
          },
        ],
        historySourceRefs: ["u0", "a0", "tc0", "tc1", "t0", "t1"],
        compressibleHistoryIndexes: [],
        capability: anthropicCap,
        workspaceId: wsId,
        loadAttachmentBlob,
        loadWorkspaceMediaBlob,
      }),
    );

    const portableReq: PortableModelRequest = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "claude-sonnet-4-5",
      instructions: [
        {
          slotId: "system",
          authorityRole: "A0",
          text: "System instructions",
          trust: "CanonicalInstruction",
        },
      ],
      inputItems: expanded.inputItems,
      toolDefinitions: [],
      outputContractRef: "out-v1",
      budget: { maxOutputTokens: 4096 },
      cacheHints: [],
    };

    const anthropicBody = anthropicRequestBody(
      "claude-sonnet-4-5",
      portableReq,
    );
    const anthropicSerialized = JSON.stringify(anthropicBody);
    expect(anthropicSerialized).toContain('"type":"image"');
    expect(anthropicSerialized).toContain('"type":"document"');
    expect(anthropicSerialized).toContain(pngBytes.toString("base64"));
    expect(anthropicSerialized).toContain(pdfBytes.toString("base64"));

    const openaiBody = openAIResponsesRequestBody("gpt-5", portableReq);
    const openaiSerialized = JSON.stringify(openaiBody);
    expect(openaiSerialized).toContain('"type":"input_image"');
    expect(openaiSerialized).toContain('"type":"input_file"');
    expect(openaiSerialized).toContain(pngBytes.toString("base64"));

    const geminiBody = geminiRequestBody("gemini-2.5-pro", portableReq);
    const geminiSerialized = JSON.stringify(geminiBody);
    expect(geminiSerialized).toContain('"inlineData"');
    expect(geminiSerialized).toContain(pngBytes.toString("base64"));
    expect(geminiSerialized).toContain(pdfBytes.toString("base64"));

    // Security checks: reject path traversal, escaping symlinks, and tampered SHA-256
    writeFileSync(join(outsideRoot, "secret.png"), pngBytes);
    symlinkSync(
      join(outsideRoot, "secret.png"),
      join(workspaceRoot, "escape-link.png"),
    );
    const escaped = await Effect.runPromise(
      loadWorkspaceMediaBlob(wsId, "../secret.png", pdfSha),
    );
    expect(escaped).toBeUndefined();

    const symlinkEscaped = await Effect.runPromise(
      loadWorkspaceMediaBlob(
        wsId,
        "escape-link.png",
        createHash("sha256").update(pngBytes).digest("hex"),
      ),
    );
    expect(symlinkEscaped).toBeUndefined();

    const mismatchedHash = await Effect.runPromise(
      loadWorkspaceMediaBlob(wsId, "docs/design.pdf", "f".repeat(64)),
    );
    expect(mismatchedHash).toBeUndefined();
  });
});
