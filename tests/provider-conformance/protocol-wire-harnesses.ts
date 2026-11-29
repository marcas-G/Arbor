import type { ProviderFailure } from "../../packages/ports/dist/index.js";
import type {
  AdapterDeploymentBinding,
  ProtocolAdapter,
} from "../../packages/ports/dist/provider-extension.js";

export interface FetchSignalLike {
  readonly addEventListener: (type: string, fn: () => void) => void;
  readonly aborted: boolean;
}

export interface FetchRequestCapture {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal?: unknown;
}

export type FetchDouble = (
  url: unknown,
  request: {
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal?: unknown;
  },
) => Promise<
  | Response
  | {
      readonly ok: boolean;
      readonly status: number;
      readonly body: null;
      readonly json: () => Promise<unknown>;
      readonly text: () => Promise<string>;
    }
>;

export interface ProtocolErrorCase {
  readonly label: string;
  readonly status: number;
  readonly expectedKind: ProviderFailure["kind"];
  readonly errorBody?: unknown;
}

export interface NetworkProtocolHarness {
  readonly protocolFamily: string;
  readonly sdkErrorClassName: string;
  readonly makeBinding: (
    fetch: FetchDouble,
    options?: { readonly authenticated?: boolean },
  ) => AdapterDeploymentBinding;
  readonly textStreamBody: (text: string) => string;
  readonly parallelToolCallsBody: () => string;
  readonly usageStreamBody: (
    inputTokens: number,
    outputTokens: number,
  ) => string;
  readonly errorCases: ReadonlyArray<ProtocolErrorCase>;
}

const sseData = (payloads: ReadonlyArray<unknown>, withDone: boolean): string =>
  payloads.map((payload) => `data: ${JSON.stringify(payload)}\n\n`).join("") +
  (withDone ? "data: [DONE]\n\n" : "");

const sseNamed = (
  frames: ReadonlyArray<{ readonly event: string; readonly data: unknown }>,
): string =>
  frames
    .map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`)
    .join("");

const splitText = (text: string): ReadonlyArray<string> => {
  if (text.length <= 8) return [text];
  const mid = Math.floor(text.length / 2);
  return [text.slice(0, mid), text.slice(mid)];
};

const BASE_ERROR_CASES: ReadonlyArray<ProtocolErrorCase> = [
  { label: "http-401", status: 401, expectedKind: "AuthenticationFailed" },
  { label: "http-403", status: 403, expectedKind: "AuthorizationFailed" },
  { label: "http-429", status: 429, expectedKind: "RateLimited" },
  { label: "http-400", status: 400, expectedKind: "RequestRejected" },
  { label: "http-422", status: 422, expectedKind: "RequestRejected" },
  { label: "http-500", status: 500, expectedKind: "ProviderUnavailable" },
];

const openaiChatHarness: NetworkProtocolHarness = {
  protocolFamily: "openai-chat-completions-sse",
  sdkErrorClassName: "OpenAISdkError",
  makeBinding: (fetch, options) => ({
    endpoint: "http://conformance.test/v1",
    wireModelName: "conformance-model",
    transportOverride: {
      fetch,
      ...(options?.authenticated === true
        ? {}
        : { allowUnauthenticated: true }),
    },
  }),
  textStreamBody: (text) =>
    sseData(
      [
        ...splitText(text).map((c) => ({
          choices: [{ delta: { content: c } }],
        })),
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ],
      true,
    ),
  parallelToolCallsBody: () =>
    sseData(
      [
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call-a",
                    function: { name: "read", arguments: '{"path":' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 1,
                    id: "call-b",
                    function: { name: "list", arguments: '{"q":"' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"x"}' } }],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 1, function: { arguments: 'z"}' } }],
              },
            },
          ],
        },
        { choices: [{ finish_reason: "tool_calls" }] },
        { usage: { prompt_tokens: 5, completion_tokens: 7 } },
      ],
      true,
    ),
  usageStreamBody: (inputTokens, outputTokens) =>
    sseData(
      [
        { choices: [{ delta: { content: "hi" } }] },
        { choices: [{ finish_reason: "stop" }] },
        {
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
          },
        },
      ],
      true,
    ),
  errorCases: [
    ...BASE_ERROR_CASES,
    {
      label: "insufficient_quota",
      status: 429,
      expectedKind: "QuotaExceeded",
      errorBody: {
        error: { code: "insufficient_quota", type: "rate_limit_error" },
      },
    },
    {
      label: "context_length_exceeded",
      status: 400,
      expectedKind: "ContextLimitExceeded",
      errorBody: {
        error: {
          code: "context_length_exceeded",
          type: "invalid_request_error",
        },
      },
    },
  ],
};

const openaiResponsesHarness: NetworkProtocolHarness = {
  protocolFamily: "openai-responses",
  sdkErrorClassName: "OpenAIResponsesSdkError",
  makeBinding: (fetch, options) => ({
    endpoint: "http://conformance.test/v1",
    wireModelName: "conformance-responses-model",
    transportOverride: {
      fetch,
      ...(options?.authenticated === true
        ? {}
        : { allowUnauthenticated: true }),
    },
  }),
  textStreamBody: (text) =>
    sseNamed([
      { event: "response.created", data: { type: "response.created" } },
      {
        event: "response.output_item.added",
        data: {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: "msg_1" },
        },
      },
      ...splitText(text).map((delta) => ({
        event: "response.output_text.delta",
        data: { type: "response.output_text.delta", output_index: 0, delta },
      })),
      {
        event: "response.output_item.done",
        data: {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "message",
            id: "msg_1",
            content: [{ type: "output_text", text }],
          },
        },
      },
      {
        event: "response.completed",
        data: { type: "response.completed", response: {} },
      },
    ]),
  parallelToolCallsBody: () =>
    sseNamed([
      { event: "response.created", data: { type: "response.created" } },
      {
        event: "response.output_item.added",
        data: {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_a",
            call_id: "call-a",
            name: "read",
            arguments: "",
          },
        },
      },
      {
        event: "response.output_item.added",
        data: {
          type: "response.output_item.added",
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_b",
            call_id: "call-b",
            name: "list",
            arguments: "",
          },
        },
      },
      {
        event: "response.function_call_arguments.delta",
        data: {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "fc_a",
          delta: '{"path":',
        },
      },
      {
        event: "response.function_call_arguments.delta",
        data: {
          type: "response.function_call_arguments.delta",
          output_index: 1,
          item_id: "fc_b",
          delta: '{"q":"',
        },
      },
      {
        event: "response.function_call_arguments.delta",
        data: {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "fc_a",
          delta: '"x"}',
        },
      },
      {
        event: "response.function_call_arguments.delta",
        data: {
          type: "response.function_call_arguments.delta",
          output_index: 1,
          item_id: "fc_b",
          delta: 'z"}',
        },
      },
      {
        event: "response.output_item.done",
        data: {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_a",
            call_id: "call-a",
            name: "read",
            arguments: '{"path":"x"}',
          },
        },
      },
      {
        event: "response.output_item.done",
        data: {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_b",
            call_id: "call-b",
            name: "list",
            arguments: '{"q":"z"}',
          },
        },
      },
      {
        event: "response.completed",
        data: {
          type: "response.completed",
          response: { usage: { input_tokens: 5, output_tokens: 7 } },
        },
      },
    ]),
  usageStreamBody: (inputTokens, outputTokens) =>
    sseNamed([
      { event: "response.created", data: { type: "response.created" } },
      {
        event: "response.output_text.delta",
        data: {
          type: "response.output_text.delta",
          output_index: 0,
          delta: "hi",
        },
      },
      {
        event: "response.completed",
        data: {
          type: "response.completed",
          response: {
            usage: { input_tokens: inputTokens, output_tokens: outputTokens },
          },
        },
      },
    ]),
  errorCases: openaiChatHarness.errorCases,
};

const anthropicHarness: NetworkProtocolHarness = {
  protocolFamily: "anthropic-messages",
  sdkErrorClassName: "AnthropicSdkError",
  makeBinding: (fetch, options) => ({
    endpoint: "http://conformance.test",
    wireModelName: "conformance-claude-model",
    transportOverride: {
      fetch,
      ...(options?.authenticated === true
        ? {}
        : { allowUnauthenticated: true }),
    },
  }),
  textStreamBody: (text) =>
    sseNamed([
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: { usage: { input_tokens: 1 } },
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
      ...splitText(text).map((part) => ({
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: part },
        },
      })),
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 0 },
      },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 2 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]),
  parallelToolCallsBody: () =>
    sseNamed([
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: { usage: { input_tokens: 5 } },
        },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "call-a",
            name: "read",
            input: {},
          },
        },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "call-b",
            name: "list",
            input: {},
          },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"path":' },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"q":"' },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '"x"}' },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: 'z"}' },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 0 },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 1 },
      },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 7 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]),
  usageStreamBody: (inputTokens, outputTokens) =>
    sseNamed([
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: { usage: { input_tokens: inputTokens } },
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
          delta: { type: "text_delta", text: "hi" },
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
          usage: { output_tokens: outputTokens },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]),
  errorCases: [
    ...BASE_ERROR_CASES,
    {
      label: "http-529-overloaded",
      status: 529,
      expectedKind: "ProviderUnavailable",
      errorBody: { error: { type: "overloaded_error", message: "Overloaded" } },
    },
    {
      label: "prompt-too-long",
      status: 400,
      expectedKind: "ContextLimitExceeded",
      errorBody: {
        error: { type: "invalid_request_error", message: "prompt is too long" },
      },
    },
  ],
};

const geminiHarness: NetworkProtocolHarness = {
  protocolFamily: "gemini-generate-content",
  sdkErrorClassName: "GeminiSdkError",
  makeBinding: (fetch, options) => ({
    endpoint: "http://conformance.test/v1beta",
    wireModelName: "conformance-gemini-model",
    transportOverride: {
      fetch,
      ...(options?.authenticated === true
        ? {}
        : { allowUnauthenticated: true }),
    },
  }),
  textStreamBody: (text) => {
    const chunks = splitText(text);
    return sseData(
      chunks.map((part, idx) => ({
        candidates: [
          {
            content: { role: "model", parts: [{ text: part }] },
            ...(idx === chunks.length - 1 ? { finishReason: "STOP" } : {}),
          },
        ],
      })),
      false,
    );
  },
  parallelToolCallsBody: () =>
    sseData(
      [
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "call-a",
                      name: "read",
                      args: { path: "x" },
                    },
                  },
                ],
              },
            },
          ],
        },
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "call-b",
                      name: "list",
                      args: { q: "z" },
                    },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7 },
        },
      ],
      false,
    ),
  usageStreamBody: (inputTokens, outputTokens) =>
    sseData(
      [
        {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "hi" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: inputTokens,
            candidatesTokenCount: outputTokens,
          },
        },
      ],
      false,
    ),
  errorCases: [
    ...BASE_ERROR_CASES,
    {
      label: "quota-exceeded",
      status: 429,
      expectedKind: "QuotaExceeded",
      errorBody: {
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "Quota exceeded",
          details: [{ reason: "QUOTA_EXCEEDED" }],
        },
      },
    },
    {
      label: "context-limit-exceeded",
      status: 400,
      expectedKind: "ContextLimitExceeded",
      errorBody: {
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message:
            "The input token count exceeds the maximum number of tokens.",
        },
      },
    },
  ],
};

export const PROTOCOL_HARNESS: Readonly<
  Record<string, NetworkProtocolHarness>
> = {
  "openai-chat-completions-sse": openaiChatHarness,
  "openai-responses": openaiResponsesHarness,
  "anthropic-messages": anthropicHarness,
  "gemini-generate-content": geminiHarness,
};

export const harnessFor = (
  adapter: ProtocolAdapter,
): NetworkProtocolHarness | undefined =>
  PROTOCOL_HARNESS[adapter.profile.protocolFamily];
