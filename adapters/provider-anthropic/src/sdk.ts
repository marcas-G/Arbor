import type { ReadableStream } from "node:stream/web";
import type {
  PortableModelRequest,
  ProviderExecutionContext,
  ProviderReasoningConfig,
} from "@arbor/ports";

/** Raw SDK error type. Only status/code are retained in safe diagnostics. */
export class AnthropicSdkError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    code: string,
    message?: string,
    retryAfterMs?: number,
  ) {
    super(message ?? `anthropic sdk error ${status} ${code}`);
    this.name = "AnthropicSdkError";
    this.status = status;
    this.code = code;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

/** Explicit adapter marker for malformed Anthropic wire protocol data. */
export class AnthropicProtocolError extends Error {
  constructor(readonly safeCode: string) {
    super("provider response violated the declared wire protocol");
    this.name = "AnthropicProtocolError";
  }
}

export type AnthropicSdkFinishReason =
  | "end_turn"
  | "stop_sequence"
  | "pause_turn"
  | "max_tokens"
  | "model_context_window_exceeded"
  | "tool_use"
  | "refusal";

/** SDK-neutral input to the Anthropic Provider Adapter. */
export type AnthropicSdkChunk =
  | { readonly type: "response_started" }
  | { readonly type: "activity_heartbeat" }
  | { readonly type: "reasoning_preview"; readonly text: string }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | {
      readonly type: "tool_call";
      readonly callRef: string;
      readonly toolName: string;
      readonly argumentsJson: string;
    }
  | {
      readonly type: "tool_call_delta";
      readonly callRef: string;
      readonly toolName?: string;
      readonly argumentsDelta: string;
    }
  | { readonly type: "tool_call_complete"; readonly callRef: string }
  | {
      readonly type: "usage";
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly reasoningTokens?: number;
      readonly cacheReadTokens?: number;
      readonly cacheWriteTokens?: number;
    }
  | {
      readonly type: "continuation";
      readonly stateRef: string;
      readonly resumeGuaranteed?: boolean;
    }
  | {
      readonly type: "completed";
      readonly finishReason: AnthropicSdkFinishReason;
    };

export interface AnthropicSdkClient {
  /** Explicit provider-side effect classification. Must be reported before
   * request bytes are sent. */
  readonly externalEffectPossible: boolean;
  readonly streamChat: (input: {
    readonly modelRef: string;
    readonly request: PortableModelRequest;
    readonly context: ProviderExecutionContext;
  }) => AsyncIterable<AnthropicSdkChunk>;
}

export interface AnthropicFetchInit {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: unknown;
}

export interface AnthropicFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { readonly get: (name: string) => string | null };
  readonly body: ReadableStream<Uint8Array> | null;
  readonly json?: () => Promise<unknown>;
  readonly text?: () => Promise<string>;
}

export type AnthropicFetch = (
  url: string,
  init: AnthropicFetchInit,
) => Promise<AnthropicFetchResponse>;

export interface AnthropicMessagesClientConfig {
  readonly baseUrl: string;
  readonly model?: string;
  readonly defaultModelRef?: string;
  /** Opt in only for an explicitly configured local endpoint with no auth. */
  readonly allowUnauthenticated?: boolean;
  readonly fetch?: AnthropicFetch;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly reasoning?: ProviderReasoningConfig;
}
