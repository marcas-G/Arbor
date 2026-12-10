import { CommandGateway } from "@arbor/application";
import {
  type Execution,
  ExecutionId,
  type ExecutionSettlement,
  type LeaseGeneration,
  type Principal,
  ProjectId,
  parse,
  SessionId,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import {
  AgentExecutionStateStore,
  Clock,
  ControlApprovalStore,
  DomainEventJournal,
  ExecutableApprovalStore,
  ExecutionDriverPort,
  ExecutionRepository,
  IdGenerator,
  LeaseService,
  RecoveryAttentionFactStore,
  RuntimeSafetyGate,
  TransactionPort,
  TransactionScope,
  WorkerDispatchPort,
} from "@arbor/ports";
import { Effect, Exit, Layer, Option } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_EXECUTION_LEASE_GENERATIONS,
  runExecution,
} from "../src/execution-runtime.js";

const id = "018f2b3c-4d5e-7abc-8def-0123456789e5";
const projectId = parse(ProjectId)(`prj_${id}`);
const workspaceId = parse(WorkspaceId)(`ws_${id}`);
const executionId = parse(ExecutionId)(`exe_${id}`);
const sessionId = parse(SessionId)(`ses_${id}`);
const principal = "user:human" as Principal;
const now = "2026-12-06T00:00:00.000Z";

const execution: Execution = {
  projectId,
  workspaceId,
  executionId,
  sessionId,
  admittedAt: now,
  binding: workspaceEpisodeExecution(workspaceId, {
    _tag: "ConversationResponseEpisode",
    messageId: "msg_018f2b3c-4d5e-7abc-8def-0123456789e5" as never,
    responseJobRevision: 0,
  }),
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
};

const runWithLeaseGeneration = async (
  generation: number,
  maxLeaseGenerations?: number,
) => {
  const driveMock = vi.fn(() =>
    Effect.succeed({
      _tag: "Completed" as const,
      result: {
        _tag: "ConversationResponseProduced" as const,
        messageId: "msg_018f2b3c-4d5e-7abc-8def-0123456789e5" as never,
      },
    } satisfies ExecutionSettlement),
  );
  const settledPayloads: Array<{
    readonly executionId: ExecutionId;
    readonly settlement: ExecutionSettlement;
    readonly expectedFencingGeneration: LeaseGeneration;
  }> = [];
  const releasedLeases: Array<{
    readonly executionId: ExecutionId;
    readonly generation: LeaseGeneration;
  }> = [];

  const layer = Layer.mergeAll(
    Layer.succeed(TransactionPort, {
      transact: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.provideService(
          effect,
          TransactionScope,
          {} as never,
        ) as Effect.Effect<A, E, Exclude<R, TransactionScope>>,
    } as never),
    Layer.succeed(ExecutionRepository, {
      findById: () => Effect.succeed(Option.some(execution)),
    } as never),
    Layer.succeed(AgentExecutionStateStore, {
      find: () => Effect.succeed(Option.none()),
      upsert: () => Effect.void,
    } as never),
    Layer.succeed(LeaseService, {
      acquire: () =>
        Effect.succeed({
          executionId,
          workerId: "worker:test",
          workerIncarnationId: "inc:test",
          generation: generation as LeaseGeneration,
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      renew: () =>
        Effect.succeed({
          executionId,
          workerId: "worker:test",
          workerIncarnationId: "inc:test",
          generation: generation as LeaseGeneration,
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      release: (
        releasedExecutionId: ExecutionId,
        _workerId: string,
        _incarnationId: string,
        releasedGeneration: LeaseGeneration,
      ) => {
        releasedLeases.push({
          executionId: releasedExecutionId,
          generation: releasedGeneration,
        });
        return Effect.void;
      },
    } as never),
    Layer.succeed(WorkerDispatchPort, {
      dispatch: () => Effect.void,
    } as never),
    Layer.succeed(ExecutionDriverPort, {
      drive: driveMock,
    } as never),
    Layer.succeed(RuntimeSafetyGate, {
      admit: () => Effect.succeed({ _tag: "Allow" as const }),
    } as never),
    Layer.succeed(RecoveryAttentionFactStore, {} as never),
    Layer.succeed(CommandGateway, {
      execute: (envelope: {
        readonly commandType: string;
        readonly payload: {
          readonly executionId: ExecutionId;
          readonly settlement: ExecutionSettlement;
          readonly expectedFencingGeneration: LeaseGeneration;
        };
      }) => {
        if (envelope.commandType === "SettleExecution") {
          settledPayloads.push(envelope.payload);
        }
        return Effect.succeed({
          resolution: { _tag: "Committed" as const, result: {} },
        });
      },
    } as never),
    Layer.succeed(Clock, {
      now: () => Effect.succeed(now),
    } as never),
    Layer.succeed(ControlApprovalStore, {
      findPendingForExecution: () => Effect.succeed(Option.none()),
    } as never),
    Layer.succeed(ExecutableApprovalStore, {
      findPendingForExecution: () => Effect.succeed(Option.none()),
    } as never),
    Layer.succeed(DomainEventJournal, {} as never),
    Layer.succeed(IdGenerator, {} as never),
  );

  const outcome = await Effect.runPromise(
    runExecution(
      executionId,
      { _tag: "Recovery" },
      principal,
      undefined,
      undefined,
      undefined,
      maxLeaseGenerations === undefined ? undefined : { maxLeaseGenerations },
    ).pipe(Effect.provide(layer)),
  );

  return { outcome, driveMock, settledPayloads, releasedLeases };
};

describe("runExecution anti-zombie lease generation ceiling", () => {
  it("exports DEFAULT_MAX_EXECUTION_LEASE_GENERATIONS = 12", () => {
    expect(DEFAULT_MAX_EXECUTION_LEASE_GENERATIONS).toBe(12);
  });

  it("deterministically settles as Failed and releases lease without driving when generation exceeds default ceiling", async () => {
    const { outcome, driveMock, settledPayloads, releasedLeases } =
      await runWithLeaseGeneration(DEFAULT_MAX_EXECUTION_LEASE_GENERATIONS + 1);

    expect(driveMock).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      _tag: "Failed",
      failure: {
        _tag: "ExecutionFailure",
        reason:
          "ExecutionLeaseTakeoverLimitExceeded: lease generation 13 exceeded ceiling 12 without settling",
      },
    });
    expect(settledPayloads).toEqual([
      {
        executionId,
        settlement: outcome,
        expectedFencingGeneration: 13,
      },
    ]);
    expect(releasedLeases).toEqual([{ executionId, generation: 13 }]);
  });

  it("supports configuring maxLeaseGenerations and drives normally at or below ceiling", async () => {
    const atCeiling = await runWithLeaseGeneration(3, 3);
    expect(atCeiling.driveMock).toHaveBeenCalledTimes(1);
    expect(atCeiling.outcome).toEqual({
      _tag: "Completed",
      result: {
        _tag: "ConversationResponseProduced",
        messageId: "msg_018f2b3c-4d5e-7abc-8def-0123456789e5",
      },
    });

    const overCeiling = await runWithLeaseGeneration(4, 3);
    expect(overCeiling.driveMock).not.toHaveBeenCalled();
    expect(overCeiling.outcome).toEqual({
      _tag: "Failed",
      failure: {
        _tag: "ExecutionFailure",
        reason:
          "ExecutionLeaseTakeoverLimitExceeded: lease generation 4 exceeded ceiling 3 without settling",
      },
    });
    expect(overCeiling.releasedLeases).toEqual([
      { executionId, generation: 4 },
    ]);
  });

  it("releases acquired lease cleanly via onExit when driveWithLease exits with a Defect", async () => {
    const releasedLeases: Array<{
      readonly executionId: ExecutionId;
      readonly generation: LeaseGeneration;
    }> = [];
    const layer = Layer.mergeAll(
      Layer.succeed(TransactionPort, {
        transact: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(
            effect,
            TransactionScope,
            {} as never,
          ) as Effect.Effect<A, E, Exclude<R, TransactionScope>>,
      } as never),
      Layer.succeed(ExecutionRepository, {
        findById: () => Effect.succeed(Option.some(execution)),
      } as never),
      Layer.succeed(AgentExecutionStateStore, {
        find: () => Effect.succeed(Option.none()),
        upsert: () => Effect.void,
      } as never),
      Layer.succeed(LeaseService, {
        acquire: () =>
          Effect.succeed({
            executionId,
            workerId: "worker:test",
            workerIncarnationId: "inc:test",
            generation: 1 as LeaseGeneration,
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
        renew: () =>
          Effect.succeed({
            executionId,
            workerId: "worker:test",
            workerIncarnationId: "inc:test",
            generation: 1 as LeaseGeneration,
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
        release: (
          releasedExecutionId: ExecutionId,
          _workerId: string,
          _incarnationId: string,
          releasedGeneration: LeaseGeneration,
        ) => {
          releasedLeases.push({
            executionId: releasedExecutionId,
            generation: releasedGeneration,
          });
          return Effect.void;
        },
      } as never),
      Layer.succeed(WorkerDispatchPort, {
        dispatch: () => Effect.void,
      } as never),
      Layer.succeed(ExecutionDriverPort, {
        drive: () => Effect.die(new Error("simulated-driver-defect")),
      } as never),
      Layer.succeed(RuntimeSafetyGate, {
        admit: () => Effect.succeed({ _tag: "Allow" as const }),
        evictExecution: () => Effect.void,
      } as never),
      Layer.succeed(RecoveryAttentionFactStore, {} as never),
      Layer.succeed(CommandGateway, {} as never),
      Layer.succeed(Clock, {
        now: () => Effect.succeed(now),
      } as never),
      Layer.succeed(ControlApprovalStore, {
        findPendingForExecution: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(ExecutableApprovalStore, {
        findPendingForExecution: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(DomainEventJournal, {} as never),
      Layer.succeed(IdGenerator, {} as never),
    );

    const exit = await Effect.runPromiseExit(
      runExecution(executionId, { _tag: "Recovery" }, principal).pipe(
        Effect.provide(layer),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(releasedLeases).toEqual([{ executionId, generation: 1 }]);
  });
});
