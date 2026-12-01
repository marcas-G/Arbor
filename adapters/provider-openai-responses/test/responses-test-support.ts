import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { ProviderTurnId, parse } from "@arbor/domain";
import {
  type CanonicalProviderEvent,
  type PortableModelRequest,
  type ProviderFailure,
  ProviderPort,
  SecretMaterial,
} from "@arbor/ports";
import { Effect, Stream } from "effect";
import {
  type OpenAIResponsesFetch,
  type OpenAIResponsesFetchClient,
  type OpenAIResponsesFetchResponse,
  type OpenAIResponsesSdkChunk,
  providerOpenaiResponsesAdapter,
} from "../src/index.js";

export const TURN_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789d1",
);

export const baseRequest: PortableModelRequest = {
  modelRef: "gpt-5",
  instructions: [
    { slotId: "runtime-safety", authorityRole: "A0", text: "Be accurate." },
    { slotId: "workspace-guide", authorityRole: "A1", text: "Stay concise." },
  ],
  messages: [{ role: "user", text: "What is 2 + 2?" }],
  toolDefinitions: [
    {
      name: "read",
      description: "Read a bounded file.",
      schemaJson: '{"type":"object","properties":{"path":{"type":"string"}}}',
    },
  ],
  outputContractRef: "agent-directive-v1",
  budget: { maxOutputTokens: 256 },
  cacheHints: [],
};

export interface SseFrame {
  readonly event?: string;
  readonly data: unknown;
}

export const encodeSse = (
  frames: ReadonlyArray<SseFrame>,
  lineEnding = "\n",
): string =>
  frames
    .map((frame) => {
      const dataStr =
        typeof frame.data === "string"
          ? frame.data
          : JSON.stringify(frame.data);
      return frame.event !== undefined
        ? `event: ${frame.event}${lineEnding}data: ${dataStr}${lineEnding}${lineEnding}`
        : `data: ${dataStr}${lineEnding}${lineEnding}`;
    })
    .join("");

export const sseResponse = (
  frames: ReadonlyArray<SseFrame>,
): OpenAIResponsesFetchResponse => {
  const bytes = new TextEncoder().encode(encodeSse(frames));
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
};

export const byteChunkedSseResponse = (
  frames: ReadonlyArray<SseFrame>,
): OpenAIResponsesFetchResponse => {
  const bytes = new TextEncoder().encode(encodeSse(frames, "\r\n"));
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) {
          controller.enqueue(Uint8Array.of(byte));
        }
        controller.close();
      },
    }),
  };
};

export const openEndedSseResponse = (
  frames: ReadonlyArray<SseFrame>,
): {
  readonly response: OpenAIResponsesFetchResponse;
  readonly wasCancelled: () => boolean;
} => {
  let cancelled = false;
  const bytes = new TextEncoder().encode(encodeSse(frames));
  return {
    response: {
      ok: true,
      status: 200,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
        },
        cancel() {
          cancelled = true;
        },
      }),
    },
    wasCancelled: () => cancelled,
  };
};

export const collectChunks = async (
  client: ReturnType<typeof OpenAIResponsesFetchClient>,
  secretMaterial: SecretMaterial | null = SecretMaterial.of("test-only-key"),
  portableRequest: PortableModelRequest = baseRequest,
): Promise<ReadonlyArray<OpenAIResponsesSdkChunk>> => {
  const result: OpenAIResponsesSdkChunk[] = [];
  const context = {
    providerTurnId: TURN_ID,
    attemptNo: 0,
    ...(secretMaterial !== null ? { secretMaterial } : {}),
    cancellationSignal: new AbortController().signal,
    turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
  };
  for await (const chunk of client.streamResponse({
    modelRef: "gpt-5",
    request: portableRequest,
    context,
  })) {
    result.push(chunk);
  }
  return result;
};

export const runTurnCanonical = async (
  fetch: OpenAIResponsesFetch,
  options: {
    readonly request?: PortableModelRequest;
    readonly secretMaterial?: SecretMaterial | null;
    readonly allowUnauthenticated?: boolean;
    readonly signal?: AbortSignal;
    readonly reasoning?: {
      readonly dialect: "openai";
      readonly effort?: "none" | "low" | "medium" | "high" | "xhigh";
      readonly enabled?: boolean;
    };
  } = {},
): Promise<ReadonlyArray<CanonicalProviderEvent>> => {
  const events = await Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* ProviderPort;
      const collected = yield* Stream.runCollect(
        provider.runTurn({
          request: options.request ?? baseRequest,
          context: {
            providerTurnId: TURN_ID,
            attemptNo: 0,
            ...(options.secretMaterial === null
              ? {}
              : {
                  secretMaterial:
                    options.secretMaterial ??
                    SecretMaterial.of("test-only-key"),
                }),
            cancellationSignal: options.signal ?? new AbortController().signal,
            turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
          },
        }),
      );
      return Array.from(collected);
    }).pipe(
      Effect.provide(
        providerOpenaiResponsesAdapter.layerFor({
          endpoint: "https://api.openai.com/v1",
          wireModelName: "gpt-5-live",
          ...(options.reasoning !== undefined
            ? { reasoning: options.reasoning }
            : {}),
          transportOverride: {
            fetch,
            allowUnauthenticated: options.allowUnauthenticated ?? false,
          },
        }),
      ),
    ),
  );
  return events
    .filter(
      (event): event is Extract<typeof event, { _tag: "Canonical" }> =>
        event._tag === "Canonical",
    )
    .map((event) => event.event);
};

export const runTurnFailure = async (
  fetch: OpenAIResponsesFetch,
  options: {
    readonly request?: PortableModelRequest;
    readonly secretMaterial?: SecretMaterial | null;
    readonly allowUnauthenticated?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<ProviderFailure> =>
  Effect.runPromise(
    Effect.flip(
      Effect.gen(function* () {
        const provider = yield* ProviderPort;
        return yield* Stream.runCollect(
          provider.runTurn({
            request: options.request ?? baseRequest,
            context: {
              providerTurnId: TURN_ID,
              attemptNo: 0,
              ...(options.secretMaterial === null
                ? {}
                : {
                    secretMaterial:
                      options.secretMaterial ??
                      SecretMaterial.of("test-only-key"),
                  }),
              cancellationSignal:
                options.signal ?? new AbortController().signal,
              turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
            },
          }),
        );
      }).pipe(
        Effect.provide(
          providerOpenaiResponsesAdapter.layerFor({
            endpoint: "https://api.openai.com/v1",
            transportOverride: {
              fetch,
              allowUnauthenticated: options.allowUnauthenticated ?? false,
            },
          }),
        ),
      ),
    ),
  );
