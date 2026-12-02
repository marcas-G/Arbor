import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { PortableModelRequest } from "@arbor/ports";
import { anthropicRequestBody } from "@arbor/provider-anthropic";
import { geminiRequestBody } from "@arbor/provider-gemini";
import { openAICompatibleRequestBody } from "@arbor/provider-openai";
import { openAIResponsesRequestBody } from "@arbor/provider-openai-responses";
import { readExecutor } from "@arbor/tool-runtime";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTarGzBuffer,
  listWorkspaceDirectory,
  makeFinOpsBudgetStore,
  readWorkspaceFileForViewer,
  storeUploadedAttachment,
} from "../src/transport/v1-workspace-files-handlers.js";

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const makeMultimodalRequest = (
  mediaType: string,
  base64Data?: string,
): PortableModelRequest => ({
  requestVersion: 2,
  operationKind: "Inference",
  modelRef: "test-model",
  instructions: [{ slotId: "sys", authorityRole: "A0", text: "System" }],
  inputItems: [
    { _tag: "Message", role: "user", text: "Inspect this file" },
    {
      _tag: "AttachmentRef",
      ref: "blob:sha1",
      mediaType,
      filename: mediaType === "application/pdf" ? "spec.pdf" : "ui.png",
      trust: "DataOnly",
      ...(base64Data !== undefined ? { base64Data } : {}),
    },
  ],
  toolDefinitions: [],
  outputContractRef: "agent-directive-v1",
  budget: { maxOutputTokens: 256 },
  cacheHints: [],
});

describe("Batch 2 (#212/#213): workspace files, archive, FinOps store & 4-provider multimodal", () => {
  const dirs: string[] = [];
  const makeTmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "arbor-b2-"));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uploads content-addressed attachments, browses/reads workspace files, builds valid tar.gz, and persists FinOps caps", () => {
    const root = makeTmp();
    const blobs = join(root, ".blobs");
    const uploaded = storeUploadedAttachment(blobs, {
      filename: "screen shot.png",
      mediaType: "image/png",
      base64Data: SAMPLE_PNG_BASE64,
    });
    expect(uploaded.ref).toMatch(/^blob:[0-9a-f]{64}$/);
    expect(uploaded.filename).toBe("screen_shot.png");

    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export const x = 1;\n");

    const tree = listWorkspaceDirectory(root, "");
    expect(tree.some((e) => e.name === "src" && e.kind === "directory")).toBe(
      true,
    );
    const viewed = readWorkspaceFileForViewer("ws_1", root, "src/index.ts");
    expect(viewed?.encoding).toBe("utf8");
    expect(viewed?.content).toContain("export const x = 1;");
    expect(
      readWorkspaceFileForViewer("ws_1", root, "../etc/passwd"),
    ).toBeNull();

    const tgz = createTarGzBuffer([
      { name: "src/index.ts", content: Buffer.from("export const x = 1;\n") },
    ]);
    const uncompressed = gunzipSync(tgz);
    expect(uncompressed.toString("utf8")).toContain("src/index.ts");

    const finops = makeFinOpsBudgetStore(root);
    const saved = finops.update({
      maxWorkCostUsd: 2.5,
      maxDailyCostUsd: 15,
      maxWorkTokens: 500_000,
    });
    expect(saved.maxWorkCostUsd).toBe(2.5);
    expect(finops.read().maxWorkTokens).toBe(500_000);
  });

  it("reads .ipynb notebooks structurally and PNG images as bounded media metadata via read@2", async () => {
    const root = makeTmp();
    writeFileSync(
      join(root, "analysis.ipynb"),
      JSON.stringify({
        cells: [
          { cell_type: "markdown", source: ["# Title\n", "Hello"] },
          {
            cell_type: "code",
            source: ["print(1+1)"],
            outputs: [{ text: ["2\n"] }],
          },
        ],
      }),
    );
    writeFileSync(
      join(root, "mock.png"),
      Buffer.from(SAMPLE_PNG_BASE64, "base64"),
    );
    const sandbox = {
      rootPath: root,
      mounts: [{ ref: "workspace", rootPath: root, access: "ReadOnly" }],
    } as never;

    const nbRes = await Effect.runPromise(
      readExecutor.execute({
        intent: {
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "analysis.ipynb" },
          }),
        } as never,
        sandbox,
      } as never),
    );
    expect(nbRes.observation.text).toContain("### Cell 1 [markdown]");
    expect(nbRes.observation.text).toContain("print(1+1)");
    expect(nbRes.observation.text).toContain("--- Output ---");

    const pngRes = await Effect.runPromise(
      readExecutor.execute({
        intent: {
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "mock.png" },
          }),
        } as never,
        sandbox,
      } as never),
    );
    expect(pngRes.observation.text).toContain("image/png");
    expect(pngRes.observation.text).toContain(SAMPLE_PNG_BASE64);
  });

  it("lowers materialized Vision & PDF AttachmentRefs natively across all 4 provider adapters", () => {
    const anthImg = anthropicRequestBody(
      "claude-sonnet-4",
      makeMultimodalRequest("image/png", SAMPLE_PNG_BASE64),
    );
    expect(JSON.stringify(anthImg.messages)).toContain('"type":"image"');

    const anthPdf = anthropicRequestBody(
      "claude-sonnet-4",
      makeMultimodalRequest("application/pdf", "JVBERi0xLjQ="),
    );
    expect(JSON.stringify(anthPdf.messages)).toContain('"type":"document"');

    const oaiRespImg = openAIResponsesRequestBody(
      "gpt-5",
      makeMultimodalRequest("image/png", SAMPLE_PNG_BASE64),
    );
    expect(JSON.stringify(oaiRespImg.input)).toContain('"type":"input_image"');

    const oaiRespPdf = openAIResponsesRequestBody(
      "gpt-5",
      makeMultimodalRequest("application/pdf", "JVBERi0xLjQ="),
    );
    expect(JSON.stringify(oaiRespPdf.input)).toContain('"type":"input_file"');

    const oaiCompatImg = openAICompatibleRequestBody(
      "gpt-4o",
      makeMultimodalRequest("image/png", SAMPLE_PNG_BASE64),
    );
    expect(JSON.stringify(oaiCompatImg.messages)).toContain(
      '"type":"image_url"',
    );

    const gemImg = geminiRequestBody(
      "gemini-2.5-pro",
      makeMultimodalRequest("image/png", SAMPLE_PNG_BASE64),
    );
    expect(JSON.stringify(gemImg.contents)).toContain('"inlineData"');

    // Unmaterialized bare AttachmentRef remains fail-closed
    expect(() =>
      geminiRequestBody("gemini-2.5-pro", makeMultimodalRequest("image/png")),
    ).toThrow();
  });
});
