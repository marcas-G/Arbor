import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { ProviderTurnId, parse } from "@arbor/domain";
import type { PortableModelRequest } from "@arbor/ports";
import { SecretMaterial } from "@arbor/ports";
import type {
  OpenAICompatibleFetchClient,
  OpenAICompatibleFetchResponse,
  OpenAISdkChunk,
} from "../src/index.js";

export const request: PortableModelRequest = {
  modelRef: "model-live",
  instructions: [
    { slotId: "runtime-safety", authorityRole: "A0", text: "Be accurate." },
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
  budget: { maxOutputTokens: 64 },
  cacheHints: [],
};

export const chunks = async (
  client: ReturnType<typeof OpenAICompatibleFetchClient>,
  secretMaterial: SecretMaterial | null = SecretMaterial.of("test-only-key"),
  portableRequest: PortableModelRequest = request,
): Promise<ReadonlyArray<OpenAISdkChunk>> => {
  const result: OpenAISdkChunk[] = [];
  const context = {
    providerTurnId: parse(ProviderTurnId)(
      "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
    ),
    attemptNo: 0,
    ...(secretMaterial !== null ? { secretMaterial } : {}),
    cancellationSignal: new AbortController().signal,
    turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
  };
  for await (const chunk of client.streamChat({
    modelRef: "model-live",
    request: portableRequest,
    context,
  })) {
    result.push(chunk);
  }
  return result;
};

export const eventStream = (
  ...events: ReadonlyArray<unknown>
): OpenAICompatibleFetchResponse => {
  const text = events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .concat("data: [DONE]\n\n")
    .join("");
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
  };
};

export const byteChunkedEventStream = (
  ...events: ReadonlyArray<unknown>
): OpenAICompatibleFetchResponse => {
  const bytes = new TextEncoder().encode(
    events
      .map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`)
      .concat("data: [DONE]\r\n\r\n")
      .join(""),
  );
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }),
  };
};

export const openEndedTerminalEventStream = (
  ...events: ReadonlyArray<unknown>
): {
  readonly response: OpenAICompatibleFetchResponse;
  readonly wasCancelled: () => boolean;
} => {
  let cancelled = false;
  const bytes = new TextEncoder().encode(
    events
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .concat("data: [DONE]\n\n")
      .join(""),
  );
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
