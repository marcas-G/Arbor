import { ProviderTurnId, parse } from "@arbor/domain";
import { ProviderPort } from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  OpenAICompatibleFetchClient,
  OpenAIProviderLive,
} from "../src/index.js";
import {
  byteChunkedEventStream,
  chunks,
  eventStream,
  request,
} from "./provider-client-support.js";

describe("OpenAI-compatible fetch provider — streaming and credentials", () => {
  it("joins streamed tool-call fragments into one canonical proposal", async () => {
    const client = OpenAICompatibleFetchClient({
      baseUrl: "http://provider.test/v1",
      fetch: async () =>
        eventStream(
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      function: { name: "read", arguments: '{"path":' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { arguments: '"README.md"}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        ),
    });

    await expect(chunks(client)).resolves.toEqual([
      { type: "response_started" },
      {
        type: "tool_call",
        callRef: "call_1",
        toolName: "read",
        argumentsJson: '{"path":"README.md"}',
      },
      { type: "completed", finishReason: "tool_calls" },
    ]);
  });

  it("keeps parallel tool-call argument streams isolated through CanonicalProviderEvent", async () => {
    const client = OpenAICompatibleFetchClient({
      baseUrl: "http://provider.test/v1",
      allowUnauthenticated: true,
      fetch: async () =>
        eventStream(
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "directive-0",
                      type: "function",
                      function: {
                        name: "arbor_directive",
                        arguments: "{",
                      },
                    },
                    {
                      index: 1,
                      id: "directive-1",
                      type: "function",
                      function: { name: "arbor_directive" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 1, function: { arguments: "{}" } },
                    { index: 0, function: { arguments: "}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 21, completion_tokens: 3 },
          },
        ),
    });

    const canonicalEvents = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* ProviderPort;
        const collected = yield* Stream.runCollect(
          provider.runTurn({
            request,
            context: {
              providerTurnId: parse(ProviderTurnId)(
                "ptn_018f2b3c-4d5e-7abc-8def-0123456789a2",
              ),
              attemptNo: 0,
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
      }).pipe(Effect.provide(OpenAIProviderLive(client))),
    );

    expect(
      canonicalEvents.filter((event) => event._tag === "ToolCallProposed"),
    ).toEqual([
      {
        _tag: "ToolCallProposed",
        callRef: "directive-0",
        toolName: "arbor_directive",
        argumentsJson: "{}",
      },
      {
        _tag: "ToolCallProposed",
        callRef: "directive-1",
        toolName: "arbor_directive",
        argumentsJson: "{}",
      },
    ]);
    expect(canonicalEvents.at(-1)).toEqual({
      _tag: "TurnCompleted",
      finishReason: "ToolCall",
    });
  });

  it("preserves SSE events split across arbitrary network chunks", async () => {
    const client = OpenAICompatibleFetchClient({
      baseUrl: "http://provider.test/v1",
      fetch: async () =>
        byteChunkedEventStream(
          {
            choices: [
              { delta: { content: "chunk-safe reply" }, finish_reason: null },
            ],
          },
          {
            choices: [{ delta: {}, finish_reason: "stop" }],
          },
        ),
    });

    await expect(chunks(client)).resolves.toEqual([
      { type: "response_started" },
      { type: "text", text: "chunk-safe reply" },
      { type: "completed", finishReason: "stop" },
    ]);
  });

  it("fails closed when no resolved credential reaches the provider boundary", async () => {
    const client = OpenAICompatibleFetchClient({
      baseUrl: "http://provider.test/v1",
      fetch: async () => {
        throw new Error("must not send an unauthenticated request");
      },
    });
    await expect(chunks(client, null)).rejects.toMatchObject({
      name: "OpenAISdkError",
      status: 401,
      code: "invalid_api_key",
    });
  });

  it("omits authorization only when an unauthenticated local endpoint is opted in", async () => {
    let observedAuthorization: string | undefined;
    const client = OpenAICompatibleFetchClient({
      baseUrl: "http://127.0.0.1:8011/v1",
      allowUnauthenticated: true,
      fetch: async (_input, init) => {
        observedAuthorization = init.headers.authorization;
        return eventStream({
          choices: [
            { delta: { content: "local response" }, finish_reason: "stop" },
          ],
        });
      },
    });

    await expect(chunks(client, null)).resolves.toEqual([
      { type: "response_started" },
      { type: "text", text: "local response" },
      { type: "completed", finishReason: "stop" },
    ]);
    expect(observedAuthorization).toBeUndefined();
  });
});
