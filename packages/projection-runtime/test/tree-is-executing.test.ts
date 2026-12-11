import {
  type Execution,
  ExecutionId,
  MessageId,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildTreeView,
  makeProjectionQueryService,
  type TreeViewDeps,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000e001");
const rootWorkspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-00000000e002",
);
const childWorkspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-00000000e003",
);
const execId = parse(ExecutionId)("exe_01950000-0000-7000-8000-00000000e004");
const rootSessionId = parse(SessionId)(
  "ses_01950000-0000-7000-8000-00000000e005",
);
const childSessionId = parse(SessionId)(
  "ses_01950000-0000-7000-8000-00000000e006",
);

const makeWorkspace = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
  name: string,
  primarySessionId: SessionId,
): Workspace => ({
  workspaceId,
  projectId,
  parentWorkspaceId,
  name,
  responsibilityDefinition: {
    purpose: name,
    ownedResponsibilities: [],
    obligations: [],
    includes: [],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: parse(ResponsibilityRevision)(1),
  resourceBoundary: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
    addresses: [],
  },
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
  agentBinding: {
    _tag: "ResponsibilityBoundAgentBinding",
    workspaceId,
  },
  primarySessionId,
  currentWorkId: null,
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
  lifecycle: "Active",
});

describe("TreeViewNode.isExecuting projection", () => {
  it("sets isExecuting=true during ConversationResponseEpisode even when attention > 0 and currentWork is null", async () => {
    const rootWs = makeWorkspace(rootWorkspaceId, null, "root", rootSessionId);
    const childWs = makeWorkspace(
      childWorkspaceId,
      rootWorkspaceId,
      "child-api",
      childSessionId,
    );
    const activeConversationExecution: Execution = {
      executionId: execId,
      projectId,
      workspaceId: childWorkspaceId,
      sessionId: childSessionId,
      binding: {
        _tag: "WorkspaceExecution",
        workspaceId: childWorkspaceId,
        episode: {
          _tag: "ConversationResponseEpisode",
          messageId: parse(MessageId)(
            "msg_01950000-0000-7000-8000-00000000e010",
          ),
          responseJobRevision: 0,
        },
      },
      admittedAt: "2026-12-11T00:00:00.000Z",
      stopRequestedAt: null,
      state: { status: "Active", settlement: null },
    };

    const treeDeps: TreeViewDeps = {
      listWorkspacesByProject: () => Effect.succeed([rootWs, childWs]),
      findWork: () => Effect.succeed(Option.none()),
      listWorksByWorkspace: () => Effect.succeed([]),
      findActiveMainExecution: (workspaceId) =>
        Effect.succeed(
          workspaceId === childWorkspaceId
            ? Option.some(activeConversationExecution)
            : Option.none(),
        ),
      listActiveWaits: () => Effect.succeed([]),
      listOpenVerifications: () => Effect.succeed([]),
      classify: () => Effect.succeed({ current: Option.none(), runnable: [] }),
      readAttentionRows: () =>
        Effect.succeed([
          {
            source: "ConversationNeedsAttention",
            severity: "Attention",
            targetWorkspaceId: childWorkspaceId,
            dedupKey: "conv:prior",
            summary: "Prior conversation turn needed attention",
            occurredAt: "2026-12-11T00:00:00.000Z",
          },
        ]),
      listUsageTurns: () => Effect.succeed([]),
    };

    const tree = await Effect.runPromise(
      buildTreeView({ projectId }, treeDeps),
    );
    expect(tree.workspaceId).toBe(rootWorkspaceId);
    expect(tree.status).toBe("idle");
    expect(tree.isExecuting).toBe(false);
    expect(tree.currentWork).toBeNull();

    const childNode = tree.children[0];
    expect(childNode).toBeDefined();
    expect(childNode?.workspaceId).toBe(childWorkspaceId);
    expect(childNode?.status).toBe("attention-flagged");
    expect(childNode?.currentWork).toBeNull();
    expect(childNode?.isExecuting).toBe(true);
    expect(childNode?.subtreeAttention.attention).toBe(1);

    // Also verify wire flattening preserves isExecuting while omitting null currentWork
    const queryService = makeProjectionQueryService({
      journalLastSequence: () => Effect.succeed(1),
      projectIdOfWorkspace: () => Effect.succeed(projectId),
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
      queryService.query<
        { readonly projectId: ProjectId },
        {
          readonly nodes: ReadonlyArray<{
            readonly workspaceId: WorkspaceId;
            readonly status: string;
            readonly isExecuting?: boolean;
            readonly currentWork?: unknown;
          }>;
        }
      >("responsibility-tree", { projectId }),
    );
    const wireRoot = wire.value.nodes.find(
      (n) => n.workspaceId === rootWorkspaceId,
    );
    const wireChild = wire.value.nodes.find(
      (n) => n.workspaceId === childWorkspaceId,
    );
    expect(wireRoot?.isExecuting).toBe(false);
    expect(wireChild?.status).toBe("attention-flagged");
    expect(wireChild?.isExecuting).toBe(true);
    expect("currentWork" in (wireChild ?? {})).toBe(false);
  });
});
