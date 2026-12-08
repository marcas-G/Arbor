import {
  ContextEpochNumber,
  ExecutionId,
  ProviderTurnId,
  parse,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  ModelCapabilityPort,
  SkillRegistry,
  ToolCatalogPort,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vitest";
import {
  type ContextFragment,
  canonicalInstructionTrust,
  contextFragment,
  hashInstructionContent,
  type InstructionFragment,
  latestSessionInputIndex,
  ModelContext,
  ModelContextLive,
  projectCompressibleHistory,
  WORK_EXECUTION_PROGRAM,
} from "../src/index.js";

const capability = Layer.succeed(ModelCapabilityPort, {
  resolve: () =>
    Effect.succeed({
      modelRef: "model-a",
      family: "family-a",
      contextWindow: 1000,
      outputCeiling: 200,
      toolProtocol: "json",
    }),
});
const skills = Layer.succeed(SkillRegistry, {
  available: () => Effect.succeed([]),
  load: () => Effect.die("no skills in test"),
});
const tools = Layer.succeed(ToolCatalogPort, {
  visibleRefs: () => Effect.succeed([]),
  resolveForModel: () => Effect.die("no tools in test"),
});
const app = Layer.mergeAll(
  capability,
  skills,
  tools,
  Layer.provide(ModelContextLive, Layer.mergeAll(capability, skills, tools)),
);

const fragment = (
  identity: string,
  authorityRole: InstructionFragment["authorityRole"],
  contentRef = identity,
): InstructionFragment => ({
  identity,
  revision: 1,
  hash: hashInstructionContent(contentRef),
  semanticKind: "K",
  source: "Canonical",
  scope: identity,
  authorityRole,
  strength: authorityRole <= "A3" ? "Hard" : "Soft",
  compositionMode: "Constrain",
  activationCondition: "always",
  lifetime: "Pinned",
  cacheClass: "Stable",
  budgetClass: "b",
  modelCompatibility: [],
  contentRef,
  provenance: canonicalInstructionTrust,
});

const makeContextFragment = (
  ref: string,
  retention: ContextFragment["retention"],
  tokens: number,
): ContextFragment =>
  contextFragment({
    ref,
    layer: "C3",
    retention,
    cacheClass: "Stable",
    tokens,
    provenance: {
      provenanceKind: "ModelDerived",
      instructionCapability: "DataOnly",
      epistemicStatus: "Unverified",
    },
  });

const input = (overrides: Record<string, unknown> = {}) => ({
  executionId: parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789a1"),
  sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789a1"),
  contextEpoch: parse(ContextEpochNumber)(0),
  providerTurnId: parse(ProviderTurnId)(
    "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
  ),
  binding: {
    _tag: "ResponsibilityBoundAgentBinding" as const,
    workspaceId: parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a1"),
  },
  workspaceId: parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a1"),
  cognitiveMode: "execute",
  program: WORK_EXECUTION_PROGRAM,
  fragments: [fragment("work-objective", "A3")],
  instructionContents: new Map([["work-objective", "work-objective"]]),
  contextFragments: [] as ReadonlyArray<ContextFragment>,
  budget: {
    modelWindow: 1000,
    outputReserve: 200,
    protocolReserve: 100,
    toolReserve: 100,
  },
  controlBasis: {
    projectPolicyRevision: 0,
    workspacePolicyRevision: 0,
    responsibilityRevision: 0,
    resourceBoundaryRevision: 0,
    authorizationDigest: "d",
    environmentRevision: "e",
  },
  maxOutputTokens: 128,
  bodySkillIds: [],
  turnProfile: {
    purpose: "WorkspaceWork" as const,
    profileVersion: "turn-profile-v1" as const,
    outputContractRef: "tool-invocation-v1",
    executableTools: [],
    controlTools: [],
    contextPolicyRef: "workspace-work-context-v1",
    fingerprint: "tpf_test",
  },
  ...overrides,
});

const prepare = (i: ReturnType<typeof input>) =>
  Effect.provide(
    Effect.gen(function* () {
      const modelContext = yield* ModelContext;
      return yield* modelContext.prepareTurn(i as never);
    }),
    app,
  ) as Effect.Effect<unknown, unknown, never>;

describe("prepareTurn", () => {
  it.effect("returns Ready for a resolvable, fitting turn", () =>
    Effect.gen(function* () {
      const result = (yield* prepare(input())) as { _tag: string };
      expect(result._tag).toBe("Ready");
    }),
  );

  it.effect(
    "returns NeedsCompaction when optional context must be evicted",
    () =>
      Effect.gen(function* () {
        const result = (yield* prepare(
          input({
            contextFragments: [makeContextFragment("big", "Evictable", 900)],
          }),
        )) as { _tag: string; reason?: string };
        expect(result._tag).toBe("NeedsCompaction");
        expect(result.reason).toBe("BudgetPressure");
      }),
  );

  it.effect(
    "returns GovernanceBlocked for an unresolvable canonical conflict",
    () =>
      Effect.gen(function* () {
        const result = (yield* prepare(
          input({
            fragments: [
              fragment("a", "A3", "x"),
              { ...fragment("b", "A3", "y"), scope: "a" },
            ],
          }),
        )) as { _tag: string };
        expect(result._tag).toBe("GovernanceBlocked");
      }),
  );

  it.effect("fails ContextUnsatisfiable when hard control cannot fit", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.provide(
          Effect.gen(function* () {
            const modelContext = yield* ModelContext;
            return yield* modelContext.prepareTurn(
              input({
                contextFragments: [makeContextFragment("huge", "Pinned", 900)],
              }) as never,
            );
          }),
          app,
        ) as Effect.Effect<unknown, unknown, never>,
      );
      expect(exit._tag).toBe("Failure");
      void Option;
    }),
  );

  it.effect("counts provider messages in the context window", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.provide(
          Effect.gen(function* () {
            const modelContext = yield* ModelContext;
            return yield* modelContext.prepareTurn(
              input({
                messages: [{ role: "tool", text: "x".repeat(4000) }],
              }) as never,
            );
          }),
          app,
        ) as Effect.Effect<unknown, unknown, never>,
      );
      expect(exit._tag).toBe("Failure");
    }),
  );

  it.effect(
    "routes a compressible input item through context planning exactly once",
    () =>
      Effect.gen(function* () {
        const item = {
          _tag: "Message" as const,
          role: "user" as const,
          text: "history ".repeat(500),
        };
        const projectedHistory = projectCompressibleHistory({
          inputItems: [item],
          sourceRefs: ["session:InboxEntry:old"],
          compressibleIndexes: [0],
        });
        const result = (yield* prepare(
          input({
            inputItems: [item],
            ...projectedHistory,
          }),
        )) as { _tag: string; reason?: string };

        expect(result).toEqual({
          _tag: "NeedsCompaction",
          reason: "BudgetPressure",
        });
        expect(projectedHistory.contextFragments).toMatchObject([
          {
            ref: "history:session:InboxEntry:old",
            layer: "C3",
            retention: "Compressible",
            provenance: {
              provenanceKind: "AuthenticatedHuman",
              instructionCapability: "DataOnly",
            },
          },
        ]);
      }),
  );

  it.effect(
    "keeps a post-checkpoint tail over 64 rows for explicit budget compaction",
    () =>
      Effect.gen(function* () {
        const inputItems = [
          {
            _tag: "CompactionCheckpoint" as const,
            implementation: "Summary" as const,
            summaryText: "continuation checkpoint",
            fromEpoch: parse(ContextEpochNumber)(0),
            toEpoch: parse(ContextEpochNumber)(1),
            retainedFrontierRef: "frontier:test:epoch-0",
          },
          ...Array.from({ length: 71 }, (_, index) => ({
            _tag: "Message" as const,
            role: "user" as const,
            text: `post-checkpoint item ${index} ${"durable detail ".repeat(20)}`,
          })),
        ];
        const projectedHistory = projectCompressibleHistory({
          inputItems,
          sourceRefs: inputItems.map((_, index) => `session:typed:${index}`),
          compressibleIndexes: Array.from(
            { length: 71 },
            (_, index) => index + 1,
          ),
        });

        expect(projectedHistory.compressibleInputItemIndexes).toEqual(
          Array.from({ length: 71 }, (_, index) => index + 1),
        );
        const result = (yield* prepare(
          input({
            inputItems,
            ...projectedHistory,
          }),
        )) as { _tag: string; reason?: string };

        expect(result).toEqual({
          _tag: "NeedsCompaction",
          reason: "BudgetPressure",
        });
      }),
  );

  it.effect(
    "charges fitting history to either fixed input or its fragment, not both",
    () =>
      Effect.gen(function* () {
        const item = {
          _tag: "Message" as const,
          role: "user" as const,
          text: "history ".repeat(260),
        };
        const projectedHistory = projectCompressibleHistory({
          inputItems: [item],
          sourceRefs: ["session:InboxEntry:older"],
          compressibleIndexes: [0],
        });
        const result = (yield* prepare(
          input({
            inputItems: [item],
            ...projectedHistory,
          }),
        )) as { _tag: string };

        expect(result._tag).toBe("Ready");
      }),
  );

  it("keeps observation evidence data-only in C4 history fragments", () => {
    const projected = projectCompressibleHistory({
      inputItems: [
        {
          _tag: "ToolResult",
          callRef: "call-1",
          toolName: "read",
          status: "Succeeded",
          outputText: "observed value",
          observationRef: "obs-1",
          artifactRefs: [],
          truncated: false,
        },
      ],
      sourceRefs: ["session:ToolResult:obs-1"],
      compressibleIndexes: [0],
    });

    expect(projected.contextFragments).toMatchObject([
      {
        ref: "history:session:ToolResult:obs-1",
        layer: "C4",
        retention: "Compressible",
        provenance: {
          provenanceKind: "ToolObservation",
          instructionCapability: "DataOnly",
          epistemicStatus: "Unverified",
        },
      },
    ]);
  });

  it("retains the latest attachment as current Session input", () => {
    expect(
      latestSessionInputIndex([
        { _tag: "Message", role: "user", text: "older input" },
        {
          _tag: "AttachmentRef",
          ref: "attachment:current",
          mediaType: "text/plain",
          trust: "DataOnly",
        },
      ]),
    ).toBe(1);
  });

  it.effect(
    "keeps current input in the fixed budget when older history is compressible",
    () =>
      Effect.gen(function* () {
        const current = {
          _tag: "Message" as const,
          role: "user" as const,
          text: "current",
        };
        const history = {
          _tag: "Message" as const,
          role: "user" as const,
          text: "history ".repeat(500),
        };
        const estimatedTokens =
          4 + Math.ceil(JSON.stringify(history).length / 4);
        const result = (yield* prepare(
          input({
            inputItems: [history, current],
            compressibleInputItemIndexes: [0],
            contextFragments: [
              contextFragment({
                ref: "conversation-history:older-turns",
                layer: "C3",
                retention: "Compressible",
                cacheClass: "TurnDynamic",
                tokens: estimatedTokens,
                provenance: {
                  provenanceKind: "AuthenticatedHuman",
                  instructionCapability: "DataOnly",
                  epistemicStatus: "Established",
                },
              }),
            ],
          }),
        )) as { _tag: string; reason?: string };

        expect(result).toEqual({
          _tag: "NeedsCompaction",
          reason: "BudgetPressure",
        });
      }),
  );

  it.effect(
    "triggers NeedsCompaction when Conversation history exceeds availableTokens (S-05(2))",
    () =>
      Effect.gen(function* () {
        const result = (yield* Effect.provide(
          Effect.gen(function* () {
            const modelContext = yield* ModelContext;
            return yield* modelContext.prepareTurn(
              input({
                conversationMessages: [
                  { role: "user", text: "older conversation ".repeat(500) },
                  { role: "assistant", text: "prior response" },
                  { role: "user", text: "current input" },
                ],
                contextFragments: [],
              }) as never,
            );
          }),
          app,
        )) as { _tag: string; reason?: string };

        expect(result).toEqual({
          _tag: "NeedsCompaction",
          reason: "BudgetPressure",
        });
      }),
  );

  it.effect(
    "R3.4: forwards reasoningEffort from PrepareTurnInput onto PortableModelRequest",
    () =>
      Effect.gen(function* () {
        const result = (yield* prepare(
          input({
            reasoningEffort: "xhigh",
          }),
        )) as {
          _tag: string;
          turn?: { request: { reasoningEffort?: string } };
        };
        expect(result._tag).toBe("Ready");
        expect(result.turn?.request.reasoningEffort).toBe("xhigh");
      }),
  );

  it.effect(
    "R8.2: includes compressible conversation history and calibrationFactor in budgetEvidence.estimatedTokens",
    () =>
      Effect.gen(function* () {
        const historyItem = {
          _tag: "Message" as const,
          role: "user" as const,
          text: "history ".repeat(40),
        };
        const currentItem = {
          _tag: "Message" as const,
          role: "user" as const,
          text: "current question",
        };
        const uncalibratedHistory = projectCompressibleHistory({
          inputItems: [historyItem, currentItem],
          sourceRefs: ["session:1", "session:2"],
          compressibleIndexes: [0],
        });
        const calibratedHistory = projectCompressibleHistory({
          inputItems: [historyItem, currentItem],
          sourceRefs: ["session:1", "session:2"],
          compressibleIndexes: [0],
          calibrationFactor: 2,
        });
        expect(calibratedHistory.contextFragments[0]?.tokens).toBeGreaterThan(
          uncalibratedHistory.contextFragments[0]?.tokens ?? 0,
        );

        const withoutHistory = (yield* prepare(
          input({
            inputItems: [currentItem],
          }),
        )) as {
          _tag: string;
          turn?: {
            manifest: {
              budgetEvidence?: {
                estimatedTokens: number;
                calibrationFactor?: number;
              };
            };
          };
        };
        const withHistory = (yield* prepare(
          input({
            inputItems: [historyItem, currentItem],
            ...uncalibratedHistory,
          }),
        )) as typeof withoutHistory;
        const withCalibratedHistory = (yield* prepare(
          input({
            inputItems: [historyItem, currentItem],
            ...calibratedHistory,
            budgetCalibration: { calibrationFactor: 2 },
          }),
        )) as typeof withoutHistory;

        expect(withoutHistory._tag).toBe("Ready");
        expect(withHistory._tag).toBe("Ready");
        expect(withCalibratedHistory._tag).toBe("Ready");
        const baseTokens =
          withoutHistory.turn?.manifest.budgetEvidence?.estimatedTokens ?? 0;
        const historyTokens =
          withHistory.turn?.manifest.budgetEvidence?.estimatedTokens ?? 0;
        const calibratedTokens =
          withCalibratedHistory.turn?.manifest.budgetEvidence
            ?.estimatedTokens ?? 0;
        expect(historyTokens).toBe(
          baseTokens + (uncalibratedHistory.contextFragments[0]?.tokens ?? 0),
        );
        expect(calibratedTokens).toBeGreaterThan(historyTokens);
        expect(
          withCalibratedHistory.turn?.manifest.budgetEvidence
            ?.calibrationFactor,
        ).toBe(2);
      }),
  );

  it.effect(
    "R8.2: passes calibrationFactor into RootConversation minimalFixedTokens compaction fallback",
    () =>
      Effect.gen(function* () {
        // Available budget = 1000 - 200 - 100 - 100 = 600.
        // Latest message is 220 tokens uncalibrated (fits 600), 440 tokens at 2x (fits 600) -> NeedsCompaction.
        // When calibrationFactor is 3x, minimalFixedTokens alone exceeds 600 -> ContextUnsatisfiable!
        const oversizedLatest = {
          role: "user" as const,
          text: "a".repeat(880),
        };
        const older = {
          role: "user" as const,
          text: "b".repeat(1600),
        };
        const recoverable = (yield* prepare(
          input({
            conversationMessages: [older, oversizedLatest],
            budgetCalibration: { calibrationFactor: 2 },
          }),
        )) as { _tag: string; reason?: string };
        expect(recoverable).toEqual({
          _tag: "NeedsCompaction",
          reason: "BudgetPressure",
        });

        const exit = yield* Effect.exit(
          prepare(
            input({
              conversationMessages: [older, oversizedLatest],
              budgetCalibration: { calibrationFactor: 3 },
            }),
          ),
        );
        expect(exit._tag).toBe("Failure");
      }),
  );
});
