import type {
  PortableModelRequest,
  ProviderExecutionContext,
} from "@arbor/ports";

/** Raw SDK error type. Only status/code are retained in safe diagnostics. */
export class GeminiSdkError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    code: string,
    message?: string,
    retryAfterMs?: number,
  ) {
    super(message ?? `gemini sdk error ${status} ${code}`);
    this.name = "GeminiSdkError";
    this.status = status;
    this.code = code;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

/** Explicit adapter marker for malformed protocol data. */
export class GeminiProtocolError extends Error {
  constructor(readonly safeCode: string) {
    super("provider response violated the declared wire protocol");
    this.name = "GeminiProtocolError";
  }
}

export type GeminiSdkFinishReason =
  | "stop"
  | "length"
  | "tool_calls"
  | "content_filter";

/** SDK-neutral input to the Gemini Provider Adapter. */
export type GeminiSdkChunk =
  | { readonly type: "response_started" }
  | { readonly type: "activity_heartbeat" }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | {
      readonly type: "tool_call";
      readonly callRef: string;
      readonly toolName: string;
      readonly argumentsJson: string;
    }
  | {
      readonly type: "usage";
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly reasoningTokens?: number;
      readonly cacheReadTokens?: number;
      readonly cacheWriteTokens?: number;
    }
  | {
      readonly type: "completed";
      readonly finishReason: GeminiSdkFinishReason;
    };

export interface GeminiSdkClient {
  /** Explicit provider-side effect classification reported before request dispatch. */
  readonly externalEffectPossible: boolean;
  readonly streamChat: (input: {
    readonly modelRef: string;
    readonly request: PortableModelRequest;
    readonly context: ProviderExecutionContext;
  }) => AsyncIterable<GeminiSdkChunk>;
}
