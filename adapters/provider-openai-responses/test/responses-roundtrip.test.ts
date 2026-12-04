import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { ProviderTurnId, parse } from "@arbor/domain";
import {
  type CanonicalProviderEvent,
  type PortableModelRequestV2,
  ProviderPort,
  SecretMaterial,
} from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  openAIResponsesRequestBody,
  providerOpenaiResponsesAdapter,
} from "../src/index.js";

const TURN_1_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789e1",
);
const TURN_2_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789e2",
);
const VALID_FINGERPRINT = `p16fp_${"a".repeat(64)}`;

const sseBody = (
  frames: ReadonlyArray<{ readonly event: string; readonly data: unknown }>,
) => ({
  ok: true,
  status: 200,
  body: new ReadableStream<Uint8Array>({
    start(controller) {
      const payload = frames
        .map(
          (frame) =>
            `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`,
        )
        .join("");
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  }),
});

describe("OpenAI Responses reasoning and tool round-trip", () => {
  it("round-trips NDJSON encrypted reasoning items and function_call/function_call_output across turns", async () => {
    const turn1Events = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* ProviderPort;
        const collected = yield* Stream.runCollect(
          provider.runTurn({
            request: {
              requestVersion: 2,
              operationKind: "Inference",
              modelRef: "gpt-5",
              instructions: [
                { slotId: "sys", authorityRole: "A0", text: "Verify files." },
              ],
              inputItems: [
                { _tag: "Message", role: "user", text: "Check config.json" },
              ],
              toolDefinitions: [
                {
                  name: "read",
                  description: "Read file",
                  schemaJson:
                    '{"type":"object","properties":{"path":{"type":"string"}}}',
                },
              ],
              outputContractRef: "agent-directive-v1",
              budget: { maxOutputTokens: 256 },
              cacheHints: [],
            },
            context: {
              providerTurnId: TURN_1_ID,
              attemptNo: 0,
              secretMaterial: SecretMaterial.of("test-only-key"),
              cancellationSignal: new AbortController().signal,
              turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
            },
          }),
        );
        return Array.from(collected)
          .filter(
            (event): event is Extract<typeof event, { _tag: "Canonical" }> =>
              event._tag === "Canonical",
          )
          .map((event) => event.event);
      }).pipe(
        Effect.provide(
          providerOpenaiResponsesAdapter.layerFor({
            endpoint: "https://api.openai.com/v1",
            reasoning: { dialect: "openai", effort: "high" },
            transportOverride: {
              fetch: async () =>
                sseBody([
                  {
                    event: "response.created",
                    data: { type: "response.created" },
                  },
                  {
                    event: "response.output_item.added",
                    data: {
                      type: "response.output_item.added",
                      output_index: 0,
                      item: { type: "reasoning", id: "rs_1" },
                    },
                  },
                  {
                    event: "response.output_item.done",
                    data: {
                      type: "response.output_item.done",
                      output_index: 0,
                      item: {
                        type: "reasoning",
                        id: "rs_1",
                        encrypted_content: "enc_blob_1",
                        summary: [{ type: "summary_text", text: "Step 1" }],
                      },
                    },
                  },
                  {
                    event: "response.output_item.added",
                    data: {
                      type: "response.output_item.added",
                      output_index: 1,
                      item: { type: "reasoning", id: "rs_2" },
                    },
                  },
                  {
                    event: "response.output_item.done",
                    data: {
                      type: "response.output_item.done",
                      output_index: 1,
                      item: {
                        type: "reasoning",
                        id: "rs_2",
                        encrypted_content: "enc_blob_2",
                        summary: [],
                      },
                    },
                  },
                  {
                    event: "response.output_item.added",
                    data: {
                      type: "response.output_item.added",
                      output_index: 2,
                      item: {
                        type: "function_call",
                        id: "fc_1",
                        call_id: "call_read_1",
                        name: "read",
                        arguments: "",
                      },
                    },
                  },
                  {
                    event: "response.function_call_arguments.delta",
                    data: {
                      type: "response.function_call_arguments.delta",
                      output_index: 2,
                      item_id: "fc_1",
                      delta: '{"path":"config.json"}',
                    },
                  },
                  {
                    event: "response.output_item.done",
                    data: {
                      type: "response.output_item.done",
                      output_index: 2,
                      item: {
                        type: "function_call",
                        id: "fc_1",
                        call_id: "call_read_1",
                        name: "read",
                        arguments: '{"path":"config.json"}',
                      },
                    },
                  },
                  {
                    event: "response.completed",
                    data: {
                      type: "response.completed",
                      response: {
                        usage: {
                          input_tokens: 45,
                          output_tokens: 19,
                          input_tokens_details: { cached_tokens: 10 },
                          output_tokens_details: { reasoning_tokens: 11 },
                        },
                      },
                    },
                  },
                ]),
            },
          }),
        ),
      ),
    );

    const reasoningPayload = turn1Events
      .filter(
        (
          event,
        ): event is Extract<
          CanonicalProviderEvent,
          { _tag: "ReasoningDelta" }
        > => event._tag === "ReasoningDelta",
      )
      .map((event) => event.text)
      .join("");
    expect(reasoningPayload.trimEnd().split("\n")).toHaveLength(2);
    expect(turn1Events.at(-1)).toEqual({
      _tag: "TurnCompleted",
      finishReason: "ToolCall",
    });

    let turn2WireBody: Record<string, unknown> | undefined;
    const turn2Events = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* ProviderPort;
        const collected = yield* Stream.runCollect(
          provider.runTurn({
            request: {
              requestVersion: 2,
              operationKind: "Inference",
              modelRef: "gpt-5",
              instructions: [
                { slotId: "sys", authorityRole: "A0", text: "Verify files." },
              ],
              inputItems: [
                { _tag: "Message", role: "user", text: "Check config.json" },
                { _tag: "Message", role: "assistant", text: "Checking now." },
                {
                  _tag: "ReasoningAttachment",
                  providerTurnId: TURN_1_ID,
                  modelRef: "gpt-5",
                  protocolFamily: "openai-responses",
                  bindingFingerprint: VALID_FINGERPRINT,
                  opaquePayload: reasoningPayload,
                },
                {
                  _tag: "ToolCall",
                  callRef: "call_read_1",
                  toolName: "read",
                  argumentsJson: '{"path":"config.json"}',
                },
                {
                  _tag: "ToolResult",
                  callRef: "call_read_1",
                  toolName: "read",
                  status: "Succeeded",
                  outputText: '{"ok":true}',
                  observationRef: "obs_1",
                  artifactRefs: [],
                  truncated: false,
                },
              ],
              toolDefinitions: [],
              outputContractRef: "agent-directive-v1",
              budget: { maxOutputTokens: 256 },
              cacheHints: [],
            },
            context: {
              providerTurnId: TURN_2_ID,
              attemptNo: 0,
              secretMaterial: SecretMaterial.of("test-only-key"),
              cancellationSignal: new AbortController().signal,
              turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
            },
          }),
        );
        return Array.from(collected);
      }).pipe(
        Effect.provide(
          providerOpenaiResponsesAdapter.layerFor({
            endpoint: "https://api.openai.com/v1",
            reasoning: { dialect: "openai", effort: "high" },
            transportOverride: {
              fetch: async (_url: string, init: { readonly body: string }) => {
                turn2WireBody = JSON.parse(init.body) as Record<
                  string,
                  unknown
                >;
                return sseBody([
                  {
                    event: "response.output_text.delta",
                    data: {
                      type: "response.output_text.delta",
                      output_index: 0,
                      delta: "All good.",
                    },
                  },
                  {
                    event: "response.completed",
                    data: { type: "response.completed" },
                  },
                ]);
              },
            },
          }),
        ),
      ),
    );

    expect(turn2WireBody?.input).toEqual([
      { type: "message", role: "user", content: "Check config.json" },
      {
        type: "reasoning",
        id: "rs_1",
        encrypted_content: "enc_blob_1",
        summary: [{ type: "summary_text", text: "Step 1" }],
      },
      {
        type: "reasoning",
        id: "rs_2",
        encrypted_content: "enc_blob_2",
        summary: [],
      },
      { type: "message", role: "assistant", content: "Checking now." },
      {
        type: "function_call",
        call_id: "call_read_1",
        name: "read",
        arguments: '{"path":"config.json"}',
      },
      {
        type: "function_call_output",
        call_id: "call_read_1",
        output: '{"ok":true}',
      },
    ]);
    expect(turn2Events).toContainEqual({
      _tag: "Canonical",
      event: { _tag: "TextDelta", text: "All good." },
    });
  });

  it("rejects cross-protocol, orphaned, and malformed ReasoningAttachment payloads before sending bytes", async () => {
    const invalidCases: ReadonlyArray<{
      readonly label: string;
      readonly inputItems: PortableModelRequestV2["inputItems"];
      readonly expectedCode: string;
    }> = [
      {
        label: "cross-protocol attachment",
        inputItems: [
          { _tag: "Message", role: "assistant", text: "hi" },
          {
            _tag: "ReasoningAttachment",
            providerTurnId: TURN_1_ID,
            modelRef: "gpt-5",
            protocolFamily: "anthropic-messages",
            bindingFingerprint: VALID_FINGERPRINT,
            opaquePayload:
              '{"type":"thinking","thinking":"x","signature":"s"}\n',
          },
        ],
        expectedCode: "portable_reasoning_attachment_binding_invalid",
      },
      {
        label: "invalid fingerprint",
        inputItems: [
          { _tag: "Message", role: "assistant", text: "hi" },
          {
            _tag: "ReasoningAttachment",
            providerTurnId: TURN_1_ID,
            modelRef: "gpt-5",
            protocolFamily: "openai-responses",
            bindingFingerprint: "not-a-fingerprint",
            opaquePayload:
              '{"type":"reasoning","id":"rs_1","encrypted_content":"x"}\n',
          },
        ],
        expectedCode: "portable_reasoning_attachment_binding_invalid",
      },
      {
        label: "malformed NDJSON",
        inputItems: [
          { _tag: "Message", role: "assistant", text: "hi" },
          {
            _tag: "ReasoningAttachment",
            providerTurnId: TURN_1_ID,
            modelRef: "gpt-5",
            protocolFamily: "openai-responses",
            bindingFingerprint: VALID_FINGERPRINT,
            opaquePayload: "{not-json}\n",
          },
        ],
        expectedCode: "portable_reasoning_attachment_malformed",
      },
      {
        label: "reasoning item missing encrypted_content and summary",
        inputItems: [
          { _tag: "Message", role: "assistant", text: "hi" },
          {
            _tag: "ReasoningAttachment",
            providerTurnId: TURN_1_ID,
            modelRef: "gpt-5",
            protocolFamily: "openai-responses",
            bindingFingerprint: VALID_FINGERPRINT,
            opaquePayload: '{"type":"reasoning","id":"rs_1","summary":[]}\n',
          },
        ],
        expectedCode: "portable_reasoning_attachment_malformed",
      },
      {
        label: "orphaned reasoning attachment after user message",
        inputItems: [
          { _tag: "Message", role: "user", text: "hello" },
          {
            _tag: "ReasoningAttachment",
            providerTurnId: TURN_1_ID,
            modelRef: "gpt-5",
            protocolFamily: "openai-responses",
            bindingFingerprint: VALID_FINGERPRINT,
            opaquePayload:
              '{"type":"reasoning","id":"rs_1","encrypted_content":"x"}\n',
          },
        ],
        expectedCode: "portable_reasoning_attachment_orphan",
      },
    ];

    for (const testCase of invalidCases) {
      const request: PortableModelRequestV2 = {
        requestVersion: 2,
        operationKind: "Inference",
        modelRef: "gpt-5",
        instructions: [],
        inputItems: testCase.inputItems,
        toolDefinitions: [],
        outputContractRef: "agent-directive-v1",
        budget: { maxOutputTokens: 128 },
        cacheHints: [],
      };
      expect(
        () => openAIResponsesRequestBody("gpt-5", request),
        testCase.label,
      ).toThrow(
        expect.objectContaining({
          name: "OpenAIResponsesSdkError",
          status: 400,
          code: testCase.expectedCode,
        }),
      );

      let fetchCalled = false;
      const failure = await Effect.runPromise(
        Effect.flip(
          Effect.gen(function* () {
            const provider = yield* ProviderPort;
            return yield* Stream.runCollect(
              provider.runTurn({
                request,
                context: {
                  providerTurnId: TURN_2_ID,
                  attemptNo: 0,
                  secretMaterial: SecretMaterial.of("test-only-key"),
                  cancellationSignal: new AbortController().signal,
                  turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
                },
              }),
            );
          }).pipe(
            Effect.provide(
              providerOpenaiResponsesAdapter.layerFor({
                endpoint: "https://api.openai.com/v1",
                transportOverride: {
                  fetch: async () => {
                    fetchCalled = true;
                    return sseBody([]);
                  },
                },
              }),
            ),
          ),
        ),
      );
      expect(failure.kind, testCase.label).toBe("RequestRejected");
      expect(fetchCalled, testCase.label).toBe(false);
    }
  });

  it("preserves DeepSeek reasoning_text content with and without encrypted_content on round-trip", async () => {
    const turn1Events = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* ProviderPort;
        return yield* Stream.runCollect(
          provider.runTurn({
            request: {
              requestVersion: 2,
              operationKind: "Inference",
              modelRef: "deepseek-flash",
              instructions: [],
              inputItems: [{ _tag: "Message", role: "user", text: "Think" }],
              toolDefinitions: [],
              outputContractRef: "agent-directive-v1",
              budget: { maxOutputTokens: 256 },
              cacheHints: [],
            },
            context: {
              providerTurnId: TURN_1_ID,
              attemptNo: 0,
              secretMaterial: SecretMaterial.of("test-only-key"),
              cancellationSignal: new AbortController().signal,
              turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
            },
          }),
        );
      }).pipe(
        Effect.provide(
          providerOpenaiResponsesAdapter.layerFor({
            endpoint: "https://api.deepseek.com/v1",
            transportOverride: {
              fetch: async () =>
                sseBody([
                  {
                    event: "response.output_item.done",
                    data: {
                      type: "response.output_item.done",
                      output_index: 0,
                      item: {
                        type: "reasoning",
                        id: "rs_ds_enc",
                        summary: [],
                        encrypted_content: "enc-ds-1",
                        content: [{ type: "reasoning_text", text: "step one" }],
                      },
                    },
                  },
                  {
                    event: "response.output_item.done",
                    data: {
                      type: "response.output_item.done",
                      output_index: 1,
                      item: {
                        type: "reasoning",
                        id: "rs_ds_content_only",
                        summary: [],
                        content: [{ type: "reasoning_text", text: "step two" }],
                      },
                    },
                  },
                  {
                    event: "response.completed",
                    data: {
                      type: "response.completed",
                      response: { status: "completed" },
                    },
                  },
                ]),
            },
          }),
        ),
      ),
    );

    const reasoningPayload = Array.from(turn1Events)
      .filter((event) => event._tag === "Canonical")
      .map((event) => event.event)
      .filter(
        (event): event is Extract<typeof event, { _tag: "ReasoningDelta" }> =>
          event._tag === "ReasoningDelta",
      )
      .map((event) => event.text)
      .join("");

    expect(reasoningPayload.trimEnd().split("\n")).toHaveLength(2);

    const body = openAIResponsesRequestBody("deepseek-flash", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "deepseek-flash",
      instructions: [],
      inputItems: [
        { _tag: "Message", role: "assistant", text: "" },
        {
          _tag: "ReasoningAttachment",
          providerTurnId: TURN_1_ID,
          modelRef: "deepseek-flash",
          protocolFamily: "openai-responses",
          bindingFingerprint: VALID_FINGERPRINT,
          opaquePayload: reasoningPayload,
        },
        {
          _tag: "ToolCall",
          callRef: "call_ds_1",
          toolName: "read",
          argumentsJson: '{"path":"a.py"}',
        },
        {
          _tag: "ToolResult",
          callRef: "call_ds_1",
          toolName: "read",
          status: "Succeeded",
          outputText: "ok",
          observationRef: "obs_1",
          artifactRefs: [],
          truncated: false,
        },
      ],
      toolDefinitions: [],
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 128 },
      cacheHints: [],
    });

    expect(body.input).toEqual([
      {
        type: "reasoning",
        id: "rs_ds_enc",
        encrypted_content: "enc-ds-1",
        summary: [],
        content: [{ type: "reasoning_text", text: "step one" }],
      },
      {
        type: "reasoning",
        id: "rs_ds_content_only",
        summary: [],
        content: [{ type: "reasoning_text", text: "step two" }],
      },
      {
        type: "function_call",
        call_id: "call_ds_1",
        name: "read",
        arguments: '{"path":"a.py"}',
      },
      {
        type: "function_call_output",
        call_id: "call_ds_1",
        output: "ok",
      },
    ]);
  });
});
