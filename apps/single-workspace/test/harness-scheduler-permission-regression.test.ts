import { ControlActionAuthorizer } from "@arbor/agent-runtime";
import {
  AuthorityResolverPort,
  AuthorityResolverPortLive,
  CommandGateway,
  CommandHandlerRegistry,
} from "@arbor/application";
import {
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  VerificationId,
  WorkId,
  WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import {
  Clock,
  CommandStore,
  type ControlApprovalRecord,
  ControlApprovalStore,
  DecisionRequestStore,
  ExecutionRepository,
  ExecutionScheduler,
  IdGenerator,
  InboxProjectionStore,
  PermissionGrantRepository,
  TransactionPort,
  WorkRepository,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { resolveCompositionGovernance } from "../src/composition/config.js";
import { makeSchedulerTick } from "../src/main/scheduler.js";
import { ControlActionAuthorizerLive } from "../src/runtime/control-action-authorizer.js";
import { LOCAL_PRINCIPAL } from "../src/transport/auth.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000099");
const rootWorkspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000098",
);
const childWorkspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000099",
);
const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000099",
);
const sessionId = parse(SessionId)("ses_01950000-0000-7000-8000-000000000099");
const providerTurnId = parse(ProviderTurnId)(
  "ptn_01950000-0000-7000-8000-000000000099",
);

const makeAuthorizerLayer = (mode: WorkspacePermissionMode) => {
  const approvalsMap = new Map<string, ControlApprovalRecord>();
  const baseDeps = Layer.mergeAll(
    Layer.succeed(Clock, {
      now: () => Effect.succeed("2026-12-02T00:00:00.000Z" as never),
    }),
    Layer.succeed(CommandHandlerRegistry, {
      lookup: () => Option.none(),
    } as never),
    Layer.succeed(ControlApprovalStore, {
      putPending: (record: ControlApprovalRecord) =>
        Effect.sync(() => {
          approvalsMap.set(record.approvalId, record);
        }),
      findById: (id: string) =>
        Effect.sync(() => {
          const found = approvalsMap.get(id);
          return found === undefined ? Option.none() : Option.some(found);
        }),
      decide: (input: {
        readonly approvalId: string;
        readonly expectedRevision: number;
        readonly decision: "Approve" | "Reject";
        readonly decidedAt: string;
        readonly decidedBy: string;
        readonly reason: string | null;
      }) =>
        Effect.sync(() => {
          const existing = approvalsMap.get(input.approvalId);
          if (
            existing === undefined ||
            existing.revision !== input.expectedRevision
          ) {
            return Option.none();
          }
          const updated: ControlApprovalRecord = {
            ...existing,
            state: input.decision === "Approve" ? "Approved" : "Rejected",
            revision: existing.revision + 1,
            decidedAt: input.decidedAt,
            decidedBy: input.decidedBy,
            decisionReason: input.reason,
            bindingProven: true,
          };
          approvalsMap.set(input.approvalId, updated);
          return Option.some(updated);
        }),
    } as never),
    Layer.succeed(CommandStore, {
      findResolution: () => Effect.succeed(Option.none()),
    } as never),
    Layer.succeed(InboxProjectionStore, {
      admitUpsert: () => Effect.void,
    } as never),
    Layer.succeed(PermissionGrantRepository, {
      activeGrants: () => Effect.succeed([]),
    } as never),
    Layer.succeed(TransactionPort, {
      transact: (eff: Effect.Effect<unknown, unknown, unknown>) => eff,
    } as never),
    Layer.succeed(WorkspaceRepository, {
      findById: (id: WorkspaceId) =>
        Effect.succeed(
          id === rootWorkspaceId
            ? Option.some({
                workspaceId: rootWorkspaceId,
                projectId,
                parentWorkspaceId: null,
                workspacePolicy: {},
              } as never)
            : Option.none(),
        ),
    } as never),
    Layer.succeed(WorkspacePermissionStore, {
      listModesByProject: () =>
        Effect.succeed([{ workspaceId: rootWorkspaceId, mode }] as never),
    } as never),
  );
  return Layer.provide(ControlActionAuthorizerLive, baseDeps);
};

const baseAuthorizeInput = {
  execution: {
    executionId,
    projectId,
    workspaceId: rootWorkspaceId,
    sessionId,
  } as never,
  context: {
    _tag: "SystemOrigin",
    principal: parse(Principal)("runtime:system"),
  } as never,
  controlBasis: {
    workspaceRevision: 1,
    workRevision: 1,
    inboxSequence: 0,
    policyRevision: 1,
  } as never,
};

describe("permission mode & RetryVerification consistency (3.3, S-10(6))", () => {
  it("3.3: Plan mode blocks mutating control actions (propose_workspace, claim_completion) while allowing read-only controls", async () => {
    const layer = makeAuthorizerLayer("Plan");
    const [propose, claim, list] = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const auth = yield* ControlActionAuthorizer;
          const p = yield* auth.authorize({
            ...baseAuthorizeInput,
            action: {
              _tag: "ProposeChildWorkspace",
              responsibilityDraft: "child",
              resourceBoundaryDraft: [],
              initialWork: {
                objective: "obj",
                why: "why",
                constraints: [],
                completionExpectation: "done",
                verificationMission: {
                  goal: "g",
                  criteria: [],
                  riskRequirements: [],
                },
              },
              rationale: "because",
            } as never,
            invocation: {
              toolName: "propose_workspace",
              callRef: "c1",
              argumentsJson: "{}",
              providerTurnId,
              outputPosition: 0,
            } as never,
          });
          const c = yield* auth.authorize({
            ...baseAuthorizeInput,
            action: { _tag: "ClaimCompletion", claim: "done" } as never,
            invocation: {
              toolName: "claim_completion",
              callRef: "c2",
              argumentsJson: "{}",
              providerTurnId,
              outputPosition: 1,
            } as never,
          });
          const l = yield* auth.authorize({
            ...baseAuthorizeInput,
            action: { _tag: "ListWorkspaces" } as never,
            invocation: {
              toolName: "list_workspaces",
              callRef: "c3",
              argumentsJson: "{}",
              providerTurnId,
              outputPosition: 2,
            } as never,
          });
          return [p, c, l] as const;
        }),
        layer,
      ),
    );

    expect(propose._tag).toBe("Denied");
    expect(claim._tag).toBe("Denied");
    expect(list._tag).toBe("Authorized");
  });

  it("3.3: Bypass mode auto-approves assign_work with durable ActionApproval evidence", async () => {
    const layer = makeAuthorizerLayer("Bypass");
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const auth = yield* ControlActionAuthorizer;
          return yield* auth.authorize({
            ...baseAuthorizeInput,
            action: {
              _tag: "AssignWork",
              objective: "implement feature",
              why: "requested",
              constraints: [],
              completionExpectation: "tests pass",
              verificationMission: {
                goal: "verify",
                criteria: [{ description: "tests", required: true }],
                riskRequirements: [],
              },
              reason: "start work",
            } as never,
            invocation: {
              toolName: "assign_work",
              callRef: "c_assign",
              argumentsJson: "{}",
              providerTurnId,
              outputPosition: 0,
            } as never,
          });
        }),
        layer,
      ),
    );

    expect(result._tag).toBe("Authorized");
    if (result._tag === "Authorized") {
      expect(result.assignWorkEvidence?._tag).toBe("ActionApproval");
    }
  });

  it("S-10(6): local single-user human principal can invoke RetryVerification on orphaned child workspace verifications", async () => {
    const localPrincipal = parse(Principal)(LOCAL_PRINCIPAL);
    const governance = resolveCompositionGovernance({});
    const workId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000099");
    const verificationId = parse(VerificationId)(
      "ver_01950000-0000-7000-8000-000000000099",
    );
    const commandId = parse(CommandId)(
      "cmd_01950000-0000-7000-8000-000000000099",
    );

    const authority = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const resolver = yield* AuthorityResolverPort;
          return yield* resolver.resolve({
            principal: localPrincipal,
            submissionContext: {
              _tag: "External",
              principal: localPrincipal,
            } as never,
            envelope: {
              commandType: "RetryVerification",
              commandId,
              projectId,
              actor: localPrincipal as never,
              issuedAt: "2026-12-02T00:00:00.000Z" as never,
              payload: {
                workId,
                verificationId,
                expectedWorkRevision: 2,
              },
            },
            semanticRequestFingerprint: "fp_retry" as never,
            grants: [],
            policy: {} as never,
            governance,
            canonicalFacts: {
              projectId,
              project: {
                projectId,
                rootWorkspaceId,
              } as never,
              work: {
                workId,
                projectId,
                workspaceId: childWorkspaceId,
                lifecycle: "Open",
                revision: 2,
              } as never,
              retryVerification: {
                verificationId,
                workId,
                ownerWorkspaceId: childWorkspaceId,
                targetWorkRevision: 2,
                state: "Open",
                verifierExecutions: [
                  {
                    executionId,
                    projectId,
                    workspaceId: childWorkspaceId,
                    status: "Settled",
                    executionBound: true,
                    boundToVerification: true,
                  },
                ],
              },
            },
          });
        }),
        AuthorityResolverPortLive,
      ),
    );

    expect(authority._tag).toBe("RetryVerificationAuthority");
  });

  it("S-09: makeSchedulerTick forks per-workspace execution into Scope-managed Fiber and prevents double-running", async () => {
    let releaseSlowWork!: () => void;
    const slowWorkGate = new Promise<void>((resolve) => {
      releaseSlowWork = resolve;
    });
    let reevaluateCalls = 0;
    const inFlightWorkspaces = new Set<WorkspaceId>();

    const deps = Layer.mergeAll(
      Layer.succeed(ExecutionScheduler, {
        reevaluate: () => {
          reevaluateCalls += 1;
          return Effect.promise(() => slowWorkGate).pipe(
            Effect.as({ _tag: "Noop" as const }),
          );
        },
      } as never),
      Layer.succeed(ExecutionRepository, {
        findActiveMainByWorkspace: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(TransactionPort, {
        transact: (eff: Effect.Effect<unknown, unknown, unknown>) => eff,
      } as never),
      Layer.succeed(Clock, {
        now: () => Effect.succeed("2026-12-02T00:00:00.000Z" as never),
      }),
      Layer.succeed(WorkspaceRepository, {
        findById: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(CommandGateway, {} as never),
      Layer.succeed(IdGenerator, {} as never),
      Layer.succeed(WorkRepository, {} as never),
      Layer.succeed(DecisionRequestStore, {} as never),
      Layer.succeed(InboxProjectionStore, {} as never),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const executionScope = yield* Effect.scope;
          const tick = makeSchedulerTick(
            { workspaceId: rootWorkspaceId },
            parse(Principal)("runtime:system"),
            { executionScope, inFlightWorkspaces },
          );
          // First tick forks and returns immediately without waiting for slowWorkGate.
          yield* tick;
          expect(inFlightWorkspaces.has(rootWorkspaceId)).toBe(true);
          // Second tick while in-flight must NOT double-run the same workspace.
          yield* tick;
          yield* Effect.sleep("20 millis");
          expect(reevaluateCalls).toBe(1);
          releaseSlowWork();
          yield* Effect.sleep("30 millis");
          expect(inFlightWorkspaces.has(rootWorkspaceId)).toBe(false);
        }),
      ).pipe(Effect.provide(deps as never)) as Effect.Effect<
        void,
        unknown,
        never
      >,
    );
  });
});
