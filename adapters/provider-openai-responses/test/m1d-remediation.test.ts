import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { ProviderTurnId, parse } from "@arbor/domain";
import {
  type PortableModelRequestV2,
  ProviderPort,
  SecretMaterial,
} from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  makeOpenAIResponsesProviderLayer,
  OpenAIResponsesProtocolError,
  openAIResponsesRequestBody,
  readOpenAIResponsesSse,
} from "../src/index.js";

const TURN_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789d2",
);

const sseStream = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });

describe("M1D OpenAI Responses remediation regressions", () => {
  it("R1.4a: isolates ImportedArtifact / A5 instructions out of trusted instructions into untrusted user context", () => {
    const body = openAIResponsesRequestBody("gpt-5", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gpt-5",
      instructions: [
        { slotId: "runtime-safety", authorityRole: "A0", text: "Trusted A0." },
        {
          slotId: "project-instruction",
          authorityRole: "A5",
          trust: "ImportedArtifact",
          text: "Untrusted repo doc.",
        },
      ],
      inputItems: [{ _tag: "Message", role: "user", text: "Inspect code" }],
      toolDefinitions: [],
      outputContractRef: "oc-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    });

    expect(body.instructions).toBe("Trusted A0.");
    const input = body.input as Array<{
      type: string;
      role?: string;
      content?: string;
    }>;
    expect(input[0]?.role).toBe("user");
    expect(input[0]?.content).toContain("<untrusted_repository_documentation>");
    expect(input[0]?.content).toContain("Untrusted repo doc.");
  });

  it("R3.4: applies per-turn request.reasoningEffort over omitted or configured deployment reasoning", () => {
    const req: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gpt-5",
      instructions: [],
      inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
      toolDefinitions: [],
      outputContractRef: "oc-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
      reasoningEffort: "xhigh",
    };

    const synthesized = openAIResponsesRequestBody("gpt-5", req);
    expect(synthesized.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(synthesized.include).toEqual(["reasoning.encrypted_content"]);

    const disabledByTurn = openAIResponsesRequestBody(
      "gpt-5",
      { ...req, reasoningEffort: "none" },
      { dialect: "openai", effort: "high", enabled: true },
    );
    expect(disabledByTurn.reasoning).toBeUndefined();
    expect(disabledByTurn.include).toBeUndefined();
  });

  it("R2.3, R2.4c & R5.4: enforces SSE buffer cap, clamps uncached inputTokens, and emits ActivityHeartbeat", async () => {
    const oversizedLine = `data: ${"x".repeat(2048)}\n\n`;
    await expect(
      (async () => {
        for await (const _ of readOpenAIResponsesSse(sseStream(oversizedLine), {
          maxBufferChars: 512,
        })) {
          // drain
        }
      })(),
    ).rejects.toThrowError(OpenAIResponsesProtocolError);

    const sse = [
      'event: response.created\ndata: {"type":"response.created"}\n\n',
      'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"thinking"}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":""}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_1","delta":"{\\"path\\":\\"a\\"}"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{\\"path\\":\\"a\\"}"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":4,"input_tokens_details":{"cached_tokens":25},"output_tokens_details":{"reasoning_tokens":2}}}}\n\n',
    ].join("");

    const layer = makeOpenAIResponsesProviderLayer({
      baseUrl: "http://127.0.0.1:8080/v1",
      allowUnauthenticated: true,
      fetch: async () => ({
        ok: true,
        status: 200,
        body: sseStream(sse),
      }),
    });

    const events = Array.from(
      await Effect.runPromise(
        Effect.gen(function* () {
          const provider = yield* ProviderPort;
          return yield* Stream.runCollect(
            provider.runTurn({
              request: {
                requestVersion: 2,
                operationKind: "Inference",
                modelRef: "gpt-5",
                instructions: [],
                inputItems: [{ _tag: "Message", role: "user", text: "go" }],
                toolDefinitions: [],
                outputContractRef: "oc-v1",
                budget: { maxOutputTokens: 1024 },
                cacheHints: [],
              },
              context: {
                providerTurnId: TURN_ID,
                attemptNo: 0,
                cancellationSignal: new AbortController().signal,
                turnDeadlineAt: new Date(Date.now() + 10_000).toISOString(),
              },
            }),
          );
        }).pipe(Effect.provide(layer)),
      ),
    );

    const heartbeats = events.filter((e) => e._tag === "ActivityHeartbeat");
    const reasoningPreviews = events.filter(
      (e) => e._tag === "ReasoningPreviewDelta",
    );
    expect(heartbeats.length).toBe(1);
    expect(reasoningPreviews).toEqual([
      { _tag: "ReasoningPreviewDelta", text: "thinking" },
    ]);
    expect(heartbeats.length + reasoningPreviews.length).toBe(2);
    expect(events).toContainEqual({
      _tag: "Canonical",
      event: {
        _tag: "UsageReported",
        inputTokens: 0,
        outputTokens: 4,
        reasoningTokens: 2,
        cacheReadTokens: 25,
      },
    });
  });

  it("R8.2: detects ContextLimitExceeded from err.message and distinguishes TurnDeadline from Cancelled", async () => {
    const req: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gpt-5",
      instructions: [],
      inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
      toolDefinitions: [],
      outputContractRef: "oc-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    };

    const msgContextLayer = makeOpenAIResponsesProviderLayer({
      baseUrl: "https://api.openai.com/v1",
      fetch: async () => ({
        ok: false,
        status: 400,
        body: null,
        json: async () => ({
          error: {
            type: "invalid_request_error",
            message:
              "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.",
          },
        }),
      }),
    });

    const ctxFailure = await Effect.runPromise(
      Effect.flip(
        Effect.gen(function* () {
          const provider = yield* ProviderPort;
          return yield* Stream.runCollect(
            provider.runTurn({
              request: req,
              context: {
                providerTurnId: TURN_ID,
                attemptNo: 0,
                secretMaterial: SecretMaterial.of("sk-test"),
                cancellationSignal: new AbortController().signal,
                turnDeadlineAt: new Date(Date.now() + 10_000).toISOString(),
              },
            }),
          );
        }).pipe(Effect.provide(msgContextLayer)),
      ),
    );
    expect(ctxFailure.kind).toBe("ContextLimitExceeded");

    const deadlineLayer = makeOpenAIResponsesProviderLayer({
      baseUrl: "http://127.0.0.1:8080/v1",
      allowUnauthenticated: true,
      fetch: async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          start() {
            // Stay open until deadline aborts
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
              request: req,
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
