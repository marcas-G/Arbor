import {
  ContextEpochNumber,
  createWorkspace,
  type Execution,
  ExecutionId,
  makeWorkspacePolicy,
  ProjectId,
  ProviderTurnId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import { ModelContext, TurnProfileResolver } from "@arbor/model-context";
import {
  DecisionRequestStore,
  LocalPlanStore,
  type TransactionPortService,
  TransactionScope,
  WorkspaceKnowledgePort,
  WorkspacePlacementPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  makeExecutionBoundFixture,
  makeWorkExecutionFixture,
  makeWorkFixture,
  makeWorkspaceFixture,
} from "../../../packages/testkit/src/index.js";
import { loadDecisionWorkspaceContext } from "../src/decision/context/workspace.js";
import { assembleDecisionInstructions } from "../src/decision/preparation/instructions.js";
import { prepareTurnForDecision } from "../src/decision/preparation/turn.js";
import { GENERIC_INSTRUCTION_ASSETS } from "../src/prompt-assets.js";
import {
  assembleWorkContext,
  type WorkspaceHierarchyContext,
} from "../src/work-context.js";

describe("WorkContextAssembler", () => {
  it("assembles responsibility, boundary, constraints and verification facts as separate hard scopes", () => {
    const workspace = makeWorkspaceFixture({
      workspaceId: "ws_00000000-0000-7000-8000-0000000000c1",
      projectId: "prj_00000000-0000-7000-8000-0000000000c1",
      sessionId: "ses_00000000-0000-7000-8000-0000000000c1",
      resourcePath: ".",
    });
    const work = makeWorkFixture({
      workId: "wrk_00000000-0000-7000-8000-0000000000c1",
      projectId: String(workspace.projectId),
      workspaceId: String(workspace.workspaceId),
      objective: "produce report",
    });

    const assembled = assembleWorkContext(workspace, work);
    expect(assembled.fragments.map((fragment) => fragment.scope)).toEqual([
      "responsibility-definition",
      "resource-boundary",
      "workspace-hierarchy",
      "work-objective",
      "work-constraints",
      "completion-expectation",
      "verification-mission-summary",
    ]);
    expect([...assembled.contents.values()].join("\n")).toContain(
      "produce report",
    );
    expect([...assembled.contents.values()].join("\n")).toContain(
      "test completion",
    );
    expect(
      assembled.fragments.every((fragment) => fragment.strength === "Hard"),
    ).toBe(true);
  });

  it("projects an ExecutionBound mission as a hard instruction", () => {
    const workspace = makeWorkspaceFixture({
      workspaceId: "ws_00000000-0000-7000-8000-0000000000c2",
      projectId: "prj_00000000-0000-7000-8000-0000000000c2",
      sessionId: "ses_00000000-0000-7000-8000-0000000000c2",
      resourcePath: ".",
    });
    const execution = makeExecutionBoundFixture({
      executionId: "exe_00000000-0000-7000-8000-0000000000c2",
      projectId: String(workspace.projectId),
      workspaceId: String(workspace.workspaceId),
      sessionId: String(workspace.primarySessionId),
      mission: "verify exact criteria and submit a canonical conclusion",
    });

    const assembled = assembleWorkContext(workspace, null, execution);
    expect(assembled.fragments.map((fragment) => fragment.scope)).toContain(
      "execution-bound-mission",
    );
    expect([...assembled.contents.values()].join("\n")).toContain(
      "submit a canonical conclusion",
    );
  });

  it("adds the completion protocol to WorkEpisode context", () => {
    const workspace = makeWorkspaceFixture({
      workspaceId: "ws_00000000-0000-7000-8000-0000000000c3",
      projectId: "prj_00000000-0000-7000-8000-0000000000c3",
      sessionId: "ses_00000000-0000-7000-8000-0000000000c3",
      resourcePath: ".",
    });
    const work = makeWorkFixture({
      workId: "wrk_00000000-0000-7000-8000-0000000000c3",
      projectId: String(workspace.projectId),
      workspaceId: String(workspace.workspaceId),
      objective: "confirm status",
    });
    const execution = makeWorkExecutionFixture({
      executionId: "exe_00000000-0000-7000-8000-0000000000c3",
      projectId: String(workspace.projectId),
      workspaceId: String(workspace.workspaceId),
      sessionId: String(workspace.primarySessionId),
      workId: String(work.workId),
    });
    const assembled = assembleWorkContext(workspace, work, execution);
    const combined = [...assembled.contents.values()].join("\n");
    expect(combined).toContain("call claim_completion");
    expect(combined).toContain("strict-tree W2W coordination controls");
    expect(combined).toContain("call escalate with structured category");
  });

  it("does not expose the host filesystem path in the model resource context", () => {
    const workspace = makeWorkspaceFixture({
      workspaceId: "ws_00000000-0000-7000-8000-0000000000c4",
      projectId: "prj_00000000-0000-7000-8000-0000000000c4",
      sessionId: "ses_00000000-0000-7000-8000-0000000000c4",
      resourcePath: "/srv/private/project",
    });

    const assembled = assembleWorkContext(workspace, null);
    const boundary = assembled.contents.get(
      "resource-boundary:ws_00000000-0000-7000-8000-0000000000c4:0",
    );

    expect(boundary).toContain('"executableFilesystemMount":"workspace"');
    expect(boundary).toContain('"pathConvention":"mount-relative"');
    expect(boundary).not.toContain("/srv/private/project");
  });

  it("emits canonical A2 WorkspaceHierarchy with accurate roleTier, ancestry, allowedWriteGlobs, isolationKind, and formationAuthority", () => {
    const rootWs = {
      ...makeWorkspaceFixture({
        workspaceId: "ws_00000000-0000-7000-8000-0000000000d0",
        projectId: "prj_00000000-0000-7000-8000-0000000000d0",
        sessionId: "ses_00000000-0000-7000-8000-0000000000d0",
        resourcePath: ".",
      }),
      depth: 0,
      isolationRoot: {
        _tag: "ProjectRootDirect" as const,
        hostRealPath: "/repo",
      },
      responsibilityScope: { allowedWriteGlobs: ["**"] },
    };
    const rootHierarchy: WorkspaceHierarchyContext = {
      depth: 0,
      maxDepth: 4,
      remainingDepth: 4,
      ancestry: [],
      directChildrenCount: 2,
      pendingFormationCount: 1,
    };
    const rootAssembled = assembleWorkContext(
      rootWs,
      null,
      undefined,
      rootHierarchy,
    );
    const rootFrag = rootAssembled.fragments.find(
      (f) => f.scope === "workspace-hierarchy",
    );
    expect(rootFrag).toMatchObject({
      identity: `workspace-hierarchy:${rootWs.workspaceId}`,
      semanticKind: "WorkspaceHierarchy",
      authorityRole: "A2",
      source: "Canonical",
    });
    const rootText =
      rootAssembled.contents.get(rootFrag?.contentRef ?? "") ?? "";
    expect(rootText.startsWith("## Workspace Hierarchy & Role\n")).toBe(true);
    const rootJson = JSON.parse(rootText.split("\n")[1] ?? "{}");
    expect(rootJson).toEqual({
      roleTier: "RootArchitect",
      depth: 0,
      maxDepth: 4,
      remainingDepth: 4,
      isolationKind: "ProjectRootDirect",
      allowedWriteGlobs: ["**"],
      ancestry: [],
      directChildrenCount: 2,
      pendingFormationCount: 1,
      recommendedSpanOfControl: "3-5",
      maxDirectChildren: 6,
      formationAuthority: "FirstLayerHumanGated",
    });

    const domainWs = {
      ...makeWorkspaceFixture({
        workspaceId: "ws_00000000-0000-7000-8000-0000000000d1",
        projectId: "prj_00000000-0000-7000-8000-0000000000d0",
        parentWorkspaceId: "ws_00000000-0000-7000-8000-0000000000d0",
        sessionId: "ses_00000000-0000-7000-8000-0000000000d1",
        resourcePath: ".",
      }),
      depth: 1,
      isolationRoot: {
        _tag: "IsolatedGitWorktree" as const,
        worktreePath: "/tmp/wt",
        branchName: "arbor/l1",
        baseCommitSha: "abc123",
      },
      responsibilityScope: { allowedWriteGlobs: ["packages/auth/**"] },
    };
    const l1Assembled = assembleWorkContext(domainWs, null, undefined, {
      depth: 1,
      maxDepth: 4,
      remainingDepth: 3,
      ancestry: [{ name: "root", depth: 0, purpose: "Own repository" }],
      directChildrenCount: 0,
      pendingFormationCount: 0,
    });
    const l1Text =
      l1Assembled.contents.get(
        `workspace-hierarchy:${domainWs.workspaceId}:${domainWs.revision}`,
      ) ?? "";
    expect(JSON.parse(l1Text.split("\n")[1] ?? "{}")).toEqual({
      roleTier: "DomainLead",
      depth: 1,
      maxDepth: 4,
      remainingDepth: 3,
      isolationKind: "IsolatedGitWorktree",
      allowedWriteGlobs: ["packages/auth/**"],
      ancestry: [{ name: "root", depth: 0, purpose: "Own repository" }],
      directChildrenCount: 0,
      recommendedSpanOfControl: "3-5",
      maxDirectChildren: 6,
      formationAuthority: "DeepLayerAutonomousWithinCeiling",
    });

    const leafWs = {
      ...domainWs,
      workspaceId: parse(WorkspaceId)(
        "ws_00000000-0000-7000-8000-0000000000d4",
      ),
      depth: 4,
      isolationRoot: {
        _tag: "IsolatedSnapshotCopy" as const,
        copyPath: "/tmp/snap",
        baseSnapshotDigest: "sha256:xyz",
      },
      responsibilityScope: { allowedWriteGlobs: ["packages/auth/jwt/**"] },
    };
    const leafAssembled = assembleWorkContext(leafWs, null, undefined, {
      depth: 4,
      maxDepth: 4,
      remainingDepth: 0,
      ancestry: [
        { name: "root", depth: 0, purpose: "Own repository" },
        { name: "auth", depth: 1, purpose: "Auth domain" },
      ],
      directChildrenCount: 0,
      pendingFormationCount: 0,
    });
    const leafText =
      leafAssembled.contents.get(
        `workspace-hierarchy:${leafWs.workspaceId}:${leafWs.revision}`,
      ) ?? "";
    expect(JSON.parse(leafText.split("\n")[1] ?? "{}")).toMatchObject({
      roleTier: "ModuleExecutor",
      depth: 4,
      maxDepth: 4,
      remainingDepth: 0,
      isolationKind: "IsolatedSnapshotCopy",
      allowedWriteGlobs: ["packages/auth/jwt/**"],
      formationAuthority: "LeafMaxDepthReached",
    });
  });

  it("loads upward workspace ancestry (truncated <=120 chars), depth, and child counts in loadDecisionWorkspaceContext", async () => {
    const projectId = parse(ProjectId)(
      "prj_018f2b3c-4d5e-7abc-8def-0123456789d0",
    );
    const rootId = parse(WorkspaceId)(
      "ws_018f2b3c-4d5e-7abc-8def-0123456789d0",
    );
    const l1Id = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789d1");
    const l2Id = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789d2");
    const makeWs = (
      workspaceId: WorkspaceId,
      parentWorkspaceId: WorkspaceId | null,
      name: string,
      purpose: string,
      depth: number,
    ) =>
      createWorkspace({
        workspaceId,
        projectId,
        parentWorkspaceId,
        name,
        depth,
        responsibilityDefinition: {
          purpose,
          ownedResponsibilities: [name],
          obligations: [],
          includes: [],
          excludes: [],
          interfaces: [],
        },
        responsibilityRevision: parse(ResponsibilityRevision)(0),
        resourceBoundary: {
          basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
          addresses: [{ _tag: "FileTree", path: "/repo" }],
        },
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        agentBinding: {
          _tag: "ResponsibilityBoundAgentBinding",
          workspaceId,
        },
        primarySessionId: parse(SessionId)(
          "ses_018f2b3c-4d5e-7abc-8def-0123456789d0",
        ),
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
      });

    const longPurpose = `Root platform architecture ${"with detailed cross-cutting subsystem notes ".repeat(5)}`;
    const wsMap = new Map([
      [rootId, makeWs(rootId, null, "Root", longPurpose, 0)],
      [
        l1Id,
        makeWs(l1Id, rootId, "AuthDomain", "Own authentication domain", 1),
      ],
      [l2Id, makeWs(l2Id, l1Id, "JwtModule", "Own JWT signing", 2)],
    ]);
    const tx = {
      transact: <A, E>(body: Effect.Effect<A, E, TransactionScope>) =>
        Effect.provideService(body, TransactionScope, {
          session: { id: "hierarchy-test" },
        }),
    } as unknown as TransactionPortService;
    const execution: Execution = {
      executionId: parse(ExecutionId)(
        "exe_018f2b3c-4d5e-7abc-8def-0123456789d2",
      ),
      projectId,
      workspaceId: l2Id,
      sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789d2"),
      admittedAt: "2026-12-12T00:00:00Z",
      stopRequestedAt: null,
      state: { status: "Active", settlement: null },
      binding: {
        _tag: "WorkspaceExecution",
        workspaceId: l2Id,
        focus: { _tag: "Coordination" },
      },
    };
    const env = Layer.mergeAll(
      Layer.succeed(WorkspaceKnowledgePort, {
        load: () =>
          Effect.succeed({ workspaceId: l2Id, entries: [], fingerprint: "k0" }),
      }),
      Layer.succeed(WorkspacePlacementPort, {
        list: () => Effect.die("unused"),
        resolveChildRef: () => Effect.die("unused"),
        read: () => Effect.die("unused"),
        resolveResultRef: () => Effect.die("unused"),
      }),
      Layer.succeed(LocalPlanStore, {
        findByWork: () => Effect.succeed(Option.none()),
        upsert: () => Effect.void,
      } as never),
    );
    const loaded = await Effect.runPromise(
      loadDecisionWorkspaceContext(
        {
          input: { execution } as never,
          tx,
          workspaces: {
            findById: (id: WorkspaceId) => {
              const found = wsMap.get(id);
              return Effect.succeed(
                found === undefined ? Option.none() : Option.some(found),
              );
            },
            listActiveChildren: () => Effect.succeed([]),
          } as never,
          works: { findById: () => Effect.succeed(Option.none()) } as never,
        },
        false,
      ).pipe(Effect.provide(env)),
    );
    expect(loaded.hierarchy.depth).toBe(2);
    expect(loaded.hierarchy.maxDepth).toBe(4);
    expect(loaded.hierarchy.remainingDepth).toBe(2);
    expect(loaded.hierarchy.directChildrenCount).toBe(0);
    expect(loaded.hierarchy.pendingFormationCount).toBe(0);
    expect(loaded.hierarchy.ancestry).toHaveLength(2);
    expect(loaded.hierarchy.ancestry[0]?.name).toBe("Root");
    expect(loaded.hierarchy.ancestry[0]?.depth).toBe(0);
    expect(loaded.hierarchy.ancestry[0]?.purpose.length).toBeLessThanOrEqual(
      120,
    );
    expect(loaded.hierarchy.ancestry[1]).toEqual({
      name: "AuthDomain",
      depth: 1,
      purpose: "Own authentication domain",
    });
  });

  it("selects rootConversationAction for Root and childConversationAction for Child in assembleDecisionInstructions, and forwards depth + hasActiveChildren=false in prepareTurnForDecision", async () => {
    const projectId = "prj_00000000-0000-7000-8000-0000000000e0";
    const rootWs = makeWorkspaceFixture({
      workspaceId: "ws_00000000-0000-7000-8000-0000000000e0",
      projectId,
      sessionId: "ses_00000000-0000-7000-8000-0000000000e0",
      resourcePath: ".",
    });
    const childWs = {
      ...makeWorkspaceFixture({
        workspaceId: "ws_00000000-0000-7000-8000-0000000000e1",
        projectId,
        parentWorkspaceId: "ws_00000000-0000-7000-8000-0000000000e0",
        sessionId: "ses_00000000-0000-7000-8000-0000000000e1",
        resourcePath: ".",
      }),
      depth: 4,
    };
    const makeConvExecution = (wsId: WorkspaceId): Execution => ({
      executionId: parse(ExecutionId)(
        "exe_00000000-0000-7000-8000-0000000000e1",
      ),
      projectId: parse(ProjectId)(projectId),
      workspaceId: wsId,
      sessionId: parse(SessionId)("ses_00000000-0000-7000-8000-0000000000e1"),
      admittedAt: "2026-12-12T00:00:00Z",
      stopRequestedAt: null,
      state: { status: "Active", settlement: null },
      binding: {
        _tag: "WorkspaceExecution",
        workspaceId: wsId,
        focus: { _tag: "Coordination" },
      },
    });
    const tx = {
      transact: <A, E>(body: Effect.Effect<A, E, TransactionScope>) =>
        Effect.provideService(body, TransactionScope, {
          session: { id: "instr-test" },
        }),
    } as unknown as TransactionPortService;
    const providerTurnId = parse(ProviderTurnId)(
      "ptn_00000000-0000-7000-8000-0000000000e1",
    );
    const controlBasis = {
      projectPolicyRevision: 0,
      workspacePolicyRevision: 0,
      responsibilityRevision: 0,
      resourceBoundaryRevision: 0,
      authorizationDigest: "auth",
      environmentRevision: "env",
    };
    const decisionStoreLayer = Layer.succeed(DecisionRequestStore, {
      findById: () => Effect.succeed(Option.none()),
    } as never);

    const rootInstr = await Effect.runPromise(
      assembleDecisionInstructions(
        {
          input: { execution: makeConvExecution(rootWs.workspaceId) } as never,
          tx,
        },
        {
          workspace: Option.some(rootWs) as Option.Some<typeof rootWs>,
          currentWork: null,
          controlBasis,
          conversationExecution: true,
          loopStep: undefined,
          providerTurnId,
          inputItems: [],
          messageContextRefs: [],
          proposeSettlement: () => Effect.die("unused"),
        },
      ).pipe(Effect.provide(decisionStoreLayer)),
    );
    expect(rootInstr._tag).toBe("Assembled");
    if (rootInstr._tag === "Assembled") {
      expect(
        rootInstr.conversationActionFragments.map((f) => f.identity),
      ).toEqual(["root-conversation-action"]);
      expect(
        rootInstr.instructionContents.get(
          GENERIC_INSTRUCTION_ASSETS.rootConversationAction.contentRef,
        ),
      ).toContain("L0 Root Architect");
    }

    const childInstr = await Effect.runPromise(
      assembleDecisionInstructions(
        {
          input: { execution: makeConvExecution(childWs.workspaceId) } as never,
          tx,
        },
        {
          workspace: Option.some(childWs) as Option.Some<typeof childWs>,
          currentWork: null,
          hierarchy: {
            depth: 4,
            maxDepth: 4,
            remainingDepth: 0,
            ancestry: [{ name: "root", depth: 0, purpose: "root" }],
            directChildrenCount: 0,
            pendingFormationCount: 0,
          },
          controlBasis,
          conversationExecution: true,
          loopStep: undefined,
          providerTurnId,
          inputItems: [],
          messageContextRefs: [],
          proposeSettlement: () => Effect.die("unused"),
        },
      ).pipe(Effect.provide(decisionStoreLayer)),
    );
    expect(childInstr._tag).toBe("Assembled");
    if (childInstr._tag === "Assembled") {
      expect(
        childInstr.conversationActionFragments.map((f) => f.identity),
      ).toEqual(["child-conversation-action"]);
      const childText =
        childInstr.instructionContents.get(
          GENERIC_INSTRUCTION_ASSETS.childConversationAction.contentRef,
        ) ?? "";
      expect(childText).toContain("escalate");
      expect(childText).toContain("Progressive Elaboration (ADaPT)");
    }

    const resolveSpy = vi.fn((input: Record<string, unknown>) =>
      Effect.succeed({
        purpose: "WorkspaceWork" as const,
        profileVersion: "turn-profile-v1" as const,
        outputContractRef: "tool-invocation-v1",
        executableTools: [],
        controlTools: [],
        contextPolicyRef: "workspace-work-context-v1",
        fingerprint: "tpf_test",
        _captured: input,
      }),
    );
    const prepareTurnSpy = vi.fn(() =>
      Effect.succeed({
        _tag: "Ready" as const,
        turn: {
          manifest: {
            providerTurnId,
            contextEpoch: parse(ContextEpochNumber)(0),
            outputContractRef: "tool-invocation-v1",
          },
          request: { requestVersion: 2 },
        },
      }),
    );
    const workExec = makeWorkExecutionFixture({
      executionId: "exe_00000000-0000-7000-8000-0000000000e2",
      projectId,
      workspaceId: String(childWs.workspaceId),
      sessionId: "ses_00000000-0000-7000-8000-0000000000e1",
      workId: "wrk_00000000-0000-7000-8000-0000000000e2",
    });
    const prepLayer = Layer.mergeAll(
      decisionStoreLayer,
      Layer.succeed(TurnProfileResolver, { resolve: resolveSpy as never }),
      Layer.succeed(ModelContext, { prepareTurn: prepareTurnSpy as never }),
    );
    await Effect.runPromise(
      prepareTurnForDecision(
        {
          input: {
            execution: workExec,
            agentExecutionState: { currentMode: "execute" },
          } as never,
          capability: {
            modelRef: "test-model",
            contextWindow: 16_384,
            outputCeiling: 1024,
          } as never,
          tx,
          options: {} as never,
          now: () => Effect.succeed("2026-12-12T00:00:00Z"),
        },
        {
          turn: 0,
          repairAttempt: 0,
          repairFragments: [],
          providerTurnId,
          loopStep: undefined,
          loopStepIdentity: {
            executionId: workExec.executionId,
            logicalStepNo: 0,
            repairAttempt: 0,
          },
          workspace: Option.some(childWs) as Option.Some<typeof childWs>,
          currentWork: null,
          hierarchy: {
            depth: 4,
            maxDepth: 4,
            remainingDepth: 0,
            ancestry: [],
            directChildrenCount: 0,
            pendingFormationCount: 0,
          },
          conversation: {
            _tag: "Ready",
            conversationMessages: [],
            conversationContextRefs: [],
            conversationCheckpointItems: [],
            exactConversation: null,
            conversationExecution: false,
            conversationOwner: undefined,
            conversationProjection: undefined,
            conversationCurrentJob: undefined,
            placementExecution: false,
          },
          controlBasis,
          stepContext: {
            sessionId: workExec.sessionId,
            contextEpoch: parse(ContextEpochNumber)(0),
            logicalStepNo: 0,
            repairAttempt: 0,
            inputFrontier: { firstSequence: null, lastSequence: null },
            controlBasis,
            fingerprint: "sfp",
            bindingFingerprint: "bfp",
          },
          sessionProjection: { entries: [] } as never,
          historyContext: {
            contextFragments: [],
            compressibleInputItemIndexes: [],
          },
          inputItems: [],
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
          currentBindingFingerprint: "bfp",
          providerNativeSupported: false,
          compactionDependencies: {} as never,
          proposeSettlement: () => Effect.die("unused"),
        },
      ).pipe(Effect.provide(prepLayer)),
    );
    expect(resolveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        isRootWorkspace: false,
        hasActiveChildren: false,
        workspaceDepth: 4,
        maxWorkspaceDepth: 4,
      }),
    );
  });
});
