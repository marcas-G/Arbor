import {
  type AgentExecutionState,
  ContextEpochNumber,
  type Execution,
  ExecutionId,
  makeWorkspacePolicy,
  ProjectId,
  ProviderTurnId,
  parse,
  Revision,
  SessionId,
  type Work,
  WorkId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  type ControlBasis,
  ModelContextLive,
  projectCompressibleHistory,
  type SessionTimelineProjection,
  TurnProfileResolverLive,
} from "@arbor/model-context";
import {
  ControlToolCatalogPort,
  DecisionRequestStore,
  ModelCapabilityPort,
  type ProviderRunInput,
  SkillRegistry,
  type SkillRegistryService,
  sha256Hex,
  ToolCatalogPort,
  TransactionPort,
  VerificationRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildAgentPreferenceFragments,
  buildResponseLanguageInstructionText,
  MAX_USER_GLOBAL_INSTRUCTIONS_CHARS,
  type ResolvedAgentPreferences,
  resolveResponseLanguageInstruction,
} from "../src/agent-preferences.js";
import { runConversationCheckpointCompaction } from "../src/checkpoint/conversation/compaction.js";
import type { ConversationAnsweredSource } from "../src/checkpoint/conversation/projection.js";
import { runSummaryCompaction } from "../src/compaction-coordinator.js";
import { prepareTurnForDecision } from "../src/decision/preparation/turn.js";

const PROJECT_ID = parse(ProjectId)("prj_01936c25-e1e6-7000-8000-000000000801");
const ROOT_WS = parse(WorkspaceId)("ws_01936c25-e1e6-7000-8000-000000000801");
const CHILD_WS = parse(WorkspaceId)("ws_01936c25-e1e6-7000-8000-000000000802");
const WORK_ID = parse(WorkId)("wrk_01936c25-e1e6-7000-8000-000000000801");
const SESSION_ID = parse(SessionId)("ses_01936c25-e1e6-7000-8000-000000000801");
const EXEC_ID = parse(ExecutionId)("exe_01936c25-e1e6-7000-8000-000000000801");
const TURN_ID = parse(ProviderTurnId)(
  "ptn_01936c25-e1e6-7000-8000-000000000801",
);
const BINDING_FP = `p16fp_${"a".repeat(64)}`;
const NOW_ISO = "2026-12-12T00:00:00.000Z";
const CONTROL_BASIS: ControlBasis = {
  projectPolicyRevision: 1,
  workspacePolicyRevision: 1,
  responsibilityRevision: 1,
  resourceBoundaryRevision: 1,
  authorizationDigest: "auth-prefs",
  environmentRevision: "env-prefs",
};

type TurnRole =
  | "RootConversation"
  | "ChildConversation"
  | "WorkspaceWork"
  | "ExecutionBoundSpecialist"
  | "Verifier";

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

const makeWorkspace = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
): Workspace => ({
  workspaceId,
  projectId: PROJECT_ID,
  parentWorkspaceId,
  name: parentWorkspaceId === null ? "root" : "child",
  responsibilityDefinition: {
    purpose: "Handle implementation tasks",
    ownedResponsibilities: ["packages/agent-runtime"],
    obligations: [],
    includes: ["packages/agent-runtime/**"],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: parse(Revision)(1) as never,
  resourceBoundary: {
    basisResponsibilityRevision: parse(Revision)(1) as never,
    addresses: [],
  },
  resourceBoundaryRevision: parse(Revision)(1) as never,
  agentBinding: { _tag: "Unbound" } as never,
  primarySessionId: SESSION_ID,
  currentWorkId: null,
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: parse(Revision)(1),
  lifecycle: "Active",
  revision: parse(Revision)(1),
});

const makeWork = (): Work => ({
  workId: WORK_ID,
  projectId: PROJECT_ID,
  workspaceId: CHILD_WS,
  objective: "Implement feature",
  why: "User request",
  constraints: ["Keep tests green"],
  completionExpectation: "All checks pass",
  verificationMission: {
    goal: "Verify implementation",
    criteria: [
      { criterionId: "crit-1", requirement: "Unit tests pass", required: true },
    ],
    riskRequirements: [],
  },
  provenance: { predecessorWorkId: null, reason: "human-initiated" },
  lifecycle: "Open",
  revision: parse(WorkRevision)(1),
});

const makeExecution = (kind: TurnRole) => {
  const rootWs = makeWorkspace(ROOT_WS, null);
  const childWs = makeWorkspace(CHILD_WS, ROOT_WS);
  const base = {
    executionId: EXEC_ID,
    projectId: PROJECT_ID,
    sessionId: SESSION_ID,
    admittedAt: NOW_ISO,
    stopRequestedAt: null,
    state: { status: "Active" as const, settlement: null },
  };
  if (kind === "RootConversation" || kind === "ChildConversation") {
    const ws = kind === "RootConversation" ? rootWs : childWs;
    const msgSuffix = kind === "RootConversation" ? "0801" : "0802";
    return {
      workspace: ws,
      work: null,
      conversationExecution: true,
      isVerifier: false,
      execution: {
        ...base,
        workspaceId: ws.workspaceId,
        binding: {
          _tag: "WorkspaceExecution" as const,
          workspaceId: ws.workspaceId,
          episode: {
            _tag: "ConversationResponseEpisode" as const,
            messageId:
              `msg_01936c25-e1e6-7000-8000-00000000${msgSuffix}` as never,
            responseJobRevision: 1,
          },
        },
      } satisfies Execution,
    };
  }
  if (kind === "WorkspaceWork") {
    return {
      workspace: childWs,
      work: makeWork(),
      conversationExecution: false,
      isVerifier: false,
      execution: {
        ...base,
        workspaceId: CHILD_WS,
        binding: {
          _tag: "WorkspaceExecution" as const,
          workspaceId: CHILD_WS,
          episode: {
            _tag: "WorkEpisode" as const,
            workId: WORK_ID,
            targetWorkRevision: parse(WorkRevision)(1),
          },
        },
      } satisfies Execution,
    };
  }
  const isVerifier = kind === "Verifier";
  const ws = isVerifier ? childWs : rootWs;
  return {
    workspace: ws,
    work: isVerifier ? makeWork() : null,
    conversationExecution: false,
    isVerifier,
    execution: {
      ...base,
      workspaceId: ws.workspaceId,
      binding: {
        _tag: "ExecutionBoundAgentBinding" as const,
        parentExecutionId: null,
        mission: isVerifier
          ? "Independently verify work outcome"
          : "Inspect repository files read-only",
      },
    } satisfies Execution,
  };
};

const makePreparationLayer = (isVerifier: boolean) => {
  const capabilityLayer = Layer.succeed(ModelCapabilityPort, {
    resolve: () =>
      Effect.succeed({
        modelRef: "anthropic:default",
        family: "anthropic",
        contextWindow: 32_000,
        outputCeiling: 2048,
        toolProtocol: "json",
      }),
  });
  return Layer.mergeAll(
    Layer.provide(
      ModelContextLive,
      Layer.mergeAll(
        capabilityLayer,
        Layer.succeed(SkillRegistry, makeSkillRegistry()),
      ),
    ),
    Layer.provide(
      TurnProfileResolverLive,
      Layer.mergeAll(
        Layer.succeed(ToolCatalogPort, {
          visibleRefs: () => Effect.succeed([]),
          resolveForModel: () => Effect.die("unused"),
        } as never),
        Layer.succeed(ControlToolCatalogPort, {
          visibleDefinitions: () => Effect.succeed([]),
        } as never),
        Layer.succeed(TransactionPort, {
          transact: (eff: Effect.Effect<unknown, unknown>) => eff,
        } as never),
        Layer.succeed(VerificationRepository, {
          findByExecutionId: () =>
            Effect.succeed(
              isVerifier
                ? Option.some({ verificationId: "ver_test" } as never)
                : Option.none(),
            ),
        } as never),
      ),
    ),
    Layer.succeed(DecisionRequestStore, {
      findById: () => Effect.succeed(Option.none()),
    } as never),
  );
};

const prepareForRole = async (
  role: TurnRole,
  loadAgentPreferences?: () => ResolvedAgentPreferences | undefined,
) => {
  const { execution, workspace, work, conversationExecution, isVerifier } =
    makeExecution(role);
  const episode =
    execution.binding._tag === "WorkspaceExecution" &&
    execution.binding.episode !== undefined
      ? execution.binding.episode
      : {
          _tag: "InboxEpisode" as const,
          entryKey: "specialist",
          inputKind: "Subagent",
        };
  const agentExecutionState: AgentExecutionState = {
    executionId: execution.executionId,
    episode,
    wakeReason: { _tag: "WorkSelected" },
    currentMode: "execute",
    activeSkillRefs: [],
    turnNo: 0,
    recentDirectiveRefs: [],
    recentActionFingerprints: [],
    updatedAt: NOW_ISO,
  };
  const sessionProjection: SessionTimelineProjection = {
    inputItems: [{ _tag: "Message", role: "user", text: "Hello" }],
    contextRefs: [],
    callRefs: [],
    instructionFragments: [],
    frontier: { firstSequence: null, lastSequence: null },
    reasoningAttachmentRefs: [],
  };
  const historyContext = projectCompressibleHistory({
    inputItems: sessionProjection.inputItems,
    sourceRefs: [],
    compressibleIndexes: [],
  });
  return Effect.runPromise(
    prepareTurnForDecision(
      {
        input: { execution, agentExecutionState },
        capability: {
          modelRef: "anthropic:default",
          family: "anthropic",
          contextWindow: 32_000,
          outputCeiling: 2048,
          toolProtocol: "json",
        },
        tx: {
          transact: (eff: Effect.Effect<unknown, unknown>) => eff,
        } as never,
        options: {
          ...(loadAgentPreferences === undefined
            ? {}
            : { loadAgentPreferences }),
        },
        now: () => Effect.succeed(NOW_ISO),
      },
      {
        turn: 0,
        repairAttempt: 0,
        repairFragments: [],
        providerTurnId: TURN_ID,
        loopStep: undefined,
        loopStepIdentity: {
          executionId: execution.executionId,
          logicalStepNo: 0,
          repairAttempt: 0,
        },
        workspace: Option.some(workspace) as Option.Some<Workspace>,
        currentWork: work,
        conversation: {
          _tag: "Ready",
          conversationMessages: conversationExecution
            ? [{ role: "user", text: "Hello" }]
            : [],
          conversationContextRefs: [],
          conversationCheckpointItems: [],
          exactConversation: null,
          conversationExecution,
          conversationOwner: undefined,
          conversationProjection: undefined,
          conversationCurrentJob: undefined,
          placementExecution: false,
        },
        controlBasis: CONTROL_BASIS,
        stepContext: {
          logicalStepNo: 0,
          repairAttempt: 0,
          sessionId: SESSION_ID,
          contextEpoch: parse(ContextEpochNumber)(0),
          controlBasis: CONTROL_BASIS,
          inputFrontier: { firstSequence: null, lastSequence: null },
          fingerprint: "step-fp",
          bindingFingerprint: BINDING_FP,
        },
        sessionProjection,
        historyContext,
        inputItems: [{ _tag: "Message", role: "user", text: "Hello" }],
        messageContextRefs: [],
        overflow: {
          overflowRecoveryAttempt: 0,
          replayPersistedContextLimit: false,
          resumeOverflowCompactionProviderTurnId: undefined,
          resumeOverflowNativeCompaction: false,
          resumeOverflowNativeCompactionInput: undefined,
          overflowReplacementProviderTurnId: undefined,
        },
        compactionAttempts: 0,
        currentBindingFingerprint: BINDING_FP,
        providerNativeSupported: false,
        compactionDependencies: {} as never,
        proposeSettlement: () =>
          Effect.succeed({ _tag: "Settle" as const, settlement: {} as never }),
      },
    ).pipe(Effect.provide(makePreparationLayer(isVerifier))),
  );
};

describe("Agent preferences fragment builder, turn preparation, and compaction injection", () => {
  it("builds A3 Hard response-language and A5 Soft global-instructions fragments and handles null/undefined/truncation", () => {
    const zhText = buildResponseLanguageInstructionText("zh-CN");
    const enText = buildResponseLanguageInstructionText("en");
    expect(zhText).toContain("Simplified Chinese (简体中文)");
    expect(zhText).toContain("compaction summaries");
    expect(enText).toContain("in English");
    expect(enText).toContain("compaction summaries");

    expect(buildAgentPreferenceFragments(undefined).fragments).toEqual([]);
    expect(buildAgentPreferenceFragments(undefined).contents.size).toBe(0);
    expect(resolveResponseLanguageInstruction(undefined)).toBeUndefined();

    const followInput = buildAgentPreferenceFragments({
      effectiveLanguage: null,
      globalInstructions: "   ",
    });
    expect(followInput.fragments).toEqual([]);
    expect(followInput.languageFragment).toBeUndefined();
    expect(followInput.globalInstructionsFragment).toBeUndefined();
    expect(
      resolveResponseLanguageInstruction({ effectiveLanguage: null }),
    ).toBeUndefined();

    const zhBuilt = buildAgentPreferenceFragments({
      effectiveLanguage: "zh-CN",
      globalInstructions: "  Prefer concise bullet points.  ",
    });
    expect(zhBuilt.fragments).toHaveLength(2);
    expect(zhBuilt.languageFragment?.fragment).toMatchObject({
      scope: "agent-response-language",
      contentRef: "prompt:user-preference:response-language:zh-CN:v1",
      authorityRole: "A3",
      strength: "Hard",
      semanticKind: "ResponseLanguagePolicy",
    });
    expect(zhBuilt.globalInstructionsFragment?.fragment).toMatchObject({
      scope: "user-global-instructions",
      contentRef: "prompt:user-preference:global-instructions:v1",
      authorityRole: "A5",
      strength: "Soft",
      semanticKind: "UserGlobalInstructions",
    });
    expect(
      zhBuilt.globalInstructionsFragment?.fragment.provenance
        .instructionCapability,
    ).not.toBe("CanonicalInstruction");
    expect(zhBuilt.globalInstructionsFragment?.text).toBe(
      "## User Global Instructions\nPrefer concise bullet points.",
    );

    const enBuilt = buildAgentPreferenceFragments({
      effectiveLanguage: "en",
      globalInstructions: "x".repeat(MAX_USER_GLOBAL_INSTRUCTIONS_CHARS + 250),
    });
    expect(enBuilt.languageFragment?.fragment.contentRef).toBe(
      "prompt:user-preference:response-language:en:v1",
    );
    expect(enBuilt.globalInstructionsFragment?.text).toBe(
      `## User Global Instructions\n${"x".repeat(MAX_USER_GLOBAL_INSTRUCTIONS_CHARS)}`,
    );
  });

  it("injects 0 preference fragments when loadAgentPreferences returns undefined", async () => {
    const prepared = await prepareForRole("WorkspaceWork", () => undefined);
    expect(prepared._tag).toBe("Prepared");
    if (prepared._tag !== "Prepared") return;
    expect(
      prepared.turnInput.request.instructions.some(
        (i) =>
          i.slotId === "agent-response-language" ||
          i.slotId === "user-global-instructions",
      ),
    ).toBe(false);
    expect(
      prepared.compactionWorkPinning.pinnedInstructions?.some(
        (i) => i.slotId === "agent-response-language",
      ),
    ).toBe(false);
  });

  it("injects language and global instructions across Root, Child, Work, Subagent, Verifier turns and pins language into Work compaction", async () => {
    let activePrefs: ResolvedAgentPreferences = {
      effectiveLanguage: "zh-CN",
      globalInstructions: "Always report test counts.",
    };
    const roles: ReadonlyArray<TurnRole> = [
      "RootConversation",
      "ChildConversation",
      "WorkspaceWork",
      "ExecutionBoundSpecialist",
      "Verifier",
    ];

    for (const role of roles) {
      const prepared = await prepareForRole(role, () => activePrefs);
      expect(prepared._tag).toBe("Prepared");
      if (prepared._tag !== "Prepared") continue;
      if (role === "Verifier" || role === "ExecutionBoundSpecialist") {
        expect(prepared.preparation.turn.manifest.turnProfile?.purpose).toBe(
          role,
        );
      }
      expect(
        prepared.turnInput.request.instructions.find(
          (i) => i.slotId === "agent-response-language",
        ),
      ).toMatchObject({
        slotId: "agent-response-language",
        authorityRole: "A3",
        text: buildResponseLanguageInstructionText("zh-CN"),
      });
      expect(
        prepared.turnInput.request.instructions.find(
          (i) => i.slotId === "user-global-instructions",
        ),
      ).toMatchObject({
        slotId: "user-global-instructions",
        authorityRole: "A5",
        text: "## User Global Instructions\nAlways report test counts.",
      });
      if (role === "WorkspaceWork") {
        expect(
          prepared.compactionWorkPinning.pinnedInstructions?.find(
            (i) => i.slotId === "agent-response-language",
          ),
        ).toEqual({
          slotId: "agent-response-language",
          authorityRole: "A3",
          text: buildResponseLanguageInstructionText("zh-CN"),
        });

        let capturedReq: ProviderRunInput["request"] | undefined;
        await Effect.runPromise(
          runSummaryCompaction(
            {
              execution: makeExecution("WorkspaceWork").execution,
              logicalStepNo: 1,
              currentEpoch: parse(ContextEpochNumber)(0),
              modelRef: "anthropic:default",
              bindingFingerprint: BINDING_FP,
              inputItems: [{ _tag: "Message", role: "user", text: "Do work" }],
              ...prepared.compactionWorkPinning,
              fence: {
                executionId: EXEC_ID,
                workerId: "worker:test",
                workerIncarnationId: "inc:test",
                fencingGeneration: 0 as never,
              },
            },
            {
              providerRuntime: {
                runTurn: (turnInput: ProviderRunInput) => {
                  capturedReq = turnInput.request;
                  return Effect.succeed({
                    events: [{ _tag: "TextDelta", text: "工作压缩摘要" }],
                    attemptNo: 0,
                    retryDecisions: [],
                  } as never);
                },
              } as never,
              sessions: {
                commitCompaction: () => Effect.succeed(undefined),
              } as never,
              tx: {
                transact: (eff: Effect.Effect<unknown, unknown>) => eff,
              } as never,
            },
          ),
        );
        expect(
          capturedReq?.instructions.find(
            (i) => i.slotId === "agent-response-language",
          ),
        ).toEqual({
          slotId: "agent-response-language",
          authorityRole: "A3",
          text: buildResponseLanguageInstructionText("zh-CN"),
        });
      }
    }

    // Dynamic live reload: switching preferences applies on the very next turn.
    activePrefs = { effectiveLanguage: "en", globalInstructions: "" };
    const nextTurn = await prepareForRole(
      "ChildConversation",
      () => activePrefs,
    );
    expect(nextTurn._tag).toBe("Prepared");
    if (nextTurn._tag === "Prepared") {
      expect(
        nextTurn.turnInput.request.instructions.find(
          (i) => i.slotId === "agent-response-language",
        )?.text,
      ).toBe(buildResponseLanguageInstructionText("en"));
      expect(
        nextTurn.turnInput.request.instructions.some(
          (i) => i.slotId === "user-global-instructions",
        ),
      ).toBe(false);
    }
  });

  it("appends responseLanguageInstruction to Conversation Checkpoint Compaction prompts only when provided", async () => {
    const priorExecId = parse(ExecutionId)(
      "exe_01936c25-e1e6-7000-8000-000000000811",
    );
    const curExecId = parse(ExecutionId)(
      "exe_01936c25-e1e6-7000-8000-000000000812",
    );
    const priorMsgId = "msg_01936c25-e1e6-7000-8000-000000000811";
    const curMsgId = "msg_01936c25-e1e6-7000-8000-000000000812";
    const source: ConversationAnsweredSource = {
      message: {
        messageId: priorMsgId as never,
        projectId: PROJECT_ID,
        rootWorkspaceId: ROOT_WS,
        bodyRef: "Explain the architecture",
        createdAt: NOW_ISO,
      } as never,
      job: {} as never,
      attempt: {} as never,
      execution: {} as never,
      responseBody: "Arbor uses workspaces and works.",
      manifestSource: {
        messageId: priorMsgId as never,
        createdAt: NOW_ISO,
        bodyRef: "Explain the architecture",
        bodySha256: sha256Hex("Explain the architecture"),
        responseBodySha256: sha256Hex("Arbor uses workspaces and works."),
        answeredJobRevision: 2,
        responseExecutionId: priorExecId,
        attemptNo: 0,
        admissionJobRevision: 0,
      },
    };

    const runCompactionWith = async (responseLanguageInstruction?: string) => {
      let capturedManifestJson: string | undefined;
      let capturedRequest: ProviderRunInput["request"] | undefined;
      await Effect.runPromise(
        runConversationCheckpointCompaction(
          {
            execution: {
              executionId: curExecId,
              projectId: PROJECT_ID,
              workspaceId: ROOT_WS,
              sessionId: SESSION_ID,
              binding: {
                _tag: "WorkspaceExecution",
                workspaceId: ROOT_WS,
                episode: {
                  _tag: "ConversationResponseEpisode",
                  messageId: curMsgId as never,
                  responseJobRevision: 0,
                },
              },
              admittedAt: NOW_ISO,
              stopRequestedAt: null,
              state: { status: "Active", settlement: null },
            } as Execution,
            logicalStepNo: 1,
            owner: {
              rootWorkspaceId: ROOT_WS,
              contextEpoch: parse(ContextEpochNumber)(0),
              coveredThrough: null,
              checkpointKind: null,
              checkpointRef: null,
              bindingFingerprint: null,
              sourceManifestJson: null,
              producerExecutionId: null,
              producerProviderTurnId: null,
              updatedAt: NOW_ISO,
            },
            sources: [source],
            coveredThrough: { createdAt: NOW_ISO, messageId: priorMsgId },
            currentMessageId: curMsgId,
            currentResponseJob: {
              messageId: curMsgId as never,
              projectId: PROJECT_ID,
              rootWorkspaceId: ROOT_WS,
              state: {
                _tag: "Running",
                attemptNo: 0,
                executionId: curExecId,
              },
              revision: 1,
              nextAttemptNo: 1,
            } as never,
            checkpointKind: "Summary",
            ...(responseLanguageInstruction === undefined
              ? {}
              : { responseLanguageInstruction }),
            bindingFingerprint: BINDING_FP,
            modelRef: "anthropic:default",
            fence: {
              executionId: curExecId,
              workerId: "worker:test",
              workerIncarnationId: "inc:test",
              fencingGeneration: 0 as never,
            },
            updatedAt: "2026-12-12T00:00:02.000Z",
          },
          {
            providerRuntime: {
              runTurn: (turnInput: ProviderRunInput) => {
                capturedManifestJson = turnInput.manifestJson;
                capturedRequest = turnInput.request;
                return Effect.succeed({
                  events: [{ _tag: "TextDelta", text: "对话压缩摘要" }],
                  attemptNo: 0,
                  retryDecisions: [],
                } as never);
              },
            } as never,
            checkpointStore: {
              commit: () =>
                Effect.succeed({
                  contextEpoch: parse(ContextEpochNumber)(1),
                } as never),
            } as never,
            providerTurns: {
              findSettledResult: () => Effect.succeed({ _tag: "NotFound" }),
              findManifestByTurn: () =>
                Effect.succeed(
                  capturedManifestJson === undefined ||
                    capturedRequest === undefined
                    ? null
                    : {
                        manifestId: "mfest_conv_prefs",
                        manifestJson: capturedManifestJson,
                        portableRequestJson: JSON.stringify(capturedRequest),
                      },
                ),
            } as never,
            blobs: {
              put: () => Effect.succeed("blob:conv_prefs" as never),
            } as never,
            tx: {
              transact: (eff: Effect.Effect<unknown, unknown>) => eff,
            } as never,
          },
        ),
      );
      return capturedRequest;
    };

    const baselineRequest = await runCompactionWith(undefined);
    expect(baselineRequest?.instructions).toHaveLength(1);
    expect(baselineRequest?.instructions[0]?.slotId).toBe("compaction");

    const zhPolicy = buildResponseLanguageInstructionText("zh-CN");
    const localizedRequest = await runCompactionWith(zhPolicy);
    expect(localizedRequest?.instructions).toHaveLength(2);
    expect(localizedRequest?.instructions[1]).toEqual({
      slotId: "agent-response-language",
      authorityRole: "A3",
      text: zhPolicy,
    });
  });
});
