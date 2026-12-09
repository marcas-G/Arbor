import {
  type AgentAction,
  ControlActionAuthorizer,
} from "@arbor/agent-runtime";
import { CommandHandlerRegistry } from "@arbor/application";
import {
  EvidenceId,
  type Execution,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  ToolInvocationId,
  VerificationId,
  WorkId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
  type WorkspacePermissionRule,
} from "@arbor/domain";
import {
  Clock,
  CommandStore,
  ControlApprovalStore,
  InboxProjectionStore,
  PermissionGrantRepository,
  TransactionPort,
  TransactionScope,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { deriveVerificationView } from "@arbor/projection-runtime";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { ControlActionAuthorizerLive } from "../src/runtime/control-action-authorizer.js";
import { buildVerificationEvidenceLoaders } from "../src/runtime/projection-query/verification-evidence-details.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789b1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789b1",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789b1");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789b1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789b1");
const principal = parse(Principal)("user:wave6b");

const workspaceFixture: Workspace = {
  workspaceId,
  projectId,
  parentWorkspaceId: null,
  name: "root",
  lifecycle: "Active",
  currentWorkId: null,
  responsibilityRevision: 0 as never,
  responsibilityDefinition: {
    purpose: "root",
    ownedResponsibilities: [],
    obligations: [],
    includes: [],
    excludes: [],
    interfaces: [],
  },
  resourceBoundaryRevision: 0 as never,
  resourceBoundary: {
    basisResponsibilityRevision: 0 as never,
    addresses: [],
  },
  workspacePolicyRevision: 0 as never,
  workspacePolicy: {},
} as unknown as Workspace;

const conversationExecution: Execution = {
  executionId,
  projectId,
  workspaceId,
  sessionId,
  admittedAt: "2026-12-09T00:00:00.000Z",
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
  binding: {
    _tag: "WorkspaceExecution",
    workspaceId,
    episode: {
      _tag: "ConversationResponseEpisode",
      messageId: "msg_wave6b" as never,
      responseJobRevision: 0,
    },
  },
};

const tx = {
  transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
    Effect.provideService(body, TransactionScope, {
      session: { id: "tx-wave6b-single" },
    }),
};

describe("Wave 6B low-friction assign_work governance & verification evidence details projection", () => {
  it("auto-approves current-Workspace assign_work when an active remembered rule exists under Ask mode", async () => {
    const decidedPayloads: Array<{ decidedBy: string; reason: string }> = [];
    const rule: WorkspacePermissionRule = {
      ruleId: "wpr_assign_work_1",
      workspaceId,
      projectId,
      toolName: "core.control.assign-work",
      commandPattern: workspaceId,
      createdAt: "2026-12-09T00:00:00.000Z",
      createdBy: principal,
      revokedAt: null,
      revokedBy: null,
    };
    const pendingStore = new Map<string, Record<string, unknown>>();

    const authorizerLayer = Layer.provide(
      ControlActionAuthorizerLive,
      Layer.mergeAll(
        Layer.succeed(CommandHandlerRegistry, {
          lookup: () => Option.none(),
        } as never),
        Layer.succeed(Clock, {
          now: () => Effect.succeed("2026-12-09T00:00:00.000Z"),
        } as never),
        Layer.succeed(TransactionPort, tx as never),
        Layer.succeed(WorkspaceRepository, {
          findById: () => Effect.succeed(Option.some(workspaceFixture)),
        } as never),
        Layer.succeed(PermissionGrantRepository, {
          activeGrants: () => Effect.succeed([]),
        } as never),
        Layer.succeed(ControlApprovalStore, {
          findById: (id: string) =>
            Effect.succeed(Option.fromNullishOr(pendingStore.get(id) as never)),
          putPending: (rec: Record<string, unknown>) => {
            pendingStore.set(String(rec.approvalId), rec);
            return Effect.void;
          },
          decide: (input: {
            approvalId: string;
            decidedBy: string;
            reason: string;
          }) => {
            decidedPayloads.push({
              decidedBy: input.decidedBy,
              reason: input.reason,
            });
            const existing = pendingStore.get(input.approvalId) ?? {};
            const updated = {
              ...existing,
              state: "Approved",
              bindingProven: true,
              revision: 1,
              decidedAt: "2026-12-09T00:00:00.000Z",
              decidedBy: input.decidedBy,
              decisionReason: input.reason,
            };
            pendingStore.set(input.approvalId, updated);
            return Effect.succeed(Option.some(updated as never));
          },
        } as never),
        Layer.succeed(CommandStore, {
          findResolution: () => Effect.succeed(Option.none()),
        } as never),
        Layer.succeed(InboxProjectionStore, {
          admitUpsert: () => Effect.void,
        } as never),
        Layer.succeed(WorkspacePermissionStore, {
          getMode: () =>
            Effect.succeed(
              Option.some({
                workspaceId,
                projectId,
                mode: "Ask",
                humanLocked: false,
                revision: 1,
                updatedAt: "2026-12-09T00:00:00.000Z",
                updatedBy: principal,
                reason: null,
              }),
            ),
          listModesByProject: () =>
            Effect.succeed([
              {
                workspaceId,
                projectId,
                mode: "Ask",
                humanLocked: false,
                revision: 1,
                updatedAt: "2026-12-09T00:00:00.000Z",
                updatedBy: principal,
                reason: null,
              },
            ]),
          setMode: () => Effect.succeed(Option.none()),
          listRules: () => Effect.succeed([rule]),
          findRuleById: () => Effect.succeed(Option.none()),
          putRule: (r) => Effect.succeed(r),
          revokeRule: () => Effect.succeed(Option.none()),
        }),
      ),
    );

    const action: AgentAction = {
      _tag: "AssignWork",
      objective: "Implement Wave 6B",
      why: "Deliver user request",
      constraints: [],
      completionExpectation: "All tests pass",
      verificationMission: {
        goal: "Verify Wave 6B",
        criteria: [],
        riskRequirements: [],
      },
      reason: "user request",
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const auth = yield* ControlActionAuthorizer;
        return yield* auth.authorize({
          action,
          invocation: {
            callRef: "call_aw_1",
            toolName: "assign_work",
            argumentsJson: "{}",
            providerTurnId: "pt_1" as never,
            outputPosition: 0,
          },
          execution: conversationExecution,
          controlBasis: {
            turn: 0,
            repairAttempt: 0,
            sessionId,
            contextEpoch: 0 as never,
            bindingFingerprint: "fp",
          } as never,
          context: {
            _tag: "ExecutionOrigin",
            principal: "worker:root" as never,
            executionId,
            fencingGeneration: 0,
          } as never,
        });
      }).pipe(Effect.provide(authorizerLayer)),
    );

    expect(result._tag).toBe("Authorized");
    expect(decidedPayloads).toHaveLength(1);
    expect(decidedPayloads[0]?.decidedBy).toBe(
      "workspace-permission-rule:wpr_assign_work_1",
    );
  });

  it("enriches deriveVerificationView with summary and bounded tool_invocations observation excerpts", async () => {
    const verificationId = parse(VerificationId)(
      "ver_018f2b3c-4d5e-7abc-8def-0123456789b2",
    );
    const evidenceId = parse(EvidenceId)(
      "evd_018f2b3c-4d5e-7abc-8def-0123456789b2",
    );
    const invocationId = parse(ToolInvocationId)(
      "tin_018f2b3c-4d5e-7abc-8def-0123456789b2",
    );
    const mockSql = {
      unsafe: () =>
        Effect.succeed([
          {
            invocation_id: invocationId,
            tool_name: "shell",
            arguments_json: JSON.stringify({ command: "pnpm test" }),
            settlement_kind: "Failed",
            result_ref: null,
            observation_json: JSON.stringify({
              _tag: "Failed",
              observation: {
                text: "FAIL src/foo.test.ts\nAssertionError: expected 1 to be 2",
                truncated: false,
              },
            }),
          },
        ]),
    } as never;

    const loaders = buildVerificationEvidenceLoaders({
      sql: mockSql,
      inTx: (eff) => tx.transact(eff) as never,
      blobs: Option.some({
        get: () =>
          Effect.succeed(
            new TextEncoder().encode(
              "Verification failed: 1 test assertion failed.",
            ),
          ),
        put: () => Effect.die("unused"),
      } as never),
    });

    const view = await Effect.runPromise(
      deriveVerificationView(workId, {
        findWork: () =>
          Effect.succeed(
            Option.some({
              workId,
              projectId,
              workspaceId,
              revision: parse(WorkRevision)(0),
              lifecycle: "Open",
            } as never),
          ),
        listVerificationsByWork: () =>
          Effect.succeed([
            {
              verificationId,
              workId,
              targetWorkRevision: parse(WorkRevision)(0),
              missionSnapshot: {
                goal: "Verify",
                criteria: [
                  {
                    criterionId: "tests",
                    requirement: "pnpm test passes",
                    required: true,
                  },
                ],
                riskRequirements: [],
              },
              criteriaResults: [
                {
                  criterionId: "tests",
                  requirement: "pnpm test passes",
                  required: true,
                  verdict: "Fail",
                  evidenceRefs: [evidenceId],
                },
              ],
              snapshotStatus: "Available",
              targetDeliverables: [],
              targetArtifactVersions: [],
              targetEnvironmentRevision: null,
              environmentSnapshotRef: null,
              evidenceRefs: [evidenceId],
              verificationExecutionIds: [executionId],
              summaryRef: "blob:ver-summary",
              state: {
                status: "Concluded",
                verdict: "Fail",
                conclusionReason: undefined,
              },
            } as never,
          ]),
        listEvidenceByVerification: () =>
          Effect.succeed([
            {
              evidenceId,
              verificationId,
              criterionId: "tests",
              kind: "ToolObservation",
              artifactRef: null,
              observedEnvironmentRevision: null,
              recordedByExecutionId: executionId,
              recordedAt: "2026-12-09T01:00:00.000Z",
              toolInvocationId: invocationId,
              observationRef: "observation_1",
              callRef: "call_1",
            },
          ]),
        findAcceptanceByWorkRevision: () => Effect.succeed(Option.none()),
        ...loaders,
      }),
    );

    expect(view.summary).toBe("Verification failed: 1 test assertion failed.");
    expect(view.evidenceDetails).toEqual([
      {
        evidenceId,
        criterionId: "tests",
        kind: "ToolObservation",
        recordedAt: "2026-12-09T01:00:00.000Z",
        toolName: "shell",
        status: "Failed",
        commandPreview: "pnpm test",
        excerpt: "FAIL src/foo.test.ts\nAssertionError: expected 1 to be 2",
        truncated: false,
      },
    ]);
  });
});
