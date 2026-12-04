import { CommandGateway } from "@arbor/application";
import type {
  AgentExecutionState,
  Execution,
  ExecutionId,
  ExecutionSettlement,
  LeaseGeneration,
  Principal,
  ProjectId,
  SessionId,
  Work,
  WorkId,
  WorkRevision,
  Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  turnBudgetHandoffSettlement,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import {
  AgentExecutionStateStore,
  Clock,
  ControlApprovalStore,
  DecisionRequestStore,
  DomainEventJournal,
  ExecutableApprovalStore,
  ExecutionDriverPort,
  ExecutionRepository,
  ExecutionScheduler,
  IdGenerator,
  InboxProjectionStore,
  type LeaseRecord,
  LeaseService,
  RecoveryAttentionFactStore,
  RuntimeSafetyGate,
  TransactionPort,
  WorkerDispatchPort,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vitest";
import {
  consumeWorkspaceWake,
  DEFAULT_MAX_AUTO_CONTINUATIONS,
  MAX_AUTO_CONTINUATIONS_CEILING,
  normalizeMaxAutoContinuations,
} from "../src/wake-consumer.js";

const projectId = "prj_00000000-0000-7000-8000-000000000010" as ProjectId;
const workspaceId = "wsp_00000000-0000-7000-8000-000000000010" as WorkspaceId;
const workId = "wrk_00000000-0000-7000-8000-000000000010" as WorkId;
const sessionId = "ses_00000000-0000-7000-8000-000000000010" as SessionId;

const principal = "system:execution-scheduler" as Principal;

const workspaceRecord = {
  workspaceId,
  projectId,
  revision: 1 as Workspace["revision"],
} as Workspace;

const workRecord = {
  workId,
  projectId,
  workspaceId,
  revision: 1 as WorkRevision,
} as Work;

const makeTestLayer = (
  settlements: ReadonlyArray<ExecutionSettlement>,
  admittedExecutionIds: Array<ExecutionId>,
) => {
  const executions = new Map<ExecutionId, Execution>();
  let idCounter = 0;
  let driveIndex = 0;

  const txLayer = Layer.succeed(TransactionPort, {
    transact: (effect) => effect as never,
  });

  const schedulerLayer = Layer.succeed(ExecutionScheduler, {
    reevaluate: () => Effect.succeed({ _tag: "AdmitWork" as const, workId }),
    registerWorkWait: () => Effect.void,
    clearWorkWait: () => Effect.void,
    scheduleTimer: () => Effect.void,
    dueTimers: () => Effect.succeed([]),
  });

  const gatewayLayer = Layer.succeed(CommandGateway, {
    execute: (envelope: {
      readonly commandType: string;
      readonly payload: Record<string, unknown>;
    }) =>
      Effect.sync(() => {
        if (envelope.commandType === "AdmitExecution") {
          const executionId = envelope.payload.executionId as ExecutionId;
          admittedExecutionIds.push(executionId);
          executions.set(executionId, {
            executionId,
            projectId,
            workspaceId,
            binding: workspaceEpisodeExecution(workspaceId, {
              _tag: "WorkEpisode",
              workId,
              targetWorkRevision: 1 as WorkRevision,
            }),
            sessionId,
            admittedAt: "2026-12-04T00:00:00.000Z",
            stopRequestedAt: null,
            state: { status: "Active", settlement: null },
          });
        }
        return {
          resolution: { _tag: "Committed" as const, result: {} },
        } as never;
      }),
  } as never);

  const workspacesLayer = Layer.succeed(WorkspaceRepository, {
    findById: () => Effect.succeed(Option.some(workspaceRecord)),
  } as never);

  const worksLayer = Layer.succeed(WorkRepository, {
    findById: () => Effect.succeed(Option.some(workRecord)),
  } as never);

  const clockLayer = Layer.succeed(Clock, {
    now: () => Effect.succeed("2026-12-04T00:00:00.000Z"),
  });

  const idsLayer = Layer.succeed(IdGenerator, {
    generate: () =>
      Effect.sync(() => {
        idCounter += 1;
        return `seed-${idCounter}` as never;
      }),
  });

  const decisionsLayer = Layer.succeed(DecisionRequestStore, {} as never);
  const inboxLayer = Layer.succeed(InboxProjectionStore, {
    listUnconsumed: () => Effect.succeed([]),
  } as never);

  const executionRepoLayer = Layer.succeed(ExecutionRepository, {
    findById: (executionId: ExecutionId) =>
      Effect.succeed(Option.fromNullishOr(executions.get(executionId))),
  } as never);

  const statesLayer = Layer.succeed(AgentExecutionStateStore, {
    find: () => Effect.succeed(Option.none()),
    upsert: (state: AgentExecutionState) => Effect.succeed(state),
  } as never);

  const leasesLayer = Layer.succeed(LeaseService, {
    acquire: (executionId: ExecutionId) =>
      Effect.succeed({
        executionId,
        workerId: "wkr_test",
        workerIncarnationId: "inc_test",
        generation: 1 as LeaseGeneration,
        acquiredAt: "2026-12-04T00:00:00.000Z",
        updatedAt: "2026-12-04T00:00:00.000Z",
        expiresAt: "2026-12-04T00:05:00.000Z",
      } as LeaseRecord),
    renew: () => Effect.void,
    release: () => Effect.void,
  } as never);

  const dispatchLayer = Layer.succeed(WorkerDispatchPort, {
    dispatch: () => Effect.void,
  } as never);

  const driverLayer = Layer.succeed(ExecutionDriverPort, {
    drive: () =>
      Effect.sync(() => {
        const next =
          settlements[Math.min(driveIndex, settlements.length - 1)] ??
          turnBudgetHandoffSettlement();
        driveIndex += 1;
        return next;
      }),
  });

  const safetyLayer = Layer.succeed(RuntimeSafetyGate, {
    admitActivity: () => Effect.succeed("Continue" as const),
  } as never);

  const recoveryAttentionLayer = Layer.succeed(
    RecoveryAttentionFactStore,
    {} as never,
  );
  const controlApprovalLayer = Layer.succeed(ControlApprovalStore, {
    findPendingForExecution: () => Effect.succeed(Option.none()),
  } as never);
  const executableApprovalLayer = Layer.succeed(ExecutableApprovalStore, {
    findPendingForExecution: () => Effect.succeed(Option.none()),
  } as never);
  const journalLayer = Layer.succeed(DomainEventJournal, {} as never);

  return Layer.mergeAll(
    txLayer,
    schedulerLayer,
    gatewayLayer,
    workspacesLayer,
    worksLayer,
    clockLayer,
    idsLayer,
    decisionsLayer,
    inboxLayer,
    executionRepoLayer,
    statesLayer,
    leasesLayer,
    dispatchLayer,
    driverLayer,
    safetyLayer,
    recoveryAttentionLayer,
    controlApprovalLayer,
    executableApprovalLayer,
    journalLayer,
  );
};

describe("consumeWorkspaceWake bounded auto-continuation", () => {
  it("normalizes maxAutoContinuations with finite bounds", () => {
    expect(normalizeMaxAutoContinuations(undefined)).toBe(
      DEFAULT_MAX_AUTO_CONTINUATIONS,
    );
    expect(normalizeMaxAutoContinuations(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeMaxAutoContinuations(Number.NaN)).toBe(0);
    expect(normalizeMaxAutoContinuations(-3)).toBe(0);
    expect(normalizeMaxAutoContinuations(9999)).toBe(
      MAX_AUTO_CONTINUATIONS_CEILING,
    );
    expect(normalizeMaxAutoContinuations(2.9)).toBe(2);
  });

  it.effect(
    "auto-continues WorkEpisode on turn_budget_handoff until work completes within budget",
    () =>
      Effect.gen(function* () {
        const admitted: Array<ExecutionId> = [];
        const layer = makeTestLayer(
          [
            turnBudgetHandoffSettlement(),
            turnBudgetHandoffSettlement(),
            {
              _tag: "Completed",
              result: { _tag: "CoordinationCompleted" },
            },
          ],
          admitted,
        );

        yield* consumeWorkspaceWake(
          workspaceId,
          { _tag: "WorkSelected" },
          principal,
          undefined,
          undefined,
          { maxAutoContinuations: 5 },
        ).pipe(Effect.provide(layer));

        expect(admitted).toHaveLength(3);
      }),
  );

  it.effect(
    "stops cleanly once maxAutoContinuations is reached without infinite re-admission",
    () =>
      Effect.gen(function* () {
        const admitted: Array<ExecutionId> = [];
        const layer = makeTestLayer([turnBudgetHandoffSettlement()], admitted);

        yield* consumeWorkspaceWake(
          workspaceId,
          { _tag: "WorkSelected" },
          principal,
          undefined,
          undefined,
          { maxAutoContinuations: 2 },
        ).pipe(Effect.provide(layer));

        // 1 initial execution + 2 auto-continuations = 3 executions total.
        expect(admitted).toHaveLength(3);
      }),
  );

  it.effect(
    "does NOT auto-continue on RuntimeSafetyStop or non-handoff interruptions",
    () =>
      Effect.gen(function* () {
        const admitted: Array<ExecutionId> = [];
        const layer = makeTestLayer(
          [
            {
              _tag: "Interrupted",
              result: {
                _tag: "ControlledInterruption",
                reason: "RuntimeSafetyStop",
              },
            },
          ],
          admitted,
        );

        yield* consumeWorkspaceWake(
          workspaceId,
          { _tag: "WorkSelected" },
          principal,
          undefined,
          undefined,
          { maxAutoContinuations: 5 },
        ).pipe(Effect.provide(layer));

        expect(admitted).toHaveLength(1);
      }),
  );
});
