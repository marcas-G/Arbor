import { ControlActionAuthorizer } from "@arbor/agent-runtime";
import { CommandHandlerRegistry } from "@arbor/application";
import {
  Actor,
  ExecutionId,
  type FormationProposalRecord,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  ProviderTurnId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  type Workspace,
  WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import {
  Clock,
  CommandStore,
  type ControlApprovalRecord,
  ControlApprovalStore,
  InboxProjectionStore,
  PermissionGrantRepository,
  TransactionPort,
  TransactionScope,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { ControlActionAuthorizerLive } from "../src/runtime/control-action-authorizer.js";
import { proposeChildWorkspaceHandler } from "../src/runtime/control-actions/workspace.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000c301");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000c302");
const CHILD_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000c303");
const EXEC_ID = parse(ExecutionId)("exe_01950000-0000-7000-8000-00000000c304");
const TURN_ID = parse(ProviderTurnId)(
  "ptn_01950000-0000-7000-8000-00000000c305",
);
const PRINCIPAL = parse(Principal)("user:local");
const ACTOR = parse(Actor)("user:local");

const makeWorkspace = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
): Workspace => ({
  workspaceId,
  projectId: PROJECT_ID,
  parentWorkspaceId,
  name: parentWorkspaceId === null ? "root" : "child",
  responsibilityDefinition: {
    purpose: "governance test",
    ownedResponsibilities: [],
    obligations: [],
    includes: ["**"],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: parse(ResponsibilityRevision)(0),
  resourceBoundary: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
    addresses: [{ _tag: "FileTree", path: "/tmp/arbor-stage3-gov" }],
  },
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
  agentBinding: responsibilityBound(workspaceId),
  primarySessionId: parse(SessionId)(
    "ses_01950000-0000-7000-8000-00000000c306",
  ),
  currentWorkId: null,
  lifecycle: "Active",
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
});

describe("Arbor v3.1 Stage 3A — Governance & Autonomy Boundaries (V3.1-D4)", () => {
  it("auto-authorizes intra-tree assign_work to an approved direct child in Ask mode while still gating self-target assign_work", async () => {
    const rootWs = makeWorkspace(ROOT_WS, null);
    const childWs = makeWorkspace(CHILD_WS, ROOT_WS);

    const runAuthorize = async (
      mode: WorkspacePermissionMode,
      targetWorkspaceRef: string | undefined,
      rootPolicyOverride?: Readonly<Record<string, unknown>>,
    ) => {
      const effectiveRootWs =
        rootPolicyOverride === undefined
          ? rootWs
          : {
              ...rootWs,
              workspacePolicy: makeWorkspacePolicy(rootPolicyOverride),
            };
      const approvals = new Map<string, ControlApprovalRecord>();
      const deps = Layer.mergeAll(
        Layer.succeed(TransactionPort, {
          transact: <A, E, R>(eff: Effect.Effect<A, E, R | TransactionScope>) =>
            Effect.provideService(eff, TransactionScope, {
              session: { id: "tx" },
            }),
        }),
        Layer.succeed(WorkspaceRepository, {
          findById: (id: WorkspaceId) =>
            Effect.succeed(
              id === ROOT_WS
                ? Option.some(effectiveRootWs)
                : id === CHILD_WS
                  ? Option.some(childWs)
                  : Option.none(),
            ),
        } as never),
        Layer.succeed(PermissionGrantRepository, {
          activeGrants: () => Effect.succeed([]),
        } as never),
        Layer.succeed(CommandHandlerRegistry, {
          get: () => Option.none(),
        } as never),
        Layer.succeed(CommandStore, {
          findResolution: () => Effect.succeed(Option.none()),
        } as never),
        Layer.succeed(InboxProjectionStore, {
          admitUpsert: () => Effect.void,
          markConsumed: () => Effect.void,
        } as never),
        Layer.succeed(ControlApprovalStore, {
          findById: (id: string) =>
            Effect.succeed(
              approvals.has(id)
                ? Option.some(approvals.get(id) as ControlApprovalRecord)
                : Option.none(),
            ),
          putPending: (record: ControlApprovalRecord) => {
            approvals.set(record.approvalId, record);
            return Effect.succeed(record);
          },
          decide: (input: {
            readonly approvalId: string;
            readonly expectedRevision: number;
            readonly decision: "Approve" | "Reject";
            readonly decidedAt: string;
            readonly decidedBy: string;
            readonly reason?: string;
          }) => {
            const existing = approvals.get(input.approvalId);
            if (
              existing === undefined ||
              existing.revision !== input.expectedRevision
            ) {
              return Effect.succeed(Option.none());
            }
            const next: ControlApprovalRecord = {
              ...existing,
              state: input.decision === "Approve" ? "Approved" : "Rejected",
              revision: existing.revision + 1,
              decidedAt: input.decidedAt,
              decidedBy: input.decidedBy,
              decisionReason: input.reason ?? null,
              bindingProven: true,
            };
            approvals.set(input.approvalId, next);
            return Effect.succeed(Option.some(next));
          },
        } as never),
        Layer.succeed(WorkspacePermissionStore, {
          getMode: () =>
            Effect.succeed(
              Option.some({
                projectId: PROJECT_ID,
                workspaceId: ROOT_WS,
                mode,
                humanLocked: false,
                revision: 1,
                updatedAt: "2026-12-17T00:00:00.000Z",
                updatedBy: PRINCIPAL,
                reason: null,
              }),
            ),
          listModesByProject: () =>
            Effect.succeed([
              {
                projectId: PROJECT_ID,
                workspaceId: ROOT_WS,
                mode,
                humanLocked: false,
                revision: 1,
                updatedAt: "2026-12-17T00:00:00.000Z",
                updatedBy: PRINCIPAL,
                reason: null,
              },
            ]),
          setMode: () => Effect.succeed(Option.none()),
          listRules: () => Effect.succeed([]),
          findRuleById: () => Effect.succeed(Option.none()),
          putRule: (r) => Effect.succeed(r),
          revokeRule: () => Effect.succeed(Option.none()),
        }),
        Layer.succeed(Clock, {
          now: () => Effect.succeed("2026-12-17T00:00:00.000Z"),
        }),
      );

      const layer = ControlActionAuthorizerLive.pipe(Layer.provide(deps));
      const outcome = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const authorizer = yield* ControlActionAuthorizer;
            return yield* authorizer.authorize({
              execution: {
                executionId: EXEC_ID,
                projectId: PROJECT_ID,
                workspaceId: ROOT_WS,
                binding: {
                  _tag: "WorkspaceExecution",
                  workspaceId: ROOT_WS,
                },
                episode: {
                  _tag: "ConversationResponseEpisode",
                  messageId: "msg_01950000-0000-7000-8000-00000000c399",
                  responseJobRevision: 1,
                },
              } as never,
              context: {
                _tag: "ExecutionOrigin",
                principal: PRINCIPAL,
                actor: ACTOR,
                causationRef: "caus:stage3a",
              } as never,
              invocation: {
                providerTurnId: TURN_ID,
                outputPosition: 0,
                callRef: "call-aw-1",
                toolName: "assign_work",
                argumentsJson: "{}",
              },
              logicalActionId: "act-aw-1",
              action: {
                _tag: "AssignWork",
                ...(targetWorkspaceRef === undefined
                  ? {}
                  : { targetWorkspaceRef }),
                objective: "Implement widget parser",
                why: "Delegated to approved child",
                constraints: ["Keep tests green"],
                completionExpectation: "Tests pass",
                reason: "Child owns parser module",
                verificationMission: {
                  goal: "Verify parser",
                  criteria: [
                    {
                      criterionId: "c1",
                      requirement: "Unit tests pass",
                      required: true,
                    },
                  ],
                  riskRequirements: [],
                },
              },
              controlBasis: {
                responsibilityRevision: 0,
                resourceBoundaryRevision: 0,
                workRevision: null,
                controlBasisDigest: "digest-stage3a",
              } as never,
            });
          }),
          layer,
        ),
      );
      return { outcome, approvals };
    };

    // Direct child assign_work auto-approves in Ask mode with durable ActionApproval evidence!
    const childAsk = await runAuthorize("Ask", "wref_child_1");
    expect(childAsk.outcome._tag).toBe("Authorized");
    expect(childAsk.approvals.size).toBe(1);
    const [approval] = [...childAsk.approvals.values()];
    expect(approval?.state).toBe("Approved");
    expect(approval?.decidedBy).toBe("workspace-intra-tree:direct-child");

    // Self-target assign_work on Root STILL pauses for approval in Ask mode!
    const selfAsk = await runAuthorize("Ask", undefined);
    expect(selfAsk.outcome._tag).toBe("ApprovalRequired");

    // Plan mode still denies assign_work even for direct children!
    const childPlan = await runAuthorize("Plan", "wref_child_1");
    expect(childPlan.outcome._tag).toBe("Denied");

    // Explicit controlApprovalPolicy override ("Ask") must still gate direct-child assign_work!
    const childExplicitAsk = await runAuthorize("Ask", "wref_child_1", {
      controlApprovalPolicy: { "core.control.assign-work": "Ask" },
    });
    expect(childExplicitAsk.outcome._tag).toBe("ApprovalRequired");
  });

  it("enforces strict Human gate on L0 -> L1 propose_workspace even when L0 is in Bypass mode", async () => {
    const rootWs = makeWorkspace(ROOT_WS, null);
    const insertedProposals: FormationProposalRecord[] = [];
    let gatewayExecuteCalls = 0;

    const handler = proposeChildWorkspaceHandler({
      tx: {
        transact: <A, E, R>(eff: Effect.Effect<A, E, R | TransactionScope>) =>
          Effect.provideService(eff, TransactionScope, {
            session: { id: "tx" },
          }),
      },
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(id === ROOT_WS ? Option.some(rootWs) : Option.none()),
        countActiveChildren: () => Effect.succeed(0),
      } as never,
      proposals: {
        insert: (record: FormationProposalRecord) => {
          insertedProposals.push(record);
          return Effect.void;
        },
        listPendingByParent: () => Effect.succeed([]),
      } as never,
      inbox: {
        admitUpsert: () => Effect.void,
        markConsumed: () => Effect.void,
      } as never,
      gateway: {
        execute: () => {
          gatewayExecuteCalls += 1;
          return Effect.die("L0 must NEVER auto-execute CreateChildWorkspace");
        },
      } as never,
      clock: {
        now: () => Effect.succeed("2026-12-17T00:00:00.000Z"),
      },
    });

    const input: Parameters<typeof handler.handle>[0] = {
      execution: {
        executionId: EXEC_ID,
        projectId: PROJECT_ID,
        workspaceId: ROOT_WS,
        binding: { _tag: "WorkspaceExecution", workspaceId: ROOT_WS },
      } as never,
      context: {
        _tag: "ExecutionOrigin",
        principal: PRINCIPAL,
        actor: ACTOR,
        causationRef: "caus:bypass-l0-formation",
      } as never,
      effectivePermissionMode: "Bypass",
      action: {
        _tag: "ProposeChildWorkspace",
        proposal: {
          name: "auth-domain",
          rationale: "Own authentication subsystem",
          responsibilityDraft: {
            purpose: "Authentication and session boundary",
            ownedResponsibilities: ["auth"],
            obligations: [],
            includes: ["src/auth/**"],
            excludes: [],
            interfaces: [],
          },
          resourceBoundaryDraft: {
            addresses: [{ _tag: "FileTree", path: "/tmp/arbor-stage3-gov" }],
          },
          initialPrompt: "Audit src/auth and add tests",
          requireVerification: false,
        },
      },
      invocation: {
        providerTurnId: TURN_ID,
        outputPosition: 0,
        callRef: "call-prop-1",
        toolName: "propose_workspace",
        argumentsJson: "{}",
      },
    } as never;

    const outcome = await Effect.runPromise(handler.handle(input));
    expect(outcome._tag).toBe("Observation");
    expect(insertedProposals).toHaveLength(1);
    expect(insertedProposals[0]?.state).toBe("Pending");
    expect(insertedProposals[0]?.proposal.name).toBe("auth-domain");
    expect(gatewayExecuteCalls).toBe(0);
  });
});
