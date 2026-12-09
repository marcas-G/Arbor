import type {
  PortableModelRequest,
  ProviderExecutionContext,
} from "@arbor/ports";

/** Raw SDK error type. Only status/code are retained in safe diagnostics. */
export class OpenAIResponsesSdkError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    code: string,
    message?: string,
    retryAfterMs?: number,
  ) {
    super(message ?? `openai responses sdk error ${status} ${code}`);
    this.name = "OpenAIResponsesSdkError";
    this.status = status;
    this.code = code;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

/** Explicit adapter marker for malformed protocol data. */
export class OpenAIResponsesProtocolError extends Error {
  constructor(readonly safeCode: string) {
    super("provider response violated the declared wire protocol");
    this.name = "OpenAIResponsesProtocolError";
  }
}

export type OpenAIResponsesFinishReason =
  | "stop"
  | "max_output_tokens"
  | "tool_calls"
  | "content_filter";

/** SDK-neutral input to the Provider Adapter. */
export type OpenAIResponsesSdkChunk =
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
      readonly finishReason: OpenAIResponsesFinishReason;
    };

export interface OpenAIResponsesSdkClient {
  readonly externalEffectPossible: boolean;
  readonly streamResponse: (input: {
    readonly modelRef: string;
    readonly request: PortableModelRequest;
    readonly context: ProviderExecutionContext;
  }) => AsyncIterable<OpenAIResponsesSdkChunk>;
}
