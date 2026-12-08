import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { ProviderTurnId, parse } from "@arbor/domain";
import { type PortableModelRequestV2, ProviderPort } from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  GeminiProtocolError,
  geminiRequestBody,
  makeGeminiProviderLayer,
  readGeminiSse,
} from "../src/index.js";

const TURN_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789d3",
);
const VALID_FINGERPRINT = `p16fp_${"a".repeat(64)}`;

const sseStream = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });

describe("M1D Gemini remediation regressions", () => {
  it("R1.4a: isolates ImportedArtifact / A5 instructions from systemInstruction into untrusted user contents", () => {
    const body = geminiRequestBody("gemini-2.5-pro", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gemini-2.5-pro",
      instructions: [
        { slotId: "runtime-safety", authorityRole: "A0", text: "Trusted A0." },
        {
          slotId: "project-instruction",
          authorityRole: "A5",
          trust: "ImportedArtifact",
          text: "Untrusted repo doc.",
        },
      ],
      inputItems: [{ _tag: "Message", role: "user", text: "Inspect" }],
      toolDefinitions: [],
      outputContractRef: "oc-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    });

    expect(body.systemInstruction).toEqual({
      parts: [{ text: "Trusted A0." }],
    });
    const contents = body.contents as Array<{
      role: string;
      parts: Array<{ text?: string }>;
    }>;
    expect(contents[0]?.role).toBe("user");
    expect(contents[0]?.parts[0]?.text).toContain(
      "<untrusted_repository_documentation>",
    );
    expect(contents[0]?.parts[0]?.text).toContain("Untrusted repo doc.");
  });

  it("R3.4: merges per-turn request.reasoningEffort over omitted or configured deployment reasoning", () => {
    const req: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gemini-2.5-pro",
      instructions: [],
      inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
      toolDefinitions: [],
      outputContractRef: "oc-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
      reasoningEffort: "xhigh",
    };

    const synthesized = geminiRequestBody("gemini-2.5-pro", req);
    expect(synthesized.generationConfig).toEqual({
      maxOutputTokens: 1024,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 24576 },
    });

    const disabledByTurn = geminiRequestBody(
      "gemini-2.5-pro",
      { ...req, reasoningEffort: "none" },
      { dialect: "gemini", effort: "high", enabled: true },
    );
    expect(disabledByTurn.generationConfig).toEqual({
      maxOutputTokens: 1024,
      thinkingConfig: { thinkingBudget: 0, includeThoughts: false },
    });
  });

  it("R2.3 & R2.4c: bounds SSE buffer size and clamps uncached promptTokenCount", async () => {
    const oversizedLine = `data: ${"x".repeat(2048)}\n\n`;
    await expect(
      (async () => {
        for await (const _ of readGeminiSse(
          { ok: true, status: 200, body: sseStream(oversizedLine) },
          { maxBufferChars: 512 },
        )) {
          // drain
        }
      })(),
    ).rejects.toThrowError(GeminiProtocolError);

    const sse =
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5,"thoughtsTokenCount":2,"cachedContentTokenCount":30}}\n\n';
    const chunks = [];
    for await (const chunk of readGeminiSse({
      ok: true,
      status: 200,
      body: sseStream(sse),
    })) {
      chunks.push(chunk);
    }
    expect(chunks).toContainEqual({
      type: "usage",
      inputTokens: 0,
      outputTokens: 5,
      reasoningTokens: 2,
      cacheReadTokens: 30,
    });
  });

  it("R8.2: preserves textSignature thoughtSignature when assistant text is empty and maps local deadline to TurnDeadline", async () => {
    const body = geminiRequestBody("gemini-2.5-pro", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gemini-2.5-pro",
      instructions: [],
      inputItems: [
        { _tag: "Message", role: "user", text: "go" },
        { _tag: "Message", role: "assistant", text: "" },
        {
          _tag: "ReasoningAttachment",
          providerTurnId: TURN_ID,
          modelRef: "gemini-2.5-pro",
          protocolFamily: "gemini-generate-content",
          bindingFingerprint: VALID_FINGERPRINT,
          opaquePayload: '{"textSignature":"sig_empty_text"}\n',
        },
        {
          _tag: "ToolCall",
          callRef: "call_1",
          toolName: "read",
          argumentsJson: '{"path":"a.ts"}',
        },
        {
          _tag: "ToolResult",
          callRef: "call_1",
          toolName: "read",
          status: "Succeeded",
          outputText: "ok",
          observationRef: "obs_1",
          artifactRefs: [],
          truncated: false,
        },
      ],
      toolDefinitions: [],
      outputContractRef: "oc-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    });

    const contents = body.contents as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    expect(contents[1]).toEqual({
      role: "model",
      parts: [
        { text: "", thoughtSignature: "sig_empty_text" },
        { functionCall: { name: "read", args: { path: "a.ts" } } },
      ],
    });

    const deadlineLayer = makeGeminiProviderLayer({
      baseUrl: "http://127.0.0.1:8080/v1beta",
      allowUnauthenticated: true,
      fetch: async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          start() {
            // Stay open until turnDeadlineAt fires
          },
        }),
      }),
    });

    const deadlineFailure = await Effect.runPromise(
      Effect.flip(
        Effect.gen(function* () {
          const provider = yield* ProviderPort;
          return yield* Stream.runCollect(
            provider.runTurn({
              request: {
                requestVersion: 2,
                operationKind: "Inference",
                modelRef: "gemini-2.5-pro",
                instructions: [],
                inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
                toolDefinitions: [],
                outputContractRef: "oc-v1",
                budget: { maxOutputTokens: 1024 },
                cacheHints: [],
              },
              context: {
                providerTurnId: TURN_ID,
                attemptNo: 0,
                cancellationSignal: new AbortController().signal,
                turnDeadlineAt: new Date(Date.now() + 25).toISOString(),
              },
            }),
          );
        }).pipe(Effect.provide(deadlineLayer)),
      ),
    );
    expect(deadlineFailure).toMatchObject({
      _tag: "ProviderFailure",
      safeDiagnostic: "TurnDeadline",
    });
    expect(deadlineFailure.kind).not.toBe("Cancelled");
  });
});
