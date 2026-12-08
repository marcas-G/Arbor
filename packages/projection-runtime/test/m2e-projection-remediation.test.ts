import {
  type Execution,
  ProjectId,
  parse,
  type Verification,
  type Work,
  WorkId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import type { SessionId, WorkWait } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  aggregateUsageByWorkspace,
  buildTreeView,
  deriveTranscriptPage,
  deriveUsageRows,
  deriveWorkspaceDetail,
  enforceFreshnessBarrier,
  MAX_REBUILD_CATCH_UP_ITERATIONS,
  MAX_TRANSCRIPT_LIMIT,
  makeEffectiveFactsQueryFace,
  makeProjectionQueryService,
  orchestrateRebuild,
  type ProjectionQueryRuntimeDeps,
  parseUsageJson,
  type RebuildOrchestrationDeps,
  resolveBarrier,
  type TranscriptDeps,
  type TreeViewDeps,
  type UsageDeps,
  type WorkspaceDetailDeps,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000501");
const rootWsId = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000502");
const childWsId = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000503");
const workRootId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000504");
const workChildId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000505");
const sessionId = "ses_01950000-0000-7000-8000-000000000506" as SessionId;

const makeWorkspace = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
  currentWorkId: WorkId | null,
): Workspace =>
  ({
    workspaceId,
    projectId,
    parentWorkspaceId,
    name: parentWorkspaceId === null ? "root" : "child",
    lifecycle: "Active",
    currentWorkId,
    revision: 1,
    resourceBoundaryRevision: 1,
    workspacePolicyRevision: 1,
    responsibilityDefinition: {
      purpose: "test",
      boundaries: [],
    } as unknown as Workspace["responsibilityDefinition"],
    resourceBoundary: {
      addresses: [],
      basisResponsibilityRevision: 1,
    } as unknown as Workspace["resourceBoundary"],
  }) as unknown as Workspace;

const makeWork = (
  workId: WorkId,
  workspaceId: WorkspaceId,
  revision = 1,
): Work =>
  ({
    workId,
    projectId,
    workspaceId,
    objective: `Objective for ${workId}`,
    why: "test",
    constraints: [],
    completionExpectation: "Verified",
    verificationMission: {
      criteria: [],
    } as unknown as Work["verificationMission"],
    provenance: {} as Work["provenance"],
    lifecycle: "Open",
    revision: parse(WorkRevision)(revision),
  }) as Work;

const makeQueryRuntimeDeps = (
  overrides: Partial<ProjectionQueryRuntimeDeps> = {},
): ProjectionQueryRuntimeDeps => {
  const rootWs = makeWorkspace(rootWsId, null, workRootId);
  const rootWork = makeWork(workRootId, rootWsId);
  const unused = () => Effect.succeed([] as never);
  return {
    journalLastSequence: () => Effect.succeed(10),
    projectIdOfWorkspace: () => Effect.succeed(projectId),
    tree: {
      listWorkspacesByProject: () => Effect.succeed([rootWs]),
      findWork: () => Effect.succeed(Option.some(rootWork)),
      listWorksByWorkspace: () => Effect.succeed([rootWork]),
      findActiveMainExecution: () => Effect.succeed(Option.none()),
      listActiveWaits: unused,
      listOpenVerifications: unused,
      classify: () =>
        Effect.succeed({ current: Option.some(workRootId), runnable: [] }),
      readAttentionRows: unused,
      listUsageTurns: unused,
    },
    attention: {
      listWorkspacesByProject: () => Effect.succeed([rootWs]),
      listWorksByWorkspace: () => Effect.succeed([rootWork]),
      listExecutionSettlementFacts: unused,
      listAttentionSourceExecutionBindings: unused,
      listOpenVerifications: unused,
      listUnsatisfiedDependencies: unused,
      findDependency: () => Effect.succeed(Option.none()),
      readEvents: unused,
      findAssignWorkBindingFailure: () => Effect.succeed(Option.none()),
      findSubmittedDecisionBindingFailure: () => Effect.succeed(Option.none()),
      listProjectedAssignWorkBindingFailures: unused,
      listProjectedDeliverReplayFailures: unused,
      listProjectedWorkspaceResourceActivations: unused,
      hasActiveWorkEpisode: () => Effect.succeed(false),
      listProjectedToolObservationReplayFailures: unused,
      listProjectedSandboxProviderUnavailableFailures: unused,
      listProjectedProcessExecutionUnavailable: unused,
      listSandboxRecoveryBindingFailures: unused,
      listSandboxPolicyDecisionRequired: unused,
      listConversationNeedsAttention: unused,
    },
    workspaceDetail: {
      findWorkspace: () => Effect.succeed(Option.some(rootWs)),
      findWork: () => Effect.succeed(Option.some(rootWork)),
      listWorksByWorkspace: () => Effect.succeed([rootWork]),
      findActiveMainExecution: () => Effect.succeed(Option.none()),
      listDependenciesByWorkspace: unused,
      listUnconsumedInbox: unused,
      listVerificationsByWork: unused,
      listEvidenceByVerification: unused,
      findAcceptanceByWorkRevision: () => Effect.succeed(Option.none()),
      journalLastSequence: () => Effect.succeed(10),
      readEventsAfter: unused,
      proposalOriginWorkspace: () => Effect.succeed(Option.none()),
    },
    workDetail: {
      findWork: () => Effect.succeed(Option.some(rootWork)),
      findAcceptanceByWorkRevision: () => Effect.succeed(Option.none()),
      findVerification: () => Effect.succeed(Option.none()),
    },
    currentWork: {
      findWorkspace: () => Effect.succeed(Option.some(rootWs)),
      findWork: () => Effect.succeed(Option.some(rootWork)),
      findActiveMainExecution: () => Effect.succeed(Option.none()),
    },
    verification: {
      findWork: () => Effect.succeed(Option.some(rootWork)),
      listVerificationsByWork: unused,
      listEvidenceByVerification: unused,
      findAcceptanceByWorkRevision: () => Effect.succeed(Option.none()),
    },
    dependency: {
      listDependenciesByProject: unused,
      listWorksByWorkspace: () => Effect.succeed([rootWork]),
      findWorkspace: () => Effect.succeed(Option.some({ projectId })),
    },
    transcript: {
      listSessionsByWorkspace: () => Effect.succeed([sessionId]),
      listEntries: unused,
      journalLastSequence: () => Effect.succeed(10),
    },
    usage: {
      listUsageTurns: unused,
      listWorkspacesByProject: () =>
        Effect.succeed([{ workspaceId: rootWsId, parentWorkspaceId: null }]),
    },
    inboxView: {
      listUnconsumedInbox: unused,
      listUnboundLegacyInbox: unused,
      journalLastSequence: () => Effect.succeed(10),
      projectIdOfWorkspace: () => Effect.succeed(projectId),
      findExecutableApproval: () => Effect.succeed(Option.none()),
      findToolDefinitionHash: () => Effect.succeed(Option.none()),
      resolveToolDefinition: () => Effect.succeed(Option.none()),
    },
    effectiveFacts: {
      findWorkspace: () => Effect.succeed(Option.some(rootWs)),
      findWork: () => Effect.succeed(Option.some(rootWork)),
      listWorksByWorkspace: () => Effect.succeed([rootWork]),
      listDependenciesByWorkspace: unused,
      listVerificationsByWorkspace: unused,
      listUnconsumedInbox: unused,
      journalLastSequence: () => Effect.succeed(10),
    },
    inboxReconcile: {
      listInboxRows: unused,
      listMessagesForRecipient: unused,
      listSpecialistSettlementFacts: unused,
    },
    ...overrides,
  };
};

describe("M2E R2.4c — Usage read-only normalization and non-settled retention", () => {
  it("includes reasoningTokens without double-counting cacheReadTokens and retains non-settled attempt tokens", () => {
    const settledWithReasoning = parseUsageJson(
      JSON.stringify({
        _tag: "UsageReported",
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 25,
        cacheWriteTokens: 10,
        reasoningTokens: 15,
      }),
      "2026-12-06T00:00:01.000Z",
    );
    expect(settledWithReasoning).toEqual({
      tokens: 190,
      cost: { _tag: "Unknown", reason: "PricingUnavailable" },
      settled: true,
    });

    // Retried / timed-out / cancelled attempt with usageJson but settledAt === null
    const unsettledWithUsage = parseUsageJson(
      JSON.stringify({
        _tag: "UsageReported",
        inputTokens: 80,
        outputTokens: 20,
        cacheReadTokens: 30,
        reasoningTokens: 5,
      }),
      null,
    );
    expect(unsettledWithUsage).toEqual({
      tokens: 135,
      cost: { _tag: "Unknown", reason: "PricingUnavailable" },
      settled: false,
    });

    // Negative / non-finite token fields are safely treated as 0
    expect(
      parseUsageJson(
        JSON.stringify({
          _tag: "UsageReported",
          inputTokens: -50,
          outputTokens: 12,
          reasoningTokens: null,
        }),
        null,
      ),
    ).toEqual({
      tokens: 12,
      cost: { _tag: "Unknown", reason: "PricingUnavailable" },
      settled: false,
    });

    expect(parseUsageJson(null, null)).toEqual({
      tokens: 0,
      cost: { _tag: "Unknown", reason: "UsageUnavailable" },
      settled: false,
    });
  });

  it("aggregates non-settled attempt tokens into workspace/subtree/project views while preserving settled turn count", async () => {
    const deps: UsageDeps = {
      listUsageTurns: () =>
        Effect.succeed([
          {
            workspaceId: rootWsId,
            usageJson: JSON.stringify({
              _tag: "UsageReported",
              inputTokens: 100,
              outputTokens: 50,
              reasoningTokens: 20,
            }),
            settledAt: "2026-12-06T00:00:01.000Z",
          },
          {
            workspaceId: childWsId,
            usageJson: JSON.stringify({
              _tag: "UsageReported",
              inputTokens: 60,
              outputTokens: 10,
              cacheReadTokens: 15,
              reasoningTokens: 5,
            }),
            settledAt: null,
          },
        ]),
      listWorkspacesByProject: () =>
        Effect.succeed([
          { workspaceId: rootWsId, parentWorkspaceId: null },
          { workspaceId: childWsId, parentWorkspaceId: rootWsId },
        ]),
    };

    const byWorkspace = await Effect.runPromise(
      deriveUsageRows({ projectId, groupBy: "workspace" }, deps),
    );
    const byWsMap = new Map(byWorkspace.map((row) => [row.workspaceId, row]));
    expect(byWsMap.get(rootWsId)).toEqual({
      workspaceId: rootWsId,
      tokens: 170,
      cost: { _tag: "Unknown", reason: "PricingUnavailable" },
      turns: 1,
    });
    expect(byWsMap.get(childWsId)).toEqual({
      workspaceId: childWsId,
      tokens: 90,
      cost: { _tag: "Unknown", reason: "PricingUnavailable" },
      turns: 0,
    });

    const bySubtree = await Effect.runPromise(
      deriveUsageRows({ projectId, groupBy: "subtree" }, deps),
    );
    const bySubMap = new Map(bySubtree.map((row) => [row.workspaceId, row]));
    expect(bySubMap.get(rootWsId)).toEqual({
      workspaceId: rootWsId,
      tokens: 260,
      cost: { _tag: "Unknown", reason: "PricingUnavailable" },
      turns: 1,
    });
    expect(bySubMap.get(childWsId)).toEqual({
      workspaceId: childWsId,
      tokens: 90,
      cost: { _tag: "Unknown", reason: "PricingUnavailable" },
      turns: 0,
    });

    const byProject = await Effect.runPromise(
      deriveUsageRows({ projectId, groupBy: "project" }, deps),
    );
    expect(byProject).toEqual([
      {
        workspaceId: rootWsId,
        tokens: 260,
        cost: { _tag: "Unknown", reason: "PricingUnavailable" },
        turns: 1,
      },
    ]);

    const agg = aggregateUsageByWorkspace([
      {
        workspaceId: childWsId,
        usageJson: JSON.stringify({ inputTokens: 10, reasoningTokens: 2 }),
        settledAt: null,
      },
    ]);
    expect(agg.get(childWsId)?.tokens).toBe(12);
    expect(agg.get(childWsId)?.turns).toBe(0);
  });
});

describe("M2E R7.1 — Transcript limit bounds, Tree & WorkspaceDetail query efficiency", () => {
  it("enforces bounded MAX_TRANSCRIPT_LIMIT in deriveTranscriptPage and ProjectionQueryService while preserving turns cursor", async () => {
    let listSessionsCalled = 0;
    const transcriptDeps: TranscriptDeps = {
      conversationTurns: () =>
        Effect.succeed([
          {
            kind: "HumanConversationTurn",
            messageId: "msg_1",
            body: "first",
            occurredAt: "2026-12-06T00:00:01.000Z",
          },
          {
            kind: "AssistantConversationTurn",
            executionId: "exe_1",
            body: "second",
            occurredAt: "2026-12-06T00:00:02.000Z",
          },
        ]),
      listSessionsByWorkspace: () => {
        listSessionsCalled += 1;
        return Effect.succeed([]);
      },
      listEntries: () => Effect.succeed([]),
      journalLastSequence: () => Effect.succeed(1),
    };

    const overCapDirect = await Effect.runPromise(
      Effect.flip(
        deriveTranscriptPage(
          { workspaceId: rootWsId, limit: MAX_TRANSCRIPT_LIMIT + 1 },
          transcriptDeps,
        ),
      ),
    );
    expect(overCapDirect._tag).toBe("ProjectionReadFailure");

    const floatDirect = await Effect.runPromise(
      Effect.flip(
        deriveTranscriptPage(
          { workspaceId: rootWsId, limit: 1.5 },
          transcriptDeps,
        ),
      ),
    );
    expect(floatDirect._tag).toBe("ProjectionReadFailure");

    // When conversationTurns fills the page with hasMore=true, skip redundant listSessionsByWorkspace
    const page1 = await Effect.runPromise(
      deriveTranscriptPage({ workspaceId: rootWsId, limit: 1 }, transcriptDeps),
    );
    expect(page1.entries).toHaveLength(1);
    expect(page1.nextCursor).toBeDefined();
    expect(listSessionsCalled).toBe(0);

    // Rejects malformed non-integer session cursor sequence
    const badCursor = encodeURIComponent(
      JSON.stringify({ s: sessionId, q: 1.5 }),
    );
    const badCursorErr = await Effect.runPromise(
      Effect.flip(
        deriveTranscriptPage(
          { workspaceId: rootWsId, limit: 10, cursor: badCursor },
          transcriptDeps,
        ),
      ),
    );
    expect(badCursorErr._tag).toBe("ProjectionReadFailure");

    const service = makeProjectionQueryService(
      makeQueryRuntimeDeps({ transcript: transcriptDeps }),
    );
    const overCapService = await Effect.runPromise(
      Effect.flip(
        service.query("transcript", {
          workspaceId: rootWsId,
          limit: MAX_TRANSCRIPT_LIMIT + 1,
        }),
      ),
    );
    expect(overCapService._tag).toBe("ProjectionInvalidRequest");

    const badDepth = await Effect.runPromise(
      Effect.flip(
        service.query("responsibility-tree", {
          projectId,
          depth: 0,
        }),
      ),
    );
    expect(badDepth._tag).toBe("ProjectionInvalidRequest");
  });

  it("buildTreeView reuses listWorksByWorkspace for currentWork and uses pre-indexed waits/verifications", async () => {
    const rootWs = makeWorkspace(rootWsId, null, workRootId);
    const childWs = makeWorkspace(childWsId, rootWsId, workChildId);
    const rootWork = makeWork(workRootId, rootWsId, 2);
    const childWork = makeWork(workChildId, childWsId, 3);
    let findWorkCalls = 0;

    const treeDeps: TreeViewDeps = {
      listWorkspacesByProject: () => Effect.succeed([rootWs, childWs]),
      findWork: () => {
        findWorkCalls += 1;
        return Effect.succeed(Option.none());
      },
      listWorksByWorkspace: (wsId) =>
        Effect.succeed(wsId === rootWsId ? [rootWork] : [childWork]),
      findActiveMainExecution: () => Effect.succeed(Option.none<Execution>()),
      listActiveWaits: () =>
        Effect.succeed([
          {
            workId: childWork.workId,
            waitReasons: [],
            recordedAt: "2026-12-06T00:00:00.000Z",
          } as unknown as WorkWait,
        ]),
      listOpenVerifications: () =>
        Effect.succeed([
          {
            verificationId: "ver_1",
            workId: rootWork.workId,
            targetWorkRevision: 2,
            state: { status: "Open" },
          } as unknown as Verification,
        ]),
      classify: (wsId) =>
        Effect.succeed(
          wsId === rootWsId
            ? { current: Option.some(workRootId), runnable: [] }
            : { current: Option.some(workChildId), runnable: [] },
        ),
      readAttentionRows: () => Effect.succeed([]),
      listUsageTurns: () => Effect.succeed([]),
    };

    const tree = await Effect.runPromise(
      buildTreeView({ projectId }, treeDeps),
    );
    expect(findWorkCalls).toBe(0);
    expect(tree.status).toBe("waiting-blocked");
    expect(tree.currentWork).toEqual({
      workId: workRootId,
      objective: rootWork.objective,
      status: "Open",
      revision: 2,
    });
    expect(tree.children[0]?.status).toBe("waiting-blocked");
    expect(tree.children[0]?.currentWork?.workId).toBe(workChildId);
  });

  it("deriveWorkspaceDetail avoids redundant findWork, deduplicates verificationTargets, caches missing proposal lookups, and guards non-advancing event cursors", async () => {
    const rootWs = makeWorkspace(rootWsId, null, workRootId);
    const rootWork = makeWork(workRootId, rootWsId, 1);
    const otherWork = makeWork(workChildId, rootWsId, 1);
    let findWorkCalls = 0;
    const verificationQueries: Array<WorkId> = [];
    const proposalQueries: Array<string> = [];
    let readEventsCalls = 0;

    const detailDeps: WorkspaceDetailDeps = {
      findWorkspace: () => Effect.succeed(Option.some(rootWs)),
      findWork: () => {
        findWorkCalls += 1;
        return Effect.succeed(Option.none());
      },
      listWorksByWorkspace: () => Effect.succeed([rootWork, otherWork]),
      findActiveMainExecution: () => Effect.succeed(Option.none()),
      listDependenciesByWorkspace: () => Effect.succeed([]),
      listUnconsumedInbox: () => Effect.succeed([]),
      listVerificationsByWork: (wId) => {
        verificationQueries.push(wId);
        return Effect.succeed([]);
      },
      listEvidenceByVerification: () => Effect.succeed([]),
      findAcceptanceByWorkRevision: () => Effect.succeed(Option.none()),
      journalLastSequence: () => Effect.succeed(2),
      readEventsAfter: () => {
        readEventsCalls += 1;
        return Effect.succeed([
          {
            eventId: "evt_1",
            projectId,
            sequence: 1 as never,
            eventType: "DecisionRecorded",
            eventVersion: 1,
            occurredAt: "2026-12-06T00:00:01.000Z",
            aggregateRef: "prp_missing",
            actor: "user:local",
            payload: { proposalId: "prp_missing" },
          } as never,
          {
            eventId: "evt_2",
            projectId,
            sequence: 2 as never,
            eventType: "DecisionRecorded",
            eventVersion: 1,
            occurredAt: "2026-12-06T00:00:02.000Z",
            aggregateRef: "prp_missing",
            actor: "user:local",
            payload: { proposalId: "prp_missing" },
          } as never,
        ]);
      },
      proposalOriginWorkspace: (proposalId) => {
        proposalQueries.push(proposalId);
        return Effect.succeed(Option.none());
      },
    };

    const detail = await Effect.runPromise(
      deriveWorkspaceDetail(rootWsId, detailDeps),
    );
    expect(findWorkCalls).toBe(0);
    expect(verificationQueries).toEqual([workRootId, workChildId]);
    expect(proposalQueries).toEqual(["prp_missing"]);
    expect(readEventsCalls).toBe(1);
    expect(detail.currentWork?.workId).toBe(workRootId);
  });
});

describe("M2E R7.2 — Freshness validation, post-catchUp derive, and rebuild loop bounds", () => {
  it("makeEffectiveFactsQueryFace.query re-derives EffectiveFacts AFTER catchUp catches up", async () => {
    let caughtUp = false;
    let watermark = 5;
    const staleWorkId = parse(WorkId)(
      "wrk_01950000-0000-7000-8000-000000000511",
    );
    const freshWorkId = parse(WorkId)(
      "wrk_01950000-0000-7000-8000-000000000512",
    );

    const deps = makeQueryRuntimeDeps({
      journalLastSequence: () => Effect.succeed(10),
      snapshotWatermark: () => Effect.succeed(watermark),
      catchUp: () =>
        Effect.sync(() => {
          caughtUp = true;
          watermark = 10;
          return 10;
        }),
      effectiveFacts: {
        findWorkspace: () =>
          Effect.succeed(
            Option.some(
              makeWorkspace(
                rootWsId,
                null,
                caughtUp ? freshWorkId : staleWorkId,
              ),
            ),
          ),
        findWork: (wId) =>
          Effect.succeed(Option.some(makeWork(wId, rootWsId, 1))),
        listWorksByWorkspace: () =>
          Effect.succeed([
            makeWork(caughtUp ? freshWorkId : staleWorkId, rootWsId, 1),
          ]),
        listDependenciesByWorkspace: () => Effect.succeed([]),
        listVerificationsByWorkspace: () => Effect.succeed([]),
        listUnconsumedInbox: () => Effect.succeed([]),
        journalLastSequence: () => Effect.succeed(watermark),
      },
    });

    const face = makeEffectiveFactsQueryFace(deps);
    const result = await Effect.runPromise(
      face.query(rootWsId, { minWatermark: 10 }),
    );
    expect(caughtUp).toBe(true);
    expect(result.watermark).toBe(10);
    expect(result.lag).toBe(0);
    expect(result.value.facts.currentWork?.workId).toBe(freshWorkId);
    expect(result.value.watermark).toBe(10);
  });

  it("validates finite non-negative minWatermark/maxLag and handles required > lastSequence cleanly", async () => {
    for (const badBarrier of [
      { minWatermark: -1 },
      { minWatermark: Number.NaN },
      { minWatermark: Number.POSITIVE_INFINITY },
      { maxLag: -1 },
      { maxLag: Number.NaN },
      { maxLag: Number.POSITIVE_INFINITY },
    ]) {
      const err = await Effect.runPromise(
        Effect.flip(
          enforceFreshnessBarrier({
            barrier: badBarrier,
            lastSequence: 10,
            readSnapshot: () =>
              Effect.succeed({ value: "ok", watermark: 10, lag: 0 }),
            catchUp: () => Effect.succeed(10),
          }),
        ),
      );
      expect(err._tag).toBe("ProjectionInvalidRequest");
    }

    // When watermark === lastSequence and required > lastSequence, resolveBarrier
    // returns Stale (never an inverted CatchUp range) and catchUp is not called.
    expect(resolveBarrier({ minWatermark: 15 }, 10, 10)).toEqual({
      _tag: "Stale",
      lag: 0,
    });

    let catchUpCalls = 0;
    const staleErr = await Effect.runPromise(
      Effect.flip(
        enforceFreshnessBarrier({
          barrier: { minWatermark: 99 },
          lastSequence: 10,
          readSnapshot: () =>
            Effect.succeed({ value: "ok", watermark: 5, lag: 5 }),
          catchUp: () => {
            catchUpCalls += 1;
            return Effect.succeed(10);
          },
        }),
      ),
    );
    expect(catchUpCalls).toBe(0);
    expect(staleErr._tag).toBe("ProjectionStale");

    const service = makeProjectionQueryService(makeQueryRuntimeDeps());
    const invalidFromService = await Effect.runPromise(
      Effect.flip(
        service.query(
          "usage",
          { projectId, groupBy: "project" },
          { maxLag: -5 },
        ),
      ),
    );
    expect(invalidFromService._tag).toBe("ProjectionInvalidRequest");
  });

  it("drainCatchUp aborts on stalled, regressed, or runaway catch-up iterations", async () => {
    const baseDeps = (
      catchUpView: RebuildOrchestrationDeps["catchUpView"],
    ): RebuildOrchestrationDeps => ({
      prunedFloor: () => Effect.succeed(0),
      journalLastSequence: () => Effect.succeed(100),
      readViewCheckpoint: () => Effect.succeed(0),
      catchUpView,
      forceResetView: () => Effect.succeed({ rewoundTo: 0 }),
      rebuildView: () => Effect.succeed({ replayed: 0, floor: 0 }),
      listWorkspaces: () => Effect.succeed([]),
      reconcileInbox: () =>
        Effect.succeed({
          workspaceId: rootWsId,
          status: "Clean",
          drift: [],
        } as never),
    });

    // Stalled: applied > 0 but lastSequence did not advance past watermark
    const stalled = await Effect.runPromise(
      Effect.flip(
        orchestrateRebuild(
          baseDeps(() =>
            Effect.succeed({
              fromSequence: 0,
              lastSequence: 0,
              applied: 1,
              quarantined: 0,
            }),
          ),
          { projectId, trigger: "drift-detected" },
        ),
      ),
    );
    expect(stalled._tag).toBe("ProjectionReadFailure");

    // Regressed: lastSequence < watermark
    const regressed = await Effect.runPromise(
      Effect.flip(
        orchestrateRebuild(
          baseDeps(() =>
            Effect.succeed({
              fromSequence: 5,
              lastSequence: -1,
              applied: 0,
              quarantined: 0,
            }),
          ),
          { projectId, trigger: "drift-detected" },
        ),
      ),
    );
    expect(regressed._tag).toBe("ProjectionReadFailure");

    // Runaway iterations beyond MAX_REBUILD_CATCH_UP_ITERATIONS
    let seq = 0;
    const runaway = await Effect.runPromise(
      Effect.flip(
        orchestrateRebuild(
          baseDeps(() => {
            seq += 1;
            return Effect.succeed({
              fromSequence: seq - 1,
              lastSequence: seq,
              applied: 1,
              quarantined: 0,
            });
          }),
          { projectId, trigger: "drift-detected" },
        ),
      ),
    );
    expect(runaway._tag).toBe("ProjectionReadFailure");
    expect(seq).toBe(MAX_REBUILD_CATCH_UP_ITERATIONS);
  });
});
