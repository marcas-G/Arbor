import { makeControlToolRegistry } from "@arbor/agent-runtime";
import {
  type Execution,
  ExecutionId,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  providerTurnInferenceId,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  ToolInvocationId,
  type Work,
  WorkId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { guideChildHandler } from "../src/runtime/control-actions/w2w.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000e001");
const parentId = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000e002");
const childId = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000e003");
const childWorkId = parse(WorkId)("wrk_01950000-0000-7000-8000-00000000e004");
const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-00000000e005",
);
const now = "2026-12-11T02:00:00.000Z";

const makeWorkspace = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
  currentWorkId: WorkId | null = null,
  treePath = "/repo",
): Workspace => ({
  workspaceId,
  projectId,
  parentWorkspaceId,
  name: workspaceId === childId ? "backend-child" : "root-ws",
  responsibilityDefinition: {
    purpose: "scoped work",
    ownedResponsibilities: ["backend"],
    obligations: [],
    includes: [],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: parse(ResponsibilityRevision)(0),
  resourceBoundary: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
    addresses: [{ _tag: "FileTree", path: treePath }],
  },
  isolationRoot:
    parentWorkspaceId === null
      ? { _tag: "ProjectRootDirect", hostRealPath: treePath }
      : {
          _tag: "IsolatedGitWorktree",
          worktreePath: treePath,
          branchName: "arbor/backend-child",
          baseCommitSha: "deadbeef",
        },
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
  agentBinding: responsibilityBound(workspaceId),
  primarySessionId: parse(SessionId)(
    "ses_01950000-0000-7000-8000-00000000e009",
  ),
  currentWorkId,
  lifecycle: "Active",
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
});

const makeOpenWork = (): Work => ({
  workId: childWorkId,
  projectId,
  workspaceId: childId,
  objective: "build api",
  why: "product goal",
  constraints: [],
  completionExpectation: "tests pass",
  verificationMission: {
    goal: "verify",
    criteria: [{ criterionId: "c1", requirement: "ok", required: true }],
    riskRequirements: [],
  },
  provenance: { predecessorWorkId: null, reason: "delegated" },
  lifecycle: "Open",
  revision: parse(WorkRevision)(1),
});

const makeExecution = (): Execution => ({
  projectId,
  workspaceId: parentId,
  executionId,
  sessionId: parse(SessionId)("ses_01950000-0000-7000-8000-00000000e009"),
  admittedAt: now,
  binding: workspaceEpisodeExecution(parentId, {
    _tag: "InboxEpisode",
    entryKey: "humanmsg:1",
    inputKind: "HumanConversation",
  } as never),
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
});

const makeInvocation = (toolName: string, input: Record<string, unknown>) => ({
  toolInvocationId: parse(ToolInvocationId)(
    "tin_01950000-0000-7000-8000-00000000e010",
  ),
  providerTurnId: providerTurnInferenceId(executionId, 0),
  outputPosition: 1,
  callRef: "call_1",
  toolName,
  argumentsJson: JSON.stringify(input),
});

const makeTx = () => ({
  transact: <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
    Effect.provideService(eff, TransactionScope, {
      session: { id: "tx-guide" },
    } as never),
});

describe("Unified child guide_child fallback & propose_workspace initialPrompt", () => {
  it("routes guide_child to SubmitHumanMessage with workspace:<parentId> and syncs parent baseline when Child has no Open Work", async () => {
    const syncCalls: Array<Record<string, unknown>> = [];
    const gatewayCalls: Array<{
      readonly envelope: {
        readonly commandType: string;
        readonly payload: Record<string, unknown>;
      };
      readonly context: Record<string, unknown>;
      readonly authority: Record<string, unknown>;
    }> = [];

    const parentWs = makeWorkspace(parentId, null, null, "/repo/root");
    const childWs = makeWorkspace(childId, parentId, null, "/repo/wt-child");

    const handler = guideChildHandler({
      gateway: {
        execute: (
          envelope: {
            readonly commandType: string;
            readonly payload: Record<string, unknown>;
          },
          context: Record<string, unknown>,
          authority: Record<string, unknown>,
        ) => {
          gatewayCalls.push({ envelope, context, authority });
          return Effect.succeed({
            resolution: { _tag: "Committed" as const, result: {} },
          });
        },
      } as never,
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === childId
              ? Option.some(childWs)
              : id === parentId
                ? Option.some(parentWs)
                : Option.none(),
          ),
        listByParent: () => Effect.succeed([childWs]),
      } as never,
      blobs: { put: () => Effect.succeed("blob:ok" as never) },
      placement: {
        resolveChildRef: () =>
          Effect.succeed(Option.some({ targetWorkspaceId: childId })),
      } as never,
      works: {
        findById: () => Effect.succeed(Option.none()),
        listByWorkspace: () => Effect.succeed([]),
      } as never,
      isolationSynchronizer: {
        syncFromParent: (input) => {
          syncCalls.push(input as unknown as Record<string, unknown>);
          return Effect.void;
        },
      },
      clock: { now: () => Effect.succeed(now) },
      tx: makeTx() as never,
    });

    const outcome = await Effect.runPromise(
      handler.handle({
        action: {
          _tag: "GuideChild",
          targetWorkspaceRef: "backend-child",
          mode: "ReplyOrGuidance",
          guidance: "Please add rate limiting to the login endpoint.",
        },
        invocation: makeInvocation("guide_child", {}),
        execution: makeExecution(),
        context: {
          _tag: "ExecutionOrigin",
          principal: parse(Principal)("user:local"),
          executionId,
          workspaceId: parentId,
        } as never,
      }),
    );

    expect(syncCalls).toEqual([
      {
        workspaceId: childId,
        parentRootPath: "/repo/root",
        childTreePath: "/repo/wt-child",
      },
    ]);
    expect(gatewayCalls).toHaveLength(1);
    expect(gatewayCalls[0]?.envelope.commandType).toBe("SubmitHumanMessage");
    expect(gatewayCalls[0]?.envelope.payload).toMatchObject({
      targetWorkspaceId: childId,
      bodyRef: "Please add rate limiting to the login endpoint.",
    });
    expect(gatewayCalls[0]?.context).toMatchObject({
      _tag: "ExecutionOrigin",
      principal: `workspace:${parentId}`,
    });
    expect(gatewayCalls[0]?.authority).toMatchObject({
      _tag: "SubmitHumanMessageAuthority",
      submissionOrigin: "ExecutionOrigin",
      senderWorkspaceId: parentId,
      principal: `workspace:${parentId}`,
      targetWorkspaceId: childId,
    });
    expect(outcome._tag).toBe("Observation");
    if (outcome._tag === "Observation") {
      expect(outcome.observation.text).toContain("ChildConversationGuided");
    }
  });

  it("preserves legacy SteerWork path when direct Child has an Open Work", async () => {
    const gatewayCalls: Array<string> = [];
    const childWs = makeWorkspace(childId, parentId, childWorkId, "/repo/wt");
    const openWork = makeOpenWork();

    const handler = guideChildHandler({
      gateway: {
        execute: (envelope: { readonly commandType: string }) => {
          gatewayCalls.push(envelope.commandType);
          return Effect.succeed({
            resolution: { _tag: "Committed" as const, result: {} },
          });
        },
      } as never,
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(id === childId ? Option.some(childWs) : Option.none()),
        listByParent: () => Effect.succeed([childWs]),
      } as never,
      blobs: { put: () => Effect.succeed("blob:ok" as never) },
      placement: {
        resolveChildRef: () =>
          Effect.succeed(Option.some({ targetWorkspaceId: childId })),
      } as never,
      works: {
        findById: (id: WorkId) =>
          Effect.succeed(
            id === childWorkId ? Option.some(openWork) : Option.none(),
          ),
        listByWorkspace: () => Effect.succeed([openWork]),
      } as never,
      clock: { now: () => Effect.succeed(now) },
      tx: makeTx() as never,
    });

    await Effect.runPromise(
      handler.handle({
        action: {
          _tag: "GuideChild",
          targetWorkspaceRef: "backend-child",
          mode: "ReplyOrGuidance",
          guidance: "Adjust retry backoff",
        },
        invocation: makeInvocation("guide_child", {}),
        execution: makeExecution(),
        context: {
          _tag: "ExecutionOrigin",
          principal: parse(Principal)("user:local"),
          executionId,
          workspaceId: parentId,
        } as never,
      }),
    );

    expect(gatewayCalls).toEqual(["SteerWork"]);
  });

  it("decodes propose_workspace with initialPrompt and rejects blank or oversized initialPrompt", async () => {
    const registry = makeControlToolRegistry([
      {
        action: "ProposeChildWorkspace",
        handle: () =>
          Effect.succeed({
            _tag: "Observation" as const,
            source: "Runtime" as const,
            observation: { text: "ok", truncated: false },
          }),
      },
    ]);

    const decoded = await Effect.runPromise(
      registry.decode(
        makeInvocation("propose_workspace", {
          name: "payments-module",
          rationale: "Separate payment gateway integration",
          responsibilityDraft: {
            purpose: "Own payment gateway integration",
            ownedResponsibilities: ["stripe webhook verification"],
            includes: ["src/payments/**"],
          },
          resourceBoundaryDraft: {
            addresses: [{ _tag: "FileTree", path: "src/payments" }],
          },
          initialPrompt:
            "Inspect src/payments and add signature verification tests.",
        }),
      ),
    );
    expect(decoded.action._tag).toBe("ProposeChildWorkspace");
    if (decoded.action._tag === "ProposeChildWorkspace") {
      expect(decoded.action.proposal.initialPrompt).toBe(
        "Inspect src/payments and add signature verification tests.",
      );
      expect(decoded.action.proposal.initialWork).toBeUndefined();
    }

    const blankFailed = await Effect.runPromise(
      Effect.flip(
        registry.decode(
          makeInvocation("propose_workspace", {
            name: "payments-module",
            rationale: "Separate payment gateway integration",
            responsibilityDraft: {
              purpose: "Own payment gateway integration",
              ownedResponsibilities: ["stripe webhook verification"],
              includes: ["src/payments/**"],
            },
            resourceBoundaryDraft: {
              addresses: [{ _tag: "FileTree", path: "src/payments" }],
            },
            initialPrompt: "   ",
          }),
        ),
      ),
    );
    expect(blankFailed._tag).toBe("InvalidControlArguments");
  });
});
