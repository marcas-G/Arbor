import {
  ContextEpochNumber,
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  parse,
  responsibilityBound,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  type ControlToolCatalogPortService,
  ModelCapabilityPort,
  SkillRegistry,
  type ToolCatalogPortService,
} from "@arbor/ports";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import {
  computeTokenCalibrationFactor,
  estimatePortableInputItemTokens,
  estimateTextTokens,
  GENERIC_COGNITION_PROGRAM,
  ModelContext,
  ModelContextLive,
  makeTurnProfileResolver,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000010");
const workspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000010",
);
const workId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000010");
const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000010",
);
const sessionId = parse(SessionId)("ses_01950000-0000-7000-8000-000000000010");
const providerTurnId = parse(ProviderTurnId)(
  "ptn_01950000-0000-7000-8000-000000000010",
);

const testLayer = Layer.provide(
  ModelContextLive,
  Layer.mergeAll(
    Layer.succeed(ModelCapabilityPort, {
      resolve: () =>
        Effect.succeed({
          modelRef: "test-model",
          contextWindow: 1000,
          outputCeiling: 100,
          capabilities: [],
        } as never),
    }),
    Layer.succeed(SkillRegistry, {
      load: () => Effect.die("unused"),
      list: () => Effect.succeed([]),
    } as never),
  ),
);

describe("model-context harness regressions (S-05(2), 3.1)", () => {
  it("S-05(2): returns NeedsCompaction instead of ContextUnsatisfiable when RootConversation history exceeds availableTokens", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const modelContext = yield* ModelContext;
          return yield* modelContext.prepareTurn({
            executionId,
            sessionId,
            contextEpoch: parse(ContextEpochNumber)(0),
            providerTurnId,
            binding: responsibilityBound(workspaceId),
            workspaceId,
            cognitiveMode: "converse",
            program: GENERIC_COGNITION_PROGRAM,
            fragments: [],
            contextFragments: [],
            budget: {
              modelWindow: 1000,
              outputReserve: 100,
              protocolReserve: 50,
              toolReserve: 50,
            },
            controlBasis: {
              workspaceRevision: 1,
              workRevision: 0,
              inboxSequence: 0,
              policyRevision: 1,
            } as never,
            maxOutputTokens: 100,
            bodySkillIds: [],
            turnProfile: {
              purpose: "RootConversation",
              profileVersion: "turn-profile-v1",
              outputContractRef: "agent-directive-v1",
              executableTools: [],
              controlTools: [],
              contextPolicyRef: "root-conversation-v1",
              fingerprint: "fp_test",
            },
            conversationMessages: [
              { role: "user", text: "a".repeat(2000) },
              { role: "assistant", text: "b".repeat(2000) },
              { role: "user", text: "short follow-up question" },
            ],
          });
        }),
        testLayer,
      ),
    );

    expect(result).toEqual({
      _tag: "NeedsCompaction",
      reason: "BudgetPressure",
    });
  });

  it("3.1: estimates CJK and code tokens more accurately and calibrates from provider-observed usage", () => {
    const asciiTokens = estimateTextTokens("a".repeat(100));
    const cjkTokens = estimateTextTokens("你好世界".repeat(25)); // 100 CJK chars
    const codeTokens = estimateTextTokens(
      "const f=(a,b)=>{return a+b;};".repeat(4),
    );

    expect(asciiTokens).toBe(25);
    expect(cjkTokens).toBeGreaterThanOrEqual(120);
    expect(codeTokens).toBeGreaterThan(Math.ceil(116 / 4));

    const factor = computeTokenCalibrationFactor({
      estimatedTokens: 100,
      providerObservedTokens: 200,
    });
    expect(factor).toBe(2);
    expect(estimateTextTokens("a".repeat(100), factor)).toBe(50);
  });

  it("3.1: exposes core.control.escalate and hides retired resolve-work-blocker in WorkspaceWork turn profile", async () => {
    const toolCatalog: ToolCatalogPortService = {
      visibleRefs: () => Effect.succeed([]),
      resolveForModel: () => Effect.die("unused"),
    } as unknown as ToolCatalogPortService;
    const controlCatalog: ControlToolCatalogPortService = {
      visibleDefinitions: () =>
        Effect.succeed([
          {
            stableId: "core.control.wait",
            name: "wait",
            version: "1",
            hash: "h1",
            description: "wait",
            schemaJson: "{}",
          },
          {
            stableId: "core.control.resolve-work-blocker",
            name: "resolve_work_blocker",
            version: "1",
            hash: "h2",
            description: "resolve work blocker",
            schemaJson: "{}",
          },
          {
            stableId: "core.control.escalate",
            name: "escalate",
            version: "1",
            hash: "h3",
            description: "escalate to parent",
            schemaJson: "{}",
          },
        ] as never),
    };
    const resolver = makeTurnProfileResolver({
      toolCatalog,
      controlCatalog,
      verificationForExecution: () => Effect.succeed(Option.none()),
    });

    const profile = await Effect.runPromise(
      resolver.resolve({
        execution: {
          executionId,
          projectId,
          workspaceId,
          sessionId,
          binding: {
            _tag: "WorkspaceExecution",
            workspaceId,
            episode: {
              _tag: "WorkEpisode",
              workId,
              targetWorkRevision: 1,
            },
          },
        } as never,
        conversation: false,
      }),
    );

    expect(profile.purpose).toBe("WorkspaceWork");
    expect(profile.controlTools.map((tool) => tool.stableId)).toContain(
      "core.control.escalate",
    );
    expect(profile.controlTools.map((tool) => tool.stableId)).not.toContain(
      "core.control.resolve-work-blocker",
    );
  });

  it("estimates ReasoningAttachment tokens without double-counting encrypted_content or Anthropic signature alongside visible text", () => {
    const reasoningText =
      "Inspecting parser state and planning minimal edit. ".repeat(20);
    const plainEstimate = estimateTextTokens(reasoningText);
    const responsesWireItem = JSON.stringify({
      type: "reasoning",
      id: "rs_abc123",
      summary: [],
      content: [{ type: "reasoning_text", text: reasoningText }],
      encrypted_content: `strata.r1:${Buffer.from(
        JSON.stringify({ text: reasoningText }),
      ).toString("base64")}`,
    });
    const responsesTokens = estimatePortableInputItemTokens({
      _tag: "ReasoningAttachment",
      providerTurnId,
      modelRef: "model-openai-responses",
      protocolFamily: "openai-responses",
      bindingFingerprint: `p16fp_${"a".repeat(64)}`,
      opaquePayload: `${responsesWireItem}\n`,
    });
    // Must stay close to plain reasoning text rather than 2.5x–3.3x from double-counting base64 encrypted_content
    expect(responsesTokens).toBeGreaterThanOrEqual(plainEstimate);
    expect(responsesTokens).toBeLessThan(Math.ceil(plainEstimate * 1.4));

    const encryptedOnlyTokens = estimatePortableInputItemTokens({
      _tag: "ReasoningAttachment",
      providerTurnId,
      modelRef: "model-openai-responses",
      protocolFamily: "openai-responses",
      bindingFingerprint: `p16fp_${"a".repeat(64)}`,
      opaquePayload: `${JSON.stringify({
        type: "reasoning",
        id: "rs_enc_only",
        encrypted_content: "A".repeat(4000),
      })}\n`,
    });
    expect(encryptedOnlyTokens).toBeGreaterThan(400);
    expect(encryptedOnlyTokens).toBeLessThan(1200);

    const anthropicTokens = estimatePortableInputItemTokens({
      _tag: "ReasoningAttachment",
      providerTurnId,
      modelRef: "model-anthropic",
      protocolFamily: "anthropic-messages",
      bindingFingerprint: `p16fp_${"b".repeat(64)}`,
      opaquePayload: `${JSON.stringify({
        type: "thinking",
        thinking: reasoningText,
        signature: "S".repeat(3000),
      })}\n`,
    });
    expect(anthropicTokens).toBeGreaterThanOrEqual(plainEstimate);
    expect(anthropicTokens).toBeLessThan(Math.ceil(plainEstimate * 1.4));
  });
});
