import { Effect, Stream } from "effect";
import { ProviderTurnId, parse } from "../../packages/domain/dist/index.js";
import type {
  AdapterDeploymentBinding,
  CanonicalProviderEvent,
  CanonicalUsage,
  PortableInputItem,
  PortableModelRequestV2,
  ProtocolAdapter,
  ProviderExecutionContext,
  ProviderFailure,
} from "../../packages/ports/dist/index.js";
import {
  canonicalUsageOfEvent,
  ProviderPort,
} from "../../packages/ports/dist/index.js";

export const L1_TURN_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789f1",
);

export const L1_FINGERPRINT = `p16fp_${"b".repeat(64)}`;

export const makeL1Context = (
  overrides: Partial<ProviderExecutionContext> = {},
): ProviderExecutionContext => ({
  providerTurnId: L1_TURN_ID,
  attemptNo: 0,
  cancellationSignal: new AbortController().signal,
  turnDeadlineAt: new Date(Date.now() + 20_000).toISOString(),
  ...overrides,
});

export const makeL1Request = (
  inputItems: ReadonlyArray<PortableInputItem> = [
    { _tag: "Message", role: "user", text: "inspect file" },
  ],
  options: {
    readonly modelRef?: string;
    readonly maxOutputTokens?: number;
    readonly withTool?: boolean;
  } = {},
): PortableModelRequestV2 => ({
  requestVersion: 2,
  operationKind: "Inference",
  modelRef: options.modelRef ?? "model-l1",
  instructions: [
    { slotId: "sys", authorityRole: "A0", text: "Be concise and accurate." },
  ],
  inputItems,
  toolDefinitions:
    options.withTool === true
      ? [
          {
            name: "read",
            description: "Read a file",
            schemaJson:
              '{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}',
          },
        ]
      : [],
  outputContractRef: "completion-claim-v1",
  budget: { maxOutputTokens: options.maxOutputTokens ?? 2048 },
  cacheHints: [],
});

export const makeReplayRequest = (
  modelRef: string,
  protocolFamily: string,
  opaquePayload: string,
  callRef: string,
): PortableModelRequestV2 =>
  makeL1Request(
    [
      { _tag: "Message", role: "user", text: "hi" },
      { _tag: "Message", role: "assistant", text: "ans" },
      {
        _tag: "ReasoningAttachment",
        providerTurnId: L1_TURN_ID,
        modelRef,
        protocolFamily,
        bindingFingerprint: L1_FINGERPRINT,
        opaquePayload,
      },
      {
        _tag: "ToolCall",
        callRef,
        toolName: "read",
        argumentsJson: '{"path":"a"}',
      },
      {
        _tag: "ToolResult",
        callRef,
        toolName: "read",
        status: "Succeeded",
        outputText: "ok",
        observationRef: "obs-1",
        artifactRefs: [],
        truncated: false,
      },
    ],
    { modelRef, withTool: true },
  );

export const chunkedStream = (
  raw: string,
  chunkSize = 5,
): ReadableStream<Uint8Array> => {
  const bytes = new TextEncoder().encode(raw);
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    parts.push(bytes.slice(offset, offset + chunkSize));
  }
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = parts[idx++];
      if (part === undefined) controller.close();
      else controller.enqueue(part);
    },
  });
};

export const okSseResponse = (raw: string, chunkSize = 5) => ({
  ok: true,
  status: 200,
  body: chunkedStream(raw, chunkSize),
});

export const errorJsonResponse = (status: number, errorBody: unknown) => ({
  ok: false,
  status,
  body: null,
  json: async () => errorBody,
  text: async () => JSON.stringify(errorBody),
});

export const runAdapterTurn = async (
  adapter: ProtocolAdapter,
  binding: AdapterDeploymentBinding,
  request: PortableModelRequestV2 = makeL1Request(),
  context: ProviderExecutionContext = makeL1Context(),
): Promise<ReadonlyArray<CanonicalProviderEvent>> => {
  const collected = await Effect.runPromise(
    Effect.gen(function* () {
      const port = yield* ProviderPort;
      return yield* Stream.runCollect(port.runTurn({ request, context }));
    }).pipe(Effect.provide(adapter.layerFor(binding))),
  );
  return Array.from(collected)
    .filter(
      (event): event is Extract<typeof event, { _tag: "Canonical" }> =>
        event._tag === "Canonical",
    )
    .map((event) => event.event);
};

export const runAdapterFailure = (
  adapter: ProtocolAdapter,
  binding: AdapterDeploymentBinding,
  request: PortableModelRequestV2 = makeL1Request(),
  context: ProviderExecutionContext = makeL1Context(),
): Promise<ProviderFailure> =>
  Effect.runPromise(
    Effect.flip(
      Effect.gen(function* () {
        const port = yield* ProviderPort;
        return yield* Stream.runCollect(port.runTurn({ request, context }));
      }).pipe(Effect.provide(adapter.layerFor(binding))),
    ),
  );

export const extractCanonicalUsage = (
  events: ReadonlyArray<CanonicalProviderEvent>,
): CanonicalUsage | undefined => {
  const usageEvent = events.find(
    (
      event,
    ): event is Extract<CanonicalProviderEvent, { _tag: "UsageReported" }> =>
      event._tag === "UsageReported",
  );
  return usageEvent === undefined
    ? undefined
    : canonicalUsageOfEvent(usageEvent);
};

const sseNamed = (
  frames: ReadonlyArray<{ readonly event: string; readonly data: unknown }>,
): string =>
  frames
    .map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`)
    .join("");

export const L1_OPENAI_USAGE_SSE = `${[
  { choices: [{ delta: { reasoning: "step-r" } }] },
  { choices: [{ delta: { content: "hello" }, finish_reason: "stop" }] },
  {
    usage: {
      prompt_tokens: 20,
      completion_tokens: 10,
      prompt_cache_hit_tokens: 6,
      prompt_tokens_details: { cached_tokens: 6 },
      completion_tokens_details: { reasoning_tokens: 4 },
    },
  },
]
  .map((c) => `data: ${JSON.stringify(c)}\n\n`)
  .join("")}data: [DONE]\n\n`;

export const L1_OPENAI_TRUNCATED_SSE = `${[
  {
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "c1",
              function: { name: "read", arguments: '{"path":' },
            },
          ],
        },
      },
    ],
  },
  { choices: [{ finish_reason: "tool_calls" }] },
]
  .map((c) => `data: ${JSON.stringify(c)}\n\n`)
  .join("")}data: [DONE]\n\n`;

export const L1_RESPONSES_USAGE_SSE = sseNamed([
  { event: "response.created", data: { type: "response.created" } },
  {
    event: "response.output_text.delta",
    data: { type: "response.output_text.delta", output_index: 0, delta: "ok" },
  },
  {
    event: "response.completed",
    data: {
      type: "response.completed",
      response: {
        usage: {
          input_tokens: 30,
          output_tokens: 14,
          input_tokens_details: { cached_tokens: 9 },
          output_tokens_details: { reasoning_tokens: 5 },
        },
      },
    },
  },
]);

export const L1_RESPONSES_INCOMPLETE_REASONING_SSE = sseNamed([
  { event: "response.created", data: { type: "response.created" } },
  {
    event: "response.output_item.done",
    data: {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "reasoning", id: "rs_bad", summary: [] },
    },
  },
]);

export const L1_RESPONSES_TRUNCATED_TOOL_SSE = sseNamed([
  { event: "response.created", data: { type: "response.created" } },
  {
    event: "response.output_item.done",
    data: {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "function_call",
        id: "fc_1",
        call_id: "c1",
        name: "read",
        arguments: '{"path":',
      },
    },
  },
]);

export const L1_ANTHROPIC_USAGE_SSE = sseNamed([
  {
    event: "message_start",
    data: {
      type: "message_start",
      message: {
        usage: {
          input_tokens: 40,
          cache_read_input_tokens: 10,
          cache_creation_input_tokens: 15,
        },
      },
    },
  },
  {
    event: "content_block_start",
    data: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
  },
  {
    event: "content_block_delta",
    data: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "done" },
    },
  },
  {
    event: "content_block_stop",
    data: { type: "content_block_stop", index: 0 },
  },
  {
    event: "message_delta",
    data: {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 12 },
    },
  },
  { event: "message_stop", data: { type: "message_stop" } },
]);

export const L1_ANTHROPIC_UNSIGNED_SSE = sseNamed([
  {
    event: "message_start",
    data: { type: "message_start", message: { usage: { input_tokens: 1 } } },
  },
  {
    event: "content_block_start",
    data: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    },
  },
  {
    event: "content_block_delta",
    data: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "no-sig" },
    },
  },
  {
    event: "content_block_stop",
    data: { type: "content_block_stop", index: 0 },
  },
]);

export const L1_GEMINI_USAGE_SSE = `data: ${JSON.stringify({
  candidates: [
    {
      content: { role: "model", parts: [{ text: "ok" }] },
      finishReason: "STOP",
    },
  ],
  usageMetadata: {
    promptTokenCount: 50,
    candidatesTokenCount: 16,
    thoughtsTokenCount: 7,
    cachedContentTokenCount: 11,
  },
})}\n\n`;

export const L1_GEMINI_MALFORMED_SSE = `data: ${JSON.stringify({
  candidates: [
    {
      content: { role: "model", parts: [] },
      finishReason: "MALFORMED_FUNCTION_CALL",
    },
  ],
})}\n\n`;
