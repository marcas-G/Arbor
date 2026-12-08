import {
  Actor,
  CommandId,
  ExecutionId,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  type Work,
  WorkId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  decodeCommandPayload,
  makeRetryWorkExecutionHandler,
  makeSteerWorkHandler,
  runPostCommitEffect,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789a1");
const parentWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const childWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a2",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789a1");
const commandId = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789a1");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const humanActor = parse(Actor)("user:operator");
const humanPrincipal = parse(Principal)("user:operator");
const parentPrincipal = parse(Principal)(`workspace:${parentWorkspaceId}`);

const makeWork = (revision = 2): Work => ({
  workId,
  projectId,
  workspaceId: childWorkspaceId,
  objective: "implement feature",
  why: "needed for v2",
  constraints: ["no regressions"],
  completionExpectation: "tests pass",
  verificationMission: {
    goal: "verify",
    criteria: [
      { criterionId: "c1", requirement: "unit tests pass", required: true },
    ],
    riskRequirements: [],
  },
  provenance: { predecessorWorkId: null, reason: "initial" },
  lifecycle: "Open",
  revision: parse(WorkRevision)(revision),
});

const makeChildWorkspace = (): Workspace => ({
  workspaceId: childWorkspaceId,
  projectId,
  parentWorkspaceId,
  name: "child",
  responsibilityDefinition: {
    purpose: "child scope",
    ownedResponsibilities: ["module"],
    obligations: [],
    includes: [],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: parse(ResponsibilityRevision)(0),
  resourceBoundary: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
    addresses: [{ _tag: "FileTree", path: "/repo/child" }],
  },
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
  agentBinding: responsibilityBound(childWorkspaceId),
  primarySessionId: parse(SessionId)(
    "ses_018f2b3c-4d5e-7abc-8def-0123456789a2",
  ),
  currentWorkId: workId,
  lifecycle: "Active",
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
});

const runInTx = <A, E>(effect: Effect.Effect<A, E, TransactionScope>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(TransactionScope, { session: {} as never }),
    ),
  );

describe("BE-P1-04: SteerWork v2 DirectionGuidance & ParentWorkspace principal", () => {
  it("preserves WorkRevision and open blockers on v2 DirectionGuidance", async () => {
    const work = makeWork(2);
    let supersededCalls = 0;
    const inboxEntries: Array<{
      readonly entryKey: string;
      readonly kind: string;
      readonly summary: string;
    }> = [];

    const handler = makeSteerWorkHandler({
      works: {
        findById: () => Effect.succeed(Option.some(work)),
        refineIfRevision: () =>
          Effect.die(new Error("refineIfRevision must not be called")),
        replaceContractIfRevision: () =>
          Effect.die(new Error("replaceContractIfRevision must not be called")),
      },
      revisions: {
        append: () =>
          Effect.die(new Error("revisions.append must not be called")),
      },
      inbox: {
        admitUpsert: (entry) =>
          Effect.sync(() => {
            inboxEntries.push({
              entryKey: entry.entryKey,
              kind: entry.kind,
              summary: entry.summary,
            });
          }),
      },
      blockers: {
        listByWorkRevision: () => Effect.succeed([]),
        supersede: () =>
          Effect.sync(() => {
            supersededCalls += 1;
          }),
      },
    });

    const outcome = await runInTx(
      handler.execute(
        {
          commandType: "SteerWork",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-01-01T00:00:00.000Z",
          payload: {
            workId,
            workspaceId: childWorkspaceId,
            expectedWorkRevision: parse(WorkRevision)(2),
            steer: {
              severity: "Normal",
              operation: {
                kind: "DirectionGuidance",
                guidance: "focus on edge case X first",
              },
            },
            provenance: { source: "HumanInput" },
          },
        },
        { _tag: "External", principal: humanPrincipal },
      ),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.result.fromRevision).toBe(2);
    expect(outcome.value.result.toRevision).toBe(2);
    expect(supersededCalls).toBe(0);
    expect(inboxEntries).toHaveLength(1);
    expect(inboxEntries[0]?.entryKey).toBe(`steer:${workId}:2:${commandId}`);
  });

  it("permits direct ParentWorkspace principal to steer child Work", async () => {
    const work = makeWork(1);
    const childWs = makeChildWorkspace();
    const inboxEntries: Array<{ readonly kind: string }> = [];

    const handler = makeSteerWorkHandler({
      works: {
        findById: () => Effect.succeed(Option.some(work)),
        refineIfRevision: () => Effect.void,
        replaceContractIfRevision: () => Effect.void,
      },
      workspaces: {
        findById: (id) =>
          Effect.succeed(
            id === childWorkspaceId ? Option.some(childWs) : Option.none(),
          ),
      },
      inbox: {
        admitUpsert: (entry) =>
          Effect.sync(() => {
            inboxEntries.push({ kind: entry.kind });
          }),
      },
    });

    const payload = {
      workId,
      workspaceId: childWorkspaceId,
      expectedWorkRevision: parse(WorkRevision)(1),
      steer: {
        severity: "Critical" as const,
        operation: {
          kind: "DirectionGuidance" as const,
          guidance: "pause and inspect failing fixture",
        },
      },
      provenance: {
        source: "ParentWorkspace" as const,
        parentWorkspaceId,
      },
    };
    const decoded = decodeCommandPayload("SteerWork", payload);
    expect(decoded.ok).toBe(true);

    const outcome = await runInTx(
      handler.execute(
        {
          commandType: "SteerWork",
          commandId,
          projectId,
          actor: parse(Actor)(`workspace:${parentWorkspaceId}`),
          issuedAt: "2026-01-01T00:00:00.000Z",
          payload,
        },
        { _tag: "External", principal: parentPrincipal },
      ),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.result.fromRevision).toBe(1);
    expect(outcome.value.result.toRevision).toBe(1);
    expect(outcome.value.result.severity).toBe("Critical");
    expect(inboxEntries[0]?.kind).toBe("Message");
  });
});

describe("BE-P1-03: RetryWorkExecution command", () => {
  it("verifies environment recovery and clears ReadmissionHold on exact (workId, workRevision)", async () => {
    const work = makeWork(3);
    const childWs = makeChildWorkspace();
    let cleared: unknown = null;
    let woke: unknown = null;

    const payload = {
      workId,
      workspaceId: childWorkspaceId,
      expectedWorkRevision: parse(WorkRevision)(3),
      reason: "sandbox repaired",
    };
    expect(decodeCommandPayload("RetryWorkExecution", payload).ok).toBe(true);

    const handler = makeRetryWorkExecutionHandler({
      works: { findById: () => Effect.succeed(Option.some(work)) },
      workspaces: { findById: () => Effect.succeed(Option.some(childWs)) },
      executions: {
        findActiveMainByWorkspace: () => Effect.succeed(Option.none()),
      },
      readmissionGate: {
        hasBlockingSource: () =>
          Effect.succeed(
            Option.some({
              sourceKind: "SandboxProviderUnavailableFact" as const,
              executionId,
            }),
          ),
        clearHold: (input) =>
          Effect.sync(() => {
            cleared = input;
          }),
      },
      verifyEnvironmentRecovered: () => Effect.succeed({ ok: true }),
      wake: (input) =>
        Effect.sync(() => {
          woke = input;
        }),
    });

    const outcome = await runInTx(
      handler.execute(
        {
          commandType: "RetryWorkExecution",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-01-02T00:00:00.000Z",
          payload,
        },
        { _tag: "External", principal: humanPrincipal },
      ),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.result).toEqual({
      workId,
      workspaceId: childWorkspaceId,
      workRevision: 3,
      clearedSourceKind: "SandboxProviderUnavailableFact",
      state: "ReadmissionHoldCleared",
    });
    expect(cleared).toMatchObject({
      workId,
      workRevision: 3,
      clearedByCommandId: commandId,
    });
    expect(woke).toBeNull();
    await Effect.runPromise(runPostCommitEffect(outcome.value));
    expect(woke).toEqual({
      projectId,
      workspaceId: childWorkspaceId,
      workId,
      workRevision: 3,
    });
  });

  it("refuses to clear OutcomeUnknownSettlement or failed environment recovery checks", async () => {
    const work = makeWork(3);
    const childWs = makeChildWorkspace();

    const outcomeUnknownHandler = makeRetryWorkExecutionHandler({
      works: { findById: () => Effect.succeed(Option.some(work)) },
      workspaces: { findById: () => Effect.succeed(Option.some(childWs)) },
      executions: {
        findActiveMainByWorkspace: () => Effect.succeed(Option.none()),
      },
      readmissionGate: {
        hasBlockingSource: () =>
          Effect.succeed(
            Option.some({
              sourceKind: "OutcomeUnknownSettlement" as const,
              executionId,
            }),
          ),
        clearHold: () => Effect.die(new Error("must not clear OutcomeUnknown")),
      },
    });

    const rejected = await runInTx(
      outcomeUnknownHandler.execute(
        {
          commandType: "RetryWorkExecution",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-01-02T00:00:00.000Z",
          payload: {
            workId,
            workspaceId: childWorkspaceId,
            expectedWorkRevision: parse(WorkRevision)(3),
          },
        },
        { _tag: "External", principal: humanPrincipal },
      ),
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error._tag).toBe("AuthorityDenied");
    }

    const unrecoveredHandler = makeRetryWorkExecutionHandler({
      works: { findById: () => Effect.succeed(Option.some(work)) },
      workspaces: { findById: () => Effect.succeed(Option.some(childWs)) },
      executions: {
        findActiveMainByWorkspace: () => Effect.succeed(Option.none()),
      },
      readmissionGate: {
        hasBlockingSource: () =>
          Effect.succeed(
            Option.some({
              sourceKind: "SandboxProviderUnavailableFact" as const,
              executionId,
            }),
          ),
        clearHold: () => Effect.die(new Error("must not clear unrecovered")),
      },
      verifyEnvironmentRecovered: () =>
        Effect.succeed({ ok: false, reason: "bwrap still unavailable" }),
    });

    const rejectedUnrecovered = await runInTx(
      unrecoveredHandler.execute(
        {
          commandType: "RetryWorkExecution",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-01-02T00:00:00.000Z",
          payload: {
            workId,
            workspaceId: childWorkspaceId,
            expectedWorkRevision: parse(WorkRevision)(3),
          },
        },
        { _tag: "External", principal: humanPrincipal },
      ),
    );
    expect(rejectedUnrecovered.ok).toBe(false);
    if (!rejectedUnrecovered.ok) {
      expect(rejectedUnrecovered.error._tag).toBe("AuthorityDenied");
    }
  });
});
