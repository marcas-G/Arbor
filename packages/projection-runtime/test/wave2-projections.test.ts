import type {
  ExecutionId,
  ProjectId,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  Sha256,
  WorkBlocker,
  WorkId,
  WorkRevision,
  Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { makeWorkspacePolicy } from "@arbor/domain";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AttentionReadDeps,
  buildTreeView,
  deriveWorkspaceDetail,
  makeProjectionQueryService,
  type TreeViewDeps,
  type WorkspaceDetailDeps,
} from "../src/index.js";

const PROJECT_ID = "prj_01950000-0000-7000-8000-000000002001" as ProjectId;
const ROOT_WS = "ws_01950000-0000-7000-8000-000000002002" as WorkspaceId;
const CHILD_WS = "ws_01950000-0000-7000-8000-000000002003" as WorkspaceId;
const WORK_ID = "wrk_01950000-0000-7000-8000-000000002004" as WorkId;
const EXEC_ID = "exe_01950000-0000-7000-8000-000000002005" as ExecutionId;
const EXEC_ADMITTED_ONLY =
  "exe_01950000-0000-7000-8000-000000002006" as ExecutionId;
const EXEC_EVENT_FALLBACK =
  "exe_01950000-0000-7000-8000-000000002007" as ExecutionId;
const SESSION_ID = "ses_01950000-0000-7000-8000-000000002008" as SessionId;

const makeWorkspace = (overrides: Partial<Workspace> = {}): Workspace => ({
  workspaceId: ROOT_WS,
  projectId: PROJECT_ID,
  parentWorkspaceId: null,
  name: "Root",
  responsibilityDefinition: {
    purpose:
      "  Coordinate   repository architecture\nand deliver reliable backend views.  ",
    ownedResponsibilities: ["coordination"],
    obligations: [],
    includes: ["**"],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: 1 as ResponsibilityRevision,
  resourceBoundary: {
    basisResponsibilityRevision: 1 as ResponsibilityRevision,
    addresses: [{ _tag: "FileTree", path: "/srv/repo" } as never],
  },
  resourceBoundaryRevision: 1 as ResourceBoundaryRevision,
  agentBinding: { _tag: "Default", role: "Lead" } as never,
  primarySessionId: SESSION_ID,
  currentWorkId: null,
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: 0 as Revision,
  revision: 1 as Revision,
  lifecycle: "Active",
  ...overrides,
});

describe("Wave 2 projection-runtime enhancements", () => {
  it("populates concise single-line responsibilitySummary on TreeViewNode and wire output", async () => {
    const longPurpose = `${"Design scalable data pipelines. ".repeat(10)}tail`;
    const rootWs = makeWorkspace();
    const childWs = makeWorkspace({
      workspaceId: CHILD_WS,
      parentWorkspaceId: ROOT_WS,
      name: "Pipeline",
      responsibilityDefinition: {
        ...rootWs.responsibilityDefinition,
        purpose: longPurpose,
      },
    });

    const treeDeps: TreeViewDeps = {
      listWorkspacesByProject: () => Effect.succeed([rootWs, childWs]),
      findWork: () => Effect.succeed(Option.none()),
      listWorksByWorkspace: () => Effect.succeed([]),
      findActiveMainExecution: () => Effect.succeed(Option.none()),
      listActiveWaits: () => Effect.succeed([]),
      listOpenVerifications: () => Effect.succeed([]),
      classify: () => Effect.succeed({ current: Option.none(), runnable: [] }),
      readAttentionRows: () => Effect.succeed([]),
      listUsageTurns: () => Effect.succeed([]),
    };

    const tree = await Effect.runPromise(
      buildTreeView({ projectId: PROJECT_ID }, treeDeps),
    );
    expect(tree.responsibilitySummary).toBe(
      "Coordinate repository architecture and deliver reliable backend views.",
    );
    expect(tree.children[0]?.responsibilitySummary?.length).toBeLessThanOrEqual(
      200,
    );
    expect(tree.children[0]?.responsibilitySummary?.endsWith("…")).toBe(true);

    const query = makeProjectionQueryService({
      journalLastSequence: () => Effect.succeed(1),
      projectIdOfWorkspace: () => Effect.succeed(PROJECT_ID),
      tree: treeDeps,
      attention: {} as never,
      workspaceDetail: {} as never,
      workDetail: {} as never,
      currentWork: {} as never,
      verification: {} as never,
      dependency: {} as never,
      transcript: {} as never,
      usage: {} as never,
      inboxView: {} as never,
      effectiveFacts: {} as never,
      inboxReconcile: {} as never,
    });
    const wire = await Effect.runPromise(
      query.query("responsibility-tree", { projectId: PROJECT_ID }),
    );
    const nodes = (
      wire.value as {
        readonly nodes: ReadonlyArray<{
          readonly workspaceId: string;
          readonly responsibilitySummary?: string;
        }>;
      }
    ).nodes;
    expect(nodes[0]?.responsibilitySummary).toBe(
      "Coordinate repository architecture and deliver reliable backend views.",
    );
    expect(nodes[1]?.responsibilitySummary?.length).toBeLessThanOrEqual(200);
  });

  it("projects isolationRoot, responsibilityScope, permissionMode, and permissionCeiling on deriveWorkspaceDetail", async () => {
    const childWs = makeWorkspace({
      workspaceId: CHILD_WS,
      parentWorkspaceId: ROOT_WS,
      name: "Backend",
      isolationRoot: {
        _tag: "IsolatedGitWorktree",
        worktreePath: "/tmp/arbor/workspaces/ws_child/tree",
        branchName: "arbor/ws_child",
        baseCommitSha: "b".repeat(40),
      },
      responsibilityScope: {
        allowedWriteGlobs: ["packages/projection-runtime/**"],
      },
    });

    const baseDeps = (ws: Workspace): WorkspaceDetailDeps => ({
      findWorkspace: () => Effect.succeed(Option.some(ws)),
      findWork: () => Effect.succeed(Option.none()),
      listWorksByWorkspace: () => Effect.succeed([]),
      findActiveMainExecution: () => Effect.succeed(Option.none()),
      listDependenciesByWorkspace: () => Effect.succeed([]),
      listUnconsumedInbox: () => Effect.succeed([]),
      listVerificationsByWork: () => Effect.succeed([]),
      listEvidenceByVerification: () => Effect.succeed([]),
      findAcceptanceByWorkRevision: () => Effect.succeed(Option.none()),
      journalLastSequence: () => Effect.succeed(0),
      readEventsAfter: () => Effect.succeed([]),
      proposalOriginWorkspace: () => Effect.succeed(Option.none()),
      workspacePermissionModeForWorkspace: () =>
        Effect.succeed({
          permissionMode: "Ask",
          permissionCeiling: "Bypass",
        }),
    });

    const childDetail = await Effect.runPromise(
      deriveWorkspaceDetail(CHILD_WS, baseDeps(childWs)),
    );
    expect(childDetail.isolationRoot).toEqual(childWs.isolationRoot);
    expect(childDetail.responsibilityScope).toEqual({
      allowedWriteGlobs: ["packages/projection-runtime/**"],
    });
    expect(childDetail.permissionMode).toBe("Ask");
    expect(childDetail.permissionCeiling).toBe("Bypass");

    // Root workspace without explicit isolationRoot derives ProjectRootDirect from FileTree address
    const rootWs = makeWorkspace({
      isolationRoot: undefined,
      responsibilityScope: undefined,
    });
    const rootDetail = await Effect.runPromise(
      deriveWorkspaceDetail(ROOT_WS, baseDeps(rootWs)),
    );
    expect(rootDetail.isolationRoot).toEqual({
      _tag: "ProjectRootDirect",
      hostRealPath: "/srv/repo",
    });
  });

  it("enriches WorkEpisodeBlocked attention rows with real occurredAt fallback chain, safeDiagnostic, failureCode, blockerId, workId, and DismissBlocker action", async () => {
    const blockerSettled: WorkBlocker = {
      blockerId: "1".repeat(64) as Sha256,
      projectId: PROJECT_ID,
      workspaceId: ROOT_WS,
      workId: WORK_ID,
      targetWorkRevision: 2 as WorkRevision,
      failureFingerprint: "1".repeat(64) as Sha256,
      state: "Open",
      openCycleId: EXEC_ID,
      latestRequestRef:
        "Cannot write outside configured sandbox boundary; please review grants.",
      failedActionRefs: [
        {
          executionId: EXEC_ID,
          providerTurnId: "ptn_1" as never,
          logicalStepNo: 1,
          repairAttempt: 0,
          actionIndex: 0,
          logicalActionId: "act_1",
          callRef: "call_1",
          resultRef: "res_1",
          settlementRef: "set_1",
          observationSourceRef: "obs_1",
          terminalDenial: {
            _tag: "P4NoEffectDenied",
            reasonCode: "ResourceAdmissionDenied",
          },
        },
        {
          executionId: EXEC_ID,
          providerTurnId: "ptn_1" as never,
          logicalStepNo: 1,
          repairAttempt: 0,
          actionIndex: 1,
          logicalActionId: "act_2",
          callRef: "call_2",
          resultRef: "res_2",
          settlementRef: "set_2",
          observationSourceRef: "obs_2",
          terminalDenial: {
            _tag: "P4NoEffectDenied",
            reasonCode: "ApprovalExpired",
          },
        },
        {
          executionId: EXEC_ID,
          providerTurnId: "ptn_1" as never,
          logicalStepNo: 1,
          repairAttempt: 0,
          actionIndex: 2,
          logicalActionId: "act_3",
          callRef: "call_3",
          resultRef: "res_3",
          settlementRef: "set_3",
          observationSourceRef: "obs_3",
          terminalDenial: {
            _tag: "P4NoEffectDenied",
            reasonCode: "ResourceAdmissionDenied",
          },
        },
      ],
      revision: 1,
    };

    const blockerAdmittedFallback: WorkBlocker = {
      ...blockerSettled,
      blockerId: "2".repeat(64) as Sha256,
      openCycleId: EXEC_ADMITTED_ONLY,
      latestRequestRef: "Awaiting operator action.",
    };

    const blockerEventFallback: WorkBlocker = {
      ...blockerSettled,
      blockerId: "3".repeat(64) as Sha256,
      openCycleId: EXEC_EVENT_FALLBACK,
      latestRequestRef: "x".repeat(800),
    };

    const attentionDeps: AttentionReadDeps = {
      listWorkspacesByProject: () => Effect.succeed([makeWorkspace()]),
      listWorksByWorkspace: () =>
        Effect.succeed([
          {
            workId: WORK_ID,
            projectId: PROJECT_ID,
            workspaceId: ROOT_WS,
            lifecycle: "Open",
            revision: 2,
          } as never,
        ]),
      listExecutionSettlementFacts: () =>
        Effect.succeed([
          {
            executionId: EXEC_ID,
            workspaceId: ROOT_WS,
            settlement: null,
            settledAt: "2026-12-11T10:00:05.000Z",
            admittedAt: "2026-12-11T10:00:00.000Z",
          },
          {
            executionId: EXEC_ADMITTED_ONLY,
            workspaceId: ROOT_WS,
            settlement: null,
            settledAt: null,
            admittedAt: "2026-12-11T10:01:00.000Z",
          },
        ]),
      listAttentionSourceExecutionBindings: () => Effect.succeed([]),
      listOpenVerifications: () => Effect.succeed([]),
      listUnsatisfiedDependencies: () => Effect.succeed([]),
      findDependency: () => Effect.succeed(Option.none()),
      readEvents: () =>
        Effect.succeed([
          {
            eventId: "evt_1" as never,
            projectId: PROJECT_ID,
            sequence: 1 as never,
            eventType: "ExecutionSettled" as never,
            eventVersion: 1,
            occurredAt: "2026-12-11T10:02:30.000Z",
            aggregateRef: EXEC_EVENT_FALLBACK,
            actor: "system" as never,
            payload: { executionId: EXEC_EVENT_FALLBACK, workId: WORK_ID },
          },
        ]),
      listWorkBlockersByWorkRevision: () =>
        Effect.succeed([
          blockerSettled,
          blockerAdmittedFallback,
          blockerEventFallback,
        ]),
    };

    const query = makeProjectionQueryService({
      journalLastSequence: () => Effect.succeed(1),
      projectIdOfWorkspace: () => Effect.succeed(PROJECT_ID),
      tree: {} as never,
      attention: attentionDeps,
      workspaceDetail: {} as never,
      workDetail: {} as never,
      currentWork: {} as never,
      verification: {} as never,
      dependency: {} as never,
      transcript: {} as never,
      usage: {} as never,
      inboxView: {} as never,
      effectiveFacts: {} as never,
      inboxReconcile: {} as never,
    });

    const res = await Effect.runPromise(
      query.query("attention", { projectId: PROJECT_ID }),
    );
    const rows = (
      res.value as {
        readonly rows: ReadonlyArray<{
          readonly source: string;
          readonly occurredAt: string;
          readonly safeDiagnostic?: string;
          readonly failureCode?: string;
          readonly workId?: string;
          readonly blockerId?: string;
          readonly availableActions?: ReadonlyArray<string>;
        }>;
      }
    ).rows;

    expect(rows).toHaveLength(3);
    const byBlocker = new Map(rows.map((r) => [r.blockerId, r]));

    const first = byBlocker.get("1".repeat(64));
    expect(first?.source).toBe("WorkEpisodeBlocked");
    expect(first?.occurredAt).toBe("2026-12-11T10:00:05.000Z");
    expect(first?.failureCode).toBe("ResourceAdmissionDenied");
    expect(first?.safeDiagnostic).toBe(
      "Cannot write outside configured sandbox boundary; please review grants. [ResourceAdmissionDenied, ApprovalExpired]",
    );
    expect(first?.workId).toBe(WORK_ID);
    expect(first?.blockerId).toBe("1".repeat(64));
    expect(first?.availableActions).toEqual(["DismissBlocker"]);

    const second = byBlocker.get("2".repeat(64));
    expect(second?.occurredAt).toBe("2026-12-11T10:01:00.000Z");

    const third = byBlocker.get("3".repeat(64));
    expect(third?.occurredAt).toBe("2026-12-11T10:02:30.000Z");
    expect((third?.safeDiagnostic ?? "").length).toBeLessThanOrEqual(600);
    expect(third?.safeDiagnostic).toContain("ResourceAdmissionDenied");
  });
});
