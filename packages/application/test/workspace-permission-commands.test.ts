import {
  Actor,
  CommandId,
  ExecutionId,
  type OutcomeUnknownDispositionRecord,
  Principal,
  ProjectId,
  parse,
  WorkId,
  WorkspaceId,
  type WorkspacePermissionModeRecord,
  type WorkspacePermissionRule,
} from "@arbor/domain";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { semanticRequestFingerprint } from "../src/fingerprint.js";
import {
  AuthorityResolverPort,
  AuthorityResolverPortLive,
  makeResolveExecutableApprovalHandler,
  makeResolveOutcomeUnknownActionHandler,
  makeRevokeWorkspacePermissionRuleHandler,
  makeSetWorkspacePermissionModeHandler,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789f1");
const rootWsId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789f2");
const childWsId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789f3");
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789f4");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789f5",
);
const commandId = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789f6");
const humanPrincipal = parse(Principal)("user:alice");
const humanActor = parse(Actor)("user:alice");
const parentAgentPrincipal = parse(Principal)("agent:parent");
const parentAgentActor = parse(Actor)("agent:parent");

const makeInMemoryPermStore = () => {
  const modes = new Map<string, WorkspacePermissionModeRecord>();
  const rules = new Map<string, WorkspacePermissionRule>();
  return {
    modes,
    rules,
    store: {
      getMode: (wsId: WorkspaceId) =>
        Effect.succeed(Option.fromNullishOr(modes.get(wsId))),
      listModesByProject: (prjId: ProjectId) =>
        Effect.succeed(
          [...modes.values()].filter((m) => m.projectId === prjId),
        ),
      setMode: ({
        record,
        expectedRevision,
      }: {
        readonly record: WorkspacePermissionModeRecord;
        readonly expectedRevision: number;
      }) => {
        const current = modes.get(record.workspaceId);
        const currentRev = current?.revision ?? 0;
        if (currentRev !== expectedRevision)
          return Effect.succeed(Option.none());
        const next: WorkspacePermissionModeRecord = {
          ...record,
          revision: expectedRevision + 1,
        };
        modes.set(record.workspaceId, next);
        return Effect.succeed(Option.some(next));
      },
      listRules: (wsId: WorkspaceId) =>
        Effect.succeed(
          [...rules.values()].filter(
            (r) => r.workspaceId === wsId && r.revokedAt === null,
          ),
        ),
      findRuleById: (ruleId: string) =>
        Effect.succeed(Option.fromNullishOr(rules.get(ruleId))),
      putRule: (rule: WorkspacePermissionRule) => {
        rules.set(rule.ruleId, rule);
        return Effect.succeed(rule);
      },
      revokeRule: ({
        ruleId,
        workspaceId,
        revokedAt,
        revokedBy,
      }: {
        readonly ruleId: string;
        readonly workspaceId: WorkspaceId;
        readonly revokedAt: string;
        readonly revokedBy: Principal;
      }) => {
        const existing = rules.get(ruleId);
        if (existing === undefined || existing.workspaceId !== workspaceId) {
          return Effect.succeed(Option.none());
        }
        const next: WorkspacePermissionRule = {
          ...existing,
          revokedAt,
          revokedBy,
        };
        rules.set(ruleId, next);
        return Effect.succeed(Option.some(next));
      },
    },
  };
};

describe("workspace permission modes, rules, and OutcomeUnknown commands", () => {
  it("enforces parent-to-child ceiling and human revocation lock on SetWorkspacePermissionMode", async () => {
    const perms = makeInMemoryPermStore();
    const workspacesMap = new Map([
      [
        rootWsId,
        {
          workspaceId: rootWsId,
          projectId,
          parentWorkspaceId: null,
          lifecycle: "Active" as const,
        },
      ],
      [
        childWsId,
        {
          workspaceId: childWsId,
          projectId,
          parentWorkspaceId: rootWsId,
          lifecycle: "Active" as const,
        },
      ],
    ]);
    const handler = makeSetWorkspacePermissionModeHandler({
      workspaces: {
        findById: (id) =>
          Effect.succeed(Option.fromNullishOr(workspacesMap.get(id) as never)),
      },
      workspacePermissions: perms.store,
      clock: { now: () => Effect.succeed("2026-11-29T01:00:00.000Z") },
    });

    // Human sets root to Plan
    const setRootPayload = {
      workspaceId: rootWsId,
      permissionMode: "Plan" as const,
      expectedRevision: 0,
      reason: "planning phase",
    };
    const rootAuth = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const resolver = yield* AuthorityResolverPort;
          return yield* resolver.resolve({
            principal: humanPrincipal,
            submissionContext: { _tag: "External", principal: humanPrincipal },
            envelope: {
              commandType: "SetWorkspacePermissionMode",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-11-29T01:00:00.000Z",
              payload: setRootPayload,
            },
            semanticRequestFingerprint: semanticRequestFingerprint({
              commandType: "SetWorkspacePermissionMode",
              projectId,
              actor: humanActor,
              schemaVersion: "1",
              payload: setRootPayload,
            }),
            canonicalFacts: {
              projectId,
              workspace: {
                workspaceId: rootWsId,
                projectId,
                parentWorkspaceId: null,
                lifecycle: "Active",
              },
            },
            grants: [],
            governance: {
              authenticatedHumans: [humanPrincipal],
              directParentOf: [],
            },
            policy: {} as never,
          });
        }),
        AuthorityResolverPortLive,
      ),
    );
    expect(rootAuth._tag).toBe("SetWorkspacePermissionModeAuthority");

    const res1 = await Effect.runPromise(
      handler.execute(
        {
          commandType: "SetWorkspacePermissionMode",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-11-29T01:00:00.000Z",
          payload: setRootPayload,
        },
        { _tag: "External", principal: humanPrincipal },
        rootAuth,
      ) as never,
    );
    expect((res1 as { ok: boolean }).ok).toBe(true);

    // Child cannot exceed parent ceiling (Ask > Plan)
    const setChildPayload = {
      workspaceId: childWsId,
      permissionMode: "Ask" as const,
      expectedRevision: 0,
    };
    const childAttempt = await Effect.runPromise(
      handler.execute(
        {
          commandType: "SetWorkspacePermissionMode",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-11-29T01:00:00.000Z",
          payload: setChildPayload,
        },
        { _tag: "External", principal: humanPrincipal },
        {
          _tag: "SetWorkspacePermissionModeAuthority",
          principal: humanPrincipal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "SetWorkspacePermissionMode",
            projectId,
            actor: humanActor,
            schemaVersion: "1",
            payload: setChildPayload,
          }),
          projectId,
          workspaceId: childWsId,
        },
      ) as never,
    );
    expect((childAttempt as { ok: boolean }).ok).toBe(false);
    expect(
      (childAttempt as { error: { _tag: string; reason: string } }).error
        .reason,
    ).toContain("ceiling");

    // Human lifts root to Bypass (rev 1 -> 2), then sets child to Plan (humanLocked)
    await Effect.runPromise(
      handler.execute(
        {
          commandType: "SetWorkspacePermissionMode",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-11-29T01:01:00.000Z",
          payload: {
            workspaceId: rootWsId,
            permissionMode: "Bypass",
            expectedRevision: 1,
          },
        },
        { _tag: "External", principal: humanPrincipal },
        rootAuth,
      ) as never,
    );
    await Effect.runPromise(
      handler.execute(
        {
          commandType: "SetWorkspacePermissionMode",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-11-29T01:02:00.000Z",
          payload: {
            workspaceId: childWsId,
            permissionMode: "Plan",
            expectedRevision: 0,
          },
        },
        { _tag: "External", principal: humanPrincipal },
        {
          _tag: "SetWorkspacePermissionModeAuthority",
          principal: humanPrincipal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "SetWorkspacePermissionMode",
            projectId,
            actor: humanActor,
            schemaVersion: "1",
            payload: {
              workspaceId: childWsId,
              permissionMode: "Plan",
              expectedRevision: 0,
            },
          }),
          projectId,
          workspaceId: childWsId,
        },
      ) as never,
    );

    // Parent agent CANNOT override human-locked child
    const parentOverride = await Effect.runPromise(
      handler.execute(
        {
          commandType: "SetWorkspacePermissionMode",
          commandId,
          projectId,
          actor: parentAgentActor,
          issuedAt: "2026-11-29T01:03:00.000Z",
          payload: {
            workspaceId: childWsId,
            permissionMode: "Ask",
            expectedRevision: 1,
          },
        },
        {
          _tag: "ExecutionOrigin",
          principal: parentAgentPrincipal,
          executionId,
          fencingGeneration: 1 as never,
          workerId: "w",
          workerIncarnationId: "i",
        },
        {
          _tag: "SetWorkspacePermissionModeAuthority",
          principal: parentAgentPrincipal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "SetWorkspacePermissionMode",
            projectId,
            actor: parentAgentActor,
            schemaVersion: "1",
            payload: {
              workspaceId: childWsId,
              permissionMode: "Ask",
              expectedRevision: 1,
            },
          }),
          projectId,
          workspaceId: childWsId,
        },
      ) as never,
    );
    expect((parentOverride as { ok: boolean }).ok).toBe(false);
  });

  it("remembers normalized shell rule on ResolveExecutableApproval when requested and allows revocation", async () => {
    const perms = makeInMemoryPermStore();
    const resolveApproval = makeResolveExecutableApprovalHandler({
      approvals: {
        findById: () =>
          Effect.succeed(
            Option.some({
              approvalId: "eap_1",
              routeKind: "Executable",
              executionId,
              logicalStepNo: 0,
              repairAttempt: 0,
              actionIndex: 0,
              logicalActionId: "act_1",
              projectId,
              workspaceId: rootWsId,
              subject: humanPrincipal,
              callRef: "call_1",
              toolInvocationId: "tin_1" as never,
              toolName: "shell",
              toolVersion: "3",
              sideEffectSemantics: "Reconcilable",
              argumentsJson: JSON.stringify({
                command: "  git   push  origin  main ",
                cwd: { mount: "workspace", path: "." },
              }),
              actionDigest: "dig",
              targetResourceSpaceIds: [],
              controlBasisDigest: "cbd",
              revision: 0,
              requestedAt: "2026-11-29T01:00:00.000Z",
              expiresAt: "2026-11-29T02:00:00.000Z",
              state: "Pending",
              decidedAt: null,
              decidedBy: null,
              decisionReason: null,
              cancelledAt: null,
              cancelledBy: null,
              cancellationReason: null,
              consumedAt: null,
              consumedBy: null,
            }),
          ),
        decide: () =>
          Effect.succeed(
            Option.some({
              approvalId: "eap_1",
              executionId,
              state: "Approved",
              revision: 1,
            } as never),
          ),
      },
      executions: {
        findById: () =>
          Effect.succeed(
            Option.some({
              executionId,
              projectId,
              workspaceId: rootWsId,
              state: { status: "Active", settlement: null },
              stopRequestedAt: null,
            } as never),
          ),
      },
      now: () => Effect.succeed("2026-11-29T01:05:00.000Z"),
      workspacePermissions: perms.store,
    });

    const approved = await Effect.runPromise(
      resolveApproval.execute(
        {
          commandType: "ResolveExecutableApproval",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-11-29T01:05:00.000Z",
          payload: {
            approvalId: "eap_1",
            expectedRevision: 0,
            decision: "Approve",
            reason: null,
            rememberForWorkspace: true,
          },
        },
        { _tag: "External", principal: humanPrincipal },
        {
          _tag: "ExecutableApprovalDecisionAuthority",
          principal: humanPrincipal,
          commandId,
          semanticRequestFingerprint: "fp" as never,
          projectId,
          approvalId: "eap_1",
          workspaceId: rootWsId,
          executionId,
          expectedRevision: 0,
        },
      ) as never,
    );
    expect((approved as { ok: boolean }).ok).toBe(true);
    expect(perms.rules.size).toBe(1);
    const savedRule = [...perms.rules.values()][0];
    expect(savedRule?.toolName).toBe("shell");
    expect(savedRule?.commandPattern).toBe("git push origin main");

    if (savedRule === undefined) {
      throw new Error("Expected savedRule to be defined");
    }
    const revoke = makeRevokeWorkspacePermissionRuleHandler({
      workspacePermissions: perms.store,
      clock: { now: () => Effect.succeed("2026-11-29T01:06:00.000Z") },
    });
    const revoked = await Effect.runPromise(
      revoke.execute(
        {
          commandType: "RevokeWorkspacePermissionRule",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-11-29T01:06:00.000Z",
          payload: {
            workspaceId: rootWsId,
            ruleId: savedRule.ruleId,
          },
        },
        { _tag: "External", principal: humanPrincipal },
        {
          _tag: "RevokeWorkspacePermissionRuleAuthority",
          principal: humanPrincipal,
          commandId,
          semanticRequestFingerprint: "fp" as never,
          projectId,
          workspaceId: rootWsId,
          ruleId: savedRule.ruleId,
        },
      ) as never,
    );
    expect((revoked as { ok: boolean }).ok).toBe(true);
    expect(
      await Effect.runPromise(perms.store.listRules(rootWsId)),
    ).toHaveLength(0);
  });

  it("restricts ResolveOutcomeUnknownAction to authenticated humans and records disposition", async () => {
    const dispositions: OutcomeUnknownDispositionRecord[] = [];
    const payload = {
      workId,
      executionId,
      actionId: "tin_timeout_1",
      disposition: "ReExecute" as const,
      note: "confirmed no side effect",
    };

    // Parent agent MUST be rejected by AuthorityResolverPort
    const parentRejected = await Effect.runPromise(
      Effect.exit(
        Effect.provide(
          Effect.gen(function* () {
            const resolver = yield* AuthorityResolverPort;
            return yield* resolver.resolve({
              principal: parentAgentPrincipal,
              submissionContext: {
                _tag: "External",
                principal: parentAgentPrincipal,
              },
              envelope: {
                commandType: "ResolveOutcomeUnknownAction",
                commandId,
                projectId,
                actor: parentAgentActor,
                issuedAt: "2026-11-29T01:10:00.000Z",
                payload,
              },
              semanticRequestFingerprint: semanticRequestFingerprint({
                commandType: "ResolveOutcomeUnknownAction",
                projectId,
                actor: parentAgentActor,
                schemaVersion: "1",
                payload,
              }),
              canonicalFacts: {
                projectId,
                work: {
                  workId,
                  projectId,
                  workspaceId: rootWsId,
                  lifecycle: "Open",
                },
                execution: {
                  executionId,
                  projectId,
                  workspaceId: rootWsId,
                  status: "Settled",
                },
              },
              grants: [],
              governance: {
                authenticatedHumans: [humanPrincipal],
                directParentOf: [
                  {
                    workspaceId: rootWsId,
                    parentPrincipal: parentAgentPrincipal,
                  },
                ],
              },
              policy: {} as never,
            });
          }),
          AuthorityResolverPortLive,
        ),
      ),
    );
    expect(parentRejected._tag).toBe("Failure");

    const handler = makeResolveOutcomeUnknownActionHandler({
      works: {
        findById: () =>
          Effect.succeed(
            Option.some({
              workId,
              projectId,
              workspaceId: rootWsId,
              lifecycle: "Open",
            } as never),
          ),
      },
      executions: {
        findById: () =>
          Effect.succeed(
            Option.some({
              executionId,
              projectId,
              workspaceId: rootWsId,
              state: {
                status: "Settled",
                settlement: {
                  _tag: "OutcomeUnknown",
                  reconciliation: {
                    _tag: "ReconciliationRequired",
                    invocationRefs: ["tin_timeout_1"],
                  },
                },
              },
            } as never),
          ),
      },
      dispositions: {
        record: (rec) => {
          dispositions.push(rec);
          return Effect.succeed(rec);
        },
      },
      clock: { now: () => Effect.succeed("2026-11-29T01:10:00.000Z") },
    });

    const ok = await Effect.runPromise(
      handler.execute(
        {
          commandType: "ResolveOutcomeUnknownAction",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-11-29T01:10:00.000Z",
          payload,
        },
        { _tag: "External", principal: humanPrincipal },
        {
          _tag: "ResolveOutcomeUnknownAuthority",
          principal: humanPrincipal,
          commandId,
          semanticRequestFingerprint: "fp" as never,
          projectId,
          workId,
          executionId,
          actionId: "tin_timeout_1",
        },
      ) as never,
    );
    expect((ok as { ok: boolean }).ok).toBe(true);
    expect(dispositions).toHaveLength(1);
    expect(dispositions[0]?.disposition).toBe("ReExecute");
  });

  it("denies fs:write and shell:exec in Plan mode while allowing fs:read, ReadOnly tools, and Verifier", async () => {
    const runInvocation = (input: {
      readonly toolName: string;
      readonly sideEffectSemantics:
        | "ReadOnly"
        | "Idempotent"
        | "Reconcilable"
        | "NonIdempotent";
      readonly requestedCapabilities: ReadonlyArray<string>;
      readonly mode: "Plan" | "Ask" | "Bypass";
      readonly executionRole?: "Verifier";
    }) =>
      Effect.runPromise(
        Effect.exit(
          Effect.provide(
            Effect.gen(function* () {
              const resolver = yield* AuthorityResolverPort;
              return yield* resolver.resolveInvocation({
                principal: parse(Principal)("agent:ws"),
                projectId,
                workspaceId: rootWsId,
                executionId,
                intent: {
                  toolName: input.toolName,
                  toolVersion: "1",
                  argumentsJson: "{}",
                  actionDigest: "dig",
                  sideEffectSemantics: input.sideEffectSemantics,
                  requestedCapabilities: input.requestedCapabilities,
                  resolvedRegions: [],
                },
                controlBasisDigest: "cbd",
                grants: [],
                workspaceAuthorizationCapabilities: [
                  "fs:read",
                  "fs:write",
                  "shell:exec",
                ],
                workspacePermissionMode: input.mode,
                governance: {
                  authenticatedHumans: [humanPrincipal],
                  directParentOf: [],
                },
                policy: {} as never,
                delegationDepth: 0,
                ...(input.executionRole === undefined
                  ? {}
                  : { executionRole: input.executionRole }),
                now: "2026-11-29T01:00:00.000Z",
              });
            }),
            AuthorityResolverPortLive,
          ),
        ),
      );

    expect(
      (
        await runInvocation({
          toolName: "read",
          sideEffectSemantics: "ReadOnly",
          requestedCapabilities: ["fs:read"],
          mode: "Plan",
        })
      )._tag,
    ).toBe("Success");
    expect(
      (
        await runInvocation({
          toolName: "fetch",
          sideEffectSemantics: "ReadOnly",
          requestedCapabilities: [],
          mode: "Plan",
        })
      )._tag,
    ).toBe("Success");
    expect(
      (
        await runInvocation({
          toolName: "write",
          sideEffectSemantics: "Idempotent",
          requestedCapabilities: ["fs:write"],
          mode: "Plan",
        })
      )._tag,
    ).toBe("Failure");
    expect(
      (
        await runInvocation({
          toolName: "shell",
          sideEffectSemantics: "Reconcilable",
          requestedCapabilities: ["shell:exec"],
          mode: "Plan",
        })
      )._tag,
    ).toBe("Failure");
    expect(
      (
        await runInvocation({
          toolName: "shell",
          sideEffectSemantics: "Reconcilable",
          requestedCapabilities: ["shell:exec"],
          mode: "Plan",
          executionRole: "Verifier",
        })
      )._tag,
    ).toBe("Success");
    expect(
      (
        await runInvocation({
          toolName: "browser",
          sideEffectSemantics: "NonIdempotent",
          requestedCapabilities: ["shell:exec", "net:read"],
          mode: "Plan",
        })
      )._tag,
    ).toBe("Failure");
    expect(
      (
        await runInvocation({
          toolName: "browser",
          sideEffectSemantics: "NonIdempotent",
          requestedCapabilities: ["shell:exec", "net:read"],
          mode: "Plan",
          executionRole: "Verifier",
        })
      )._tag,
    ).toBe("Failure");
  });
});
