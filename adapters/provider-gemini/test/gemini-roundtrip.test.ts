import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { ProviderTurnId, parse } from "@arbor/domain";
import {
  type CanonicalProviderEvent,
  type PortableModelRequestV2,
  ProviderPort,
  type ProviderPortEvent,
  SecretMaterial,
} from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  type GeminiFetchResponse,
  GeminiSdkError,
  geminiRequestBody,
  providerGeminiAdapter,
} from "../src/index.js";

const TURN_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789c2",
);
const VALID_FINGERPRINT = `p16fp_${"a".repeat(64)}`;

const sseResponse = (
  ...frames: ReadonlyArray<unknown>
): GeminiFetchResponse => ({
  ok: true,
  status: 200,
  body: new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
        ),
      );
      controller.close();
    },
  }),
});

const runTurnEvents = async (
  frames: ReadonlyArray<unknown>,
  request: PortableModelRequestV2,
): Promise<ReadonlyArray<CanonicalProviderEvent>> => {
  const layer = providerGeminiAdapter.layerFor({
    endpoint: "http://127.0.0.1:9002/v1beta",
    wireModelName: "gemini-2.5-pro",
    reasoning: { dialect: "gemini" as never, effort: "medium" },
    transportOverride: {
      fetch: async () => sseResponse(...frames),
    },
  });
  const collected: ReadonlyArray<ProviderPortEvent> = await Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* ProviderPort;
      const chunk = yield* Stream.runCollect(
        provider.runTurn({
          request,
          context: {
            providerTurnId: TURN_ID,
            attemptNo: 0,
            secretMaterial: SecretMaterial.of("gem-roundtrip-secret"),
            cancellationSignal: new AbortController().signal,
            turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
          },
        }),
      );
      return Array.from(chunk);
    }).pipe(Effect.provide(layer)),
  );
  return collected
    .filter(
      (item): item is Extract<ProviderPortEvent, { _tag: "Canonical" }> =>
        item._tag === "Canonical",
    )
    .map((item) => item.event);
};

describe("provider-gemini reasoning and tool round-trip", () => {
  it("round-trips thought, thoughtSignature, textSignature, and parallel functionCall/functionResponse", async () => {
    const turn1Request: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "model-gemini",
      instructions: [
        { slotId: "sys", authorityRole: "A0", text: "Use tools carefully." },
      ],
      inputItems: [{ _tag: "Message", role: "user", text: "Inspect a and b" }],
      toolDefinitions: [
        {
          name: "read",
          description: "Read a file",
          schemaJson:
            '{"type":"object","properties":{"path":{"type":"string"}}}',
        },
        {
          name: "grep",
          description: "Search files",
          schemaJson:
            '{"type":"object","properties":{"pattern":{"type":"string"}}}',
        },
      ],
      outputContractRef: "tool-invocation-v1",
      budget: { maxOutputTokens: 512 },
      cacheHints: [],
    };

    const events = await runTurnEvents(
      [
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    thought: true,
                    text: "I will read a.ts and grep b.",
                    thoughtSignature: "sig_thought_1",
                  },
                  {
                    text: "Checking both now.",
                    thoughtSignature: "sig_text_1",
                  },
                  {
                    functionCall: { name: "read", args: { path: "a.ts" } },
                    thoughtSignature: "sig_call_1",
                  },
                  {
                    functionCall: {
                      id: "explicit_call_2",
                      name: "grep",
                      args: { pattern: "b" },
                    },
                    thoughtSignature: "sig_call_2",
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 40,
            thoughtsTokenCount: 18,
            cachedContentTokenCount: 50,
          },
        },
      ],
      turn1Request,
    );

    const reasoningPayload = events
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

    const toolCalls = events.filter(
      (
        event,
      ): event is Extract<
        CanonicalProviderEvent,
        { _tag: "ToolCallProposed" }
      > => event._tag === "ToolCallProposed",
    );

    expect(toolCalls).toEqual([
      {
        _tag: "ToolCallProposed",
        callRef: `gemini_${TURN_ID}_1`,
        toolName: "read",
        argumentsJson: '{"path":"a.ts"}',
      },
      {
        _tag: "ToolCallProposed",
        callRef: "explicit_call_2",
        toolName: "grep",
        argumentsJson: '{"pattern":"b"}',
      },
    ]);
    expect(events).toContainEqual({
      _tag: "TurnCompleted",
      finishReason: "ToolCall",
    });

    // Ensure ReasoningDelta for call signature precedes ToolCallProposed.
    const sig1Index = events.findIndex(
      (event) =>
        event._tag === "ReasoningDelta" &&
        event.text.includes(`"callRef":"gemini_${TURN_ID}_1"`),
    );
    const call1Index = events.findIndex(
      (event) =>
        event._tag === "ToolCallProposed" &&
        event.callRef === `gemini_${TURN_ID}_1`,
    );
    expect(sig1Index).toBeGreaterThanOrEqual(0);
    expect(sig1Index).toBeLessThan(call1Index);

    const turn2Request: PortableModelRequestV2 = {
      ...turn1Request,
      inputItems: [
        { _tag: "Message", role: "user", text: "Inspect a and b" },
        { _tag: "Message", role: "assistant", text: "Checking both now." },
        {
          _tag: "ReasoningAttachment",
          providerTurnId: TURN_ID,
          modelRef: "model-gemini",
          protocolFamily: "gemini-generate-content",
          bindingFingerprint: VALID_FINGERPRINT,
          opaquePayload: reasoningPayload,
        },
        {
          _tag: "ToolCall",
          callRef: `gemini_${TURN_ID}_1`,
          toolName: "read",
          argumentsJson: '{"path":"a.ts"}',
        },
        {
          _tag: "ToolCall",
          callRef: "explicit_call_2",
          toolName: "grep",
          argumentsJson: '{"pattern":"b"}',
        },
        {
          _tag: "ToolResult",
          callRef: `gemini_${TURN_ID}_1`,
          toolName: "read",
          status: "Succeeded",
          outputText: "file-a-content",
          observationRef: "obs-1",
          artifactRefs: ["art-1"],
          truncated: false,
        },
        {
          _tag: "ControlResult",
          callRef: "explicit_call_2",
          actionKind: "grep",
          status: "Failed",
          outputText: "pattern not found",
          observationRef: "obs-2",
          canonicalRefs: ["ref-2"],
        },
      ],
    };

    const lowered = geminiRequestBody("gemini-2.5-pro", turn2Request, {
      dialect: "gemini" as never,
      effort: "medium",
    });

    expect(lowered.contents).toEqual([
      { role: "user", parts: [{ text: "Inspect a and b" }] },
      {
        role: "model",
        parts: [
          {
            thought: true,
            text: "I will read a.ts and grep b.",
            thoughtSignature: "sig_thought_1",
          },
          {
            text: "Checking both now.",
            thoughtSignature: "sig_text_1",
          },
          {
            functionCall: { name: "read", args: { path: "a.ts" } },
            thoughtSignature: "sig_call_1",
          },
          {
            functionCall: { name: "grep", args: { pattern: "b" } },
            thoughtSignature: "sig_call_2",
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "read",
              response: {
                callRef: `gemini_${TURN_ID}_1`,
                status: "Succeeded",
                output: 'file-a-content\n[Artifacts] ["art-1"]',
              },
            },
          },
          {
            functionResponse: {
              name: "grep",
              response: {
                callRef: "explicit_call_2",
                status: "Failed",
                output: '[Failed] pattern not found\n[CanonicalRefs] ["ref-2"]',
              },
            },
          },
        ],
      },
    ]);
  });

  it("rejects cross-protocol, invalid-fingerprint, orphan, and malformed ReasoningAttachments with 400", () => {
    const makeWithAttachment = (
      overrides: Partial<{
        protocolFamily: string;
        bindingFingerprint: string;
        opaquePayload: string;
      }>,
      orphan = false,
    ): PortableModelRequestV2 => ({
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "model-gemini",
      instructions: [],
      inputItems: [
        { _tag: "Message", role: "user", text: "hello" },
        ...(orphan
          ? []
          : [
              {
                _tag: "Message" as const,
                role: "assistant" as const,
                text: "hi",
              },
            ]),
        {
          _tag: "ReasoningAttachment",
          providerTurnId: TURN_ID,
          modelRef: "model-gemini",
          protocolFamily: overrides.protocolFamily ?? "gemini-generate-content",
          bindingFingerprint: overrides.bindingFingerprint ?? VALID_FINGERPRINT,
          opaquePayload:
            overrides.opaquePayload ?? '{"thought":true,"text":"valid"}\n',
        },
      ],
      toolDefinitions: [],
      outputContractRef: "oc",
      budget: { maxOutputTokens: 64 },
      cacheHints: [],
    });

    const invalidRequests = [
      makeWithAttachment({ protocolFamily: "anthropic-messages" }),
      makeWithAttachment({ bindingFingerprint: "bad-fp" }),
      makeWithAttachment({ opaquePayload: "{not-json" }),
      makeWithAttachment({ opaquePayload: "   \n  " }),
      makeWithAttachment({
        opaquePayload: '{"type":"thinking","thinking":"x","signature":"s"}\n',
      }),
      makeWithAttachment({ opaquePayload: '{"thought":true}\n' }),
      makeWithAttachment({ opaquePayload: '{"callRef":"c1"}\n' }),
      makeWithAttachment({}, true),
    ];

    for (const req of invalidRequests) {
      let caught: unknown;
      try {
        geminiRequestBody("gemini-2.5-pro", req);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GeminiSdkError);
      expect((caught as GeminiSdkError).status).toBe(400);
    }
  });
});
