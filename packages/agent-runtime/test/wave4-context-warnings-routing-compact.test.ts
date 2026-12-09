import type { Execution } from "@arbor/domain";
import {
  ContextEpochNumber,
  ExecutionId,
  ProviderTurnId,
  parse,
  responsibilityBound,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  GENERIC_COGNITION_PROGRAM,
  ModelContext,
  ModelContextLive,
} from "@arbor/model-context";
import {
  ModelCapabilityPort,
  type ProjectInstructionDocument,
  type ProviderRunInput,
  SkillRegistry,
  type SkillRegistryService,
  sha256Hex,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { runConversationCheckpointCompaction } from "../src/checkpoint/conversation/compaction.js";
import type { ConversationAnsweredSource } from "../src/checkpoint/conversation/projection.js";
import {
  buildRepeatedActionWarningFragment,
  buildTurnBudgetWarningFragment,
  buildWorkspaceSnapshotFragment,
  extractActivePathsForTurn,
  routingRoleForTurn,
} from "../src/index.js";

const doc = (
  overrides: Partial<ProjectInstructionDocument>,
): ProjectInstructionDocument => ({
  identity: "project-instruction:AGENTS.md",
  relativePath: "AGENTS.md",
  sourceKind: "AgentsMd",
  content: "Base repository rule.",
  sha256: "abc123",
  truncated: false,
  ...overrides,
});

const makeSkillRegistry = (): SkillRegistryService => ({
  available: () => Effect.succeed([]),
  load: (skillId, tier) =>
    Effect.succeed({
      skillRef: {
        skillId,
        revision: 1,
        hash: "h1",
        disclosureTier: tier,
        provenance: {
          provenanceKind: "ImportedArtifact",
          instructionCapability: "DataOnly",
          epistemicStatus: "Unverified",
        },
      },
      content: "",
    }),
});

describe("Wave 4 — context activation, calibration, warnings, routing & compaction", () => {
  it("extracts active POSIX relative paths from ToolCall inputs and user messages", () => {
    const paths = extractActivePathsForTurn([
      {
        _tag: "Message",
        role: "user",
        text: "Please inspect ./apps/web/src/App.tsx and /etc/passwd and ../secret.txt plus packages/ports/src/index.ts",
      },
      {
        _tag: "ToolCall",
        callRef: "call_1",
        toolName: "read_file",
        argumentsJson: JSON.stringify({
          path: "./packages/agent-runtime/src/index.ts",
        }),
      },
      {
        _tag: "ToolCall",
        callRef: "call_2",
        toolName: "edit_file",
        argumentsJson: JSON.stringify({
          target: { path: "apps/single-workspace/src/main.ts" },
          paths: ["docs/design/00-problem-goals.md", "/tmp/ignore-abs"],
        }),
      },
    ]);

    expect(paths).toContain("apps/web/src/App.tsx");
    expect(paths).toContain("packages/ports/src/index.ts");
    expect(paths).toContain("packages/agent-runtime/src/index.ts");
    expect(paths).toContain("apps/single-workspace/src/main.ts");
    expect(paths).toContain("docs/design/00-problem-goals.md");
    expect(paths).not.toContain("/etc/passwd");
    expect(paths).not.toContain("../secret.txt");
    expect(paths).not.toContain("/tmp/ignore-abs");
  });

  it("activates scoped .arbor/rules only for matching activePaths, calibrates budget, and applies modelRefOverride", async () => {
    const workspaceId = parse(WorkspaceId)(
      "ws_01936c25-e1e6-7000-8000-000000000091",
    );
    const layer = Layer.provide(
      ModelContextLive,
      Layer.mergeAll(
        Layer.succeed(ModelCapabilityPort, {
          resolve: () =>
            Effect.succeed({
              modelRef: "anthropic:default",
              family: "anthropic",
              contextWindow: 32_000,
              outputCeiling: 2048,
              toolProtocol: "json",
            }),
        }),
        Layer.succeed(SkillRegistry, makeSkillRegistry()),
      ),
    );

    const prepared = await Effect.runPromise(
      Effect.gen(function* () {
        const mc = yield* ModelContext;
        return yield* mc.prepareTurn({
          executionId: parse(ExecutionId)(
            "exe_01936c25-e1e6-7000-8000-000000000091",
          ),
          sessionId: parse(SessionId)(
            "ses_01936c25-e1e6-7000-8000-000000000091",
          ),
          contextEpoch: parse(ContextEpochNumber)(0),
          providerTurnId: parse(ProviderTurnId)(
            "ptn_01936c25-e1e6-7000-8000-000000000091",
          ),
          binding: responsibilityBound(workspaceId),
          workspaceId,
          cognitiveMode: "execute",
          program: GENERIC_COGNITION_PROGRAM,
          fragments: [],
          contextFragments: [],
          budget: {
            modelWindow: 32_000,
            outputReserve: 2048,
            protocolReserve: 100,
            toolReserve: 100,
          },
          controlBasis: {
            projectPolicyRevision: 1,
            workspacePolicyRevision: 1,
            responsibilityRevision: 1,
            resourceBoundaryRevision: 1,
            workRevision: 1,
            authorizationDigest: "auth-wave4",
            environmentRevision: "env-wave4",
          },
          maxOutputTokens: 2048,
          bodySkillIds: [],
          modelRefOverride: "claude-sonnet-4-planning",
          activePaths: ["apps/web/src/components/Board.tsx"],
          budgetCalibration: {
            priorEstimatedTokens: 1000,
            providerObservedTokens: 1600,
            calibrationFactor: 1.0,
          },
          projectInstructions: [
            doc({
              identity: "project-instruction:.arbor/rules/web.md",
              relativePath: ".arbor/rules/web.md",
              sourceKind: "ScopedRule",
              paths: ["apps/web/**"],
              content: "Use Tailwind v4 design tokens in Web UI.",
            }),
            doc({
              identity: "project-instruction:.arbor/rules/sqlite.md",
              relativePath: ".arbor/rules/sqlite.md",
              sourceKind: "ScopedRule",
              paths: ["adapters/persistence-sqlite/**"],
              content: "Never concatenate SQL strings.",
            }),
          ],
          turnProfile: {
            purpose: "RootConversation",
            profileVersion: "turn-profile-v1",
            outputContractRef: "agent-directive-v1",
            executableTools: [],
            controlTools: [],
            contextPolicyRef: "root-conversation-v1",
            fingerprint: "fp-wave4",
          },
        });
      }).pipe(Effect.provide(layer)),
    );

    expect(prepared._tag).toBe("Ready");
    if (prepared._tag !== "Ready") return;
    expect(prepared.turn.request.modelRef).toBe("claude-sonnet-4-planning");
    expect(prepared.turn.manifest.modelRef).toBe("claude-sonnet-4-planning");
    expect(
      prepared.turn.manifest.budgetEvidence?.calibrationFactor,
    ).toBeGreaterThan(1.0);
    const renderedInstructions = JSON.stringify(
      prepared.turn.request.instructions,
    );
    expect(renderedInstructions).toContain("Use Tailwind v4 design tokens");
    expect(renderedInstructions).not.toContain("Never concatenate SQL strings");
  });

  it("builds turn budget soft warnings, D2 repeated-action warnings, workspace snapshot fragments, and role routes", () => {
    expect(buildTurnBudgetWarningFragment(1, 10)).toBeUndefined();
    const budgetWarn = buildTurnBudgetWarningFragment(9, 10);
    expect(budgetWarn).toBeDefined();
    expect(budgetWarn?.fragment.authorityRole).toBe("A3");
    expect(budgetWarn?.fragment.identity).toBe("turn-budget-soft-warning");
    expect(budgetWarn?.text).toContain("Turn 10 of 10");

    expect(
      buildRepeatedActionWarningFragment({ actionName: "read_file", count: 1 }),
    ).toBeUndefined();
    const repeatWarn = buildRepeatedActionWarningFragment({
      actionName: "read_file",
      count: 2,
    });
    expect(repeatWarn).toBeDefined();
    expect(repeatWarn?.fragment.authorityRole).toBe("A3");
    expect(repeatWarn?.fragment.identity).toBe(
      "d2-repeated-action-soft-warning",
    );
    expect(repeatWarn?.text).toContain("read_file");

    const snapshot = buildWorkspaceSnapshotFragment(
      "Git branch: master (abc1234)\nFiles:\n- packages/",
    );
    expect(snapshot?.fragment.authorityRole).toBe("A4");
    expect(snapshot?.fragment.cacheClass).toBe("SemiStable");
    expect(snapshot?.fragment.strength).toBe("Soft");
    expect(snapshot?.fragment.identity).toBe("workspace-environment-snapshot");

    expect(routingRoleForTurn("RootConversation", true)).toBe("Planning");
    expect(routingRoleForTurn("RootConversation", false)).toBe("Execution");
    expect(routingRoleForTurn("Verifier", false)).toBe("IndependentVerifier");
    expect(routingRoleForTurn("ExecutionBoundSpecialist", false)).toBe(
      "Subagent",
    );
  });

  it("threads focusHint and Compaction modelRef into runConversationCheckpointCompaction", async () => {
    const workspaceId = "ws_018f2b3c-4d5e-7abc-8def-0123456789d1" as never;
    const projectId = "prj_018f2b3c-4d5e-7abc-8def-0123456789d2" as never;
    const currentExecutionId =
      "exe_018f2b3c-4d5e-7abc-8def-0123456789d3" as never;
    const priorExecutionId =
      "exe_018f2b3c-4d5e-7abc-8def-0123456789d4" as never;
    const priorMessageId = "msg_018f2b3c-4d5e-7abc-8def-0123456789d6" as never;
    const currentMessageId = "msg_018f2b3c-4d5e-7abc-8def-0123456789d7";

    const source: ConversationAnsweredSource = {
      message: {
        messageId: priorMessageId,
        projectId,
        rootWorkspaceId: workspaceId,
        bodyRef: "Design the SQLite schema migration",
        createdAt: "2026-10-17T00:00:00.000Z",
      },
      responseBody: "Use schema version 59 with backup first.",
      job: {
        messageId: priorMessageId,
        projectId,
        rootWorkspaceId: workspaceId,
        revision: 2,
        nextAttemptNo: 1,
        state: {
          _tag: "Answered",
          executionId: priorExecutionId,
          responseBody: "Use schema version 59 with backup first.",
        },
      },
      attempt: {
        messageId: priorMessageId,
        attemptNo: 0,
        executionId: priorExecutionId,
        settledAt: "2026-10-17T00:00:01.000Z",
        settlementKind: "Completed",
        retryDecision: { _tag: "Answer" },
      },
      execution: {
        executionId: priorExecutionId,
        projectId,
        workspaceId,
        sessionId: "ses_prior" as never,
        binding: {
          _tag: "WorkspaceExecution",
          workspaceId,
          episode: {
            _tag: "ConversationResponseEpisode",
            messageId: priorMessageId,
            responseJobRevision: 0,
          },
        },
        admittedAt: "2026-10-17T00:00:00.000Z",
        stopRequestedAt: null,
        state: {
          status: "Settled",
          settlement: {
            _tag: "Completed",
            result: {
              _tag: "ConversationResponseProduced",
              messageId: priorMessageId,
            },
          },
        },
      } as Execution,
      manifestSource: {
        createdAt: "2026-10-17T00:00:00.000Z",
        messageId: priorMessageId,
        bodyRef: "Design the SQLite schema migration",
        bodySha256: sha256Hex("Design the SQLite schema migration"),
        responseBodySha256: sha256Hex(
          "Use schema version 59 with backup first.",
        ),
        answeredJobRevision: 2,
        responseExecutionId: priorExecutionId,
        attemptNo: 0,
        admissionJobRevision: 0,
      },
    };

    let capturedManifestJson: string | undefined;
    let capturedRequest: ProviderRunInput["request"] | undefined;
    const result = await Effect.runPromise(
      runConversationCheckpointCompaction(
        {
          execution: {
            executionId: currentExecutionId,
            projectId,
            workspaceId,
            sessionId: "ses_current" as never,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              episode: {
                _tag: "ConversationResponseEpisode",
                messageId: currentMessageId as never,
                responseJobRevision: 0,
              },
            },
            admittedAt: "2026-10-17T00:00:00.000Z",
            stopRequestedAt: null,
            state: { status: "Active", settlement: null },
          } as Execution,
          logicalStepNo: 1,
          owner: {
            rootWorkspaceId: workspaceId,
            contextEpoch: 0 as never,
            coveredThrough: null,
            checkpointKind: null,
            checkpointRef: null,
            bindingFingerprint: null,
            sourceManifestJson: null,
            producerExecutionId: null,
            producerProviderTurnId: null,
            updatedAt: "2026-10-17T00:00:00.000Z",
          },
          sources: [source],
          coveredThrough: {
            createdAt: "2026-10-17T00:00:00.000Z",
            messageId: priorMessageId,
          },
          currentMessageId,
          currentResponseJob: {
            messageId: currentMessageId as never,
            projectId,
            rootWorkspaceId: workspaceId,
            state: {
              _tag: "Running",
              attemptNo: 0,
              executionId: currentExecutionId,
            },
            revision: 1,
            nextAttemptNo: 1,
          } as never,
          checkpointKind: "Summary",
          bindingFingerprint: `p16fp_${"a".repeat(64)}`,
          modelRef: "claude-haiku-4-compaction",
          focusHint: "preserve migration schema",
          fence: {
            executionId: currentExecutionId,
            workerId: "worker:wave4",
            workerIncarnationId: "incarnation:wave4",
            fencingGeneration: 0 as never,
          },
          updatedAt: "2026-10-17T00:00:02.000Z",
        },
        {
          providerRuntime: {
            runTurn: (input: ProviderRunInput) => {
              capturedManifestJson = input.manifestJson;
              capturedRequest = input.request;
              return Effect.succeed({
                events: [
                  {
                    _tag: "TextDelta",
                    text: "Compact summary preserving schema v59.",
                  },
                ],
                attemptNo: 0,
                retryDecisions: [],
              } as never);
            },
          } as never,
          checkpointStore: {
            commit: () => Effect.succeed({ contextEpoch: 1 } as never),
          } as never,
          providerTurns: {
            findSettledResult: () => Effect.succeed({ _tag: "NotFound" }),
            findManifestByTurn: () =>
              Effect.succeed(
                capturedManifestJson === undefined ||
                  capturedRequest === undefined
                  ? null
                  : {
                      manifestId: "mfest_wave4_compact",
                      manifestJson: capturedManifestJson,
                      portableRequestJson: JSON.stringify(capturedRequest),
                    },
              ),
          } as never,
          blobs: {
            put: () => Effect.succeed("blob:compact_wave4" as never),
          } as never,
          admitProviderTurn: () =>
            Effect.succeed({
              activity: {
                _tag: "ProviderTurn",
                fingerprint: "CompactionSummary:wave4",
              },
              decision: "Continue" as const,
            }),
          completeProviderTurn: () => Effect.succeed("Continue" as const),
          tx: {
            transact: (effect: Effect.Effect<unknown, unknown>) => effect,
          } as never,
        },
      ),
    );

    expect(result).toMatchObject({
      checkpointKind: "Summary",
      checkpointRef: "blob:compact_wave4",
      newEpoch: 1,
    });
    expect(capturedRequest?.modelRef).toBe("claude-haiku-4-compaction");
    expect(
      capturedRequest?.instructions.some((i) =>
        i.text.includes(
          "Prioritize and preserve details related to: preserve migration schema",
        ),
      ),
    ).toBe(true);
  });
});
