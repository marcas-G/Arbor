import { CommandGateway } from "@arbor/application";
import {
  type Execution,
  ExecutionId,
  type LeaseGeneration,
  type Principal,
  type ProjectId,
  parse,
  type SessionId,
  type WakeReason,
  type WorkId,
  type WorkRevision,
  type WorkspaceId,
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
  TransactionPort,
  TransactionScope,
  WorkerDispatchPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { runExecution } from "../src/execution-runtime.js";
import { preDispatchCheck } from "../src/recovery-drive.js";
import { RuntimeSafetyGateLive } from "../src/runtime-safety.js";

const projectId = "prj_00000000-0000-7000-8000-000000000091" as ProjectId;
const workspaceId = "wsp_00000000-0000-7000-8000-000000000091" as WorkspaceId;
const workId = "wrk_00000000-0000-7000-8000-000000000091" as WorkId;
const sessionId = "ses_00000000-0000-7000-8000-000000000091" as SessionId;
const executionId = parse(ExecutionId)(
  "exe_00000000-0000-7000-8000-000000000091",
);
const principal = "system:execution-scheduler" as Principal;
const wakeReason = { _tag: "Recovery" } as unknown as WakeReason;

const makeExecution = (status: "Active" | "Settled"): Execution => ({
  executionId,
  projectId,
  workspaceId,
  binding: workspaceEpisodeExecution(workspaceId, {
    _tag: "WorkEpisode",
    workId,
    targetWorkRevision: 1 as WorkRevision,
  }),
  sessionId,
  admittedAt: "2026-12-07T00:00:00.000Z",
  stopRequestedAt: null,
  state:
    status === "Active"
      ? { status: "Active", settlement: null }
      : {
          status: "Settled",
          settlement: {
            _tag: "Completed",
            result: { _tag: "TurnBudgetHandoff" } as never,
          },
        },
});

describe("settled execution dispatch & lease-acquisition guards", () => {
  it("preDispatchCheck returns false on a Settled or missing execution even with no lease row", async () => {
    let status: "Active" | "Settled" | "Missing" = "Settled";
    const layer = Layer.mergeAll(
      Layer.succeed(TransactionPort, {
        transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
          Effect.provideService(body, TransactionScope, {
            session: { id: "predispatch-tx" },
          }),
      }),
      Layer.succeed(ExecutionRepository, {
        findById: () =>
          Effect.sync(() =>
            status === "Missing"
              ? Option.none()
              : Option.some(makeExecution(status)),
          ),
        currentLease: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(Clock, {
        now: () => Effect.succeed("2026-12-07T00:00:05.000Z"),
      }),
    );

    const settledResult = await Effect.runPromise(
      preDispatchCheck(executionId).pipe(Effect.provide(layer)),
    );
    expect(settledResult).toBe(false);

    status = "Missing";
    const missingResult = await Effect.runPromise(
      preDispatchCheck(executionId).pipe(Effect.provide(layer)),
    );
    expect(missingResult).toBe(false);

    status = "Active";
    const activeResult = await Effect.runPromise(
      preDispatchCheck(executionId).pipe(Effect.provide(layer)),
    );
    expect(activeResult).toBe(true);
  });

  it("runExecution returns cleanly without dispatching or acquiring a lease if already Settled", async () => {
    let dispatchCalls = 0;
    let leaseAcquireCalls = 0;
    let driveCalls = 0;

    const layer = Layer.mergeAll(
      Layer.succeed(TransactionPort, {
        transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
          Effect.provideService(body, TransactionScope, {
            session: { id: "settled-run-tx" },
          }),
      }),
      Layer.succeed(ExecutionRepository, {
        findById: () => Effect.succeed(Option.some(makeExecution("Settled"))),
      } as never),
      Layer.succeed(ControlApprovalStore, {
        findPendingForExecution: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(ExecutableApprovalStore, {
        findPendingForExecution: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(WorkerDispatchPort, {
        dispatch: () => {
          dispatchCalls += 1;
          return Effect.succeed({
            dispatchId: "dsp_1",
            acceptedAt: "2026-12-07T00:00:00.000Z",
          });
        },
      }),
      Layer.succeed(LeaseService, {
        acquire: () => {
          leaseAcquireCalls += 1;
          return Effect.succeed({
            executionId,
            workerId: "worker:local",
            workerIncarnationId: "inc_1",
            generation: 1 as LeaseGeneration,
            expiresAt: "2026-12-07T00:00:30.000Z",
            updatedAt: "2026-12-07T00:00:00.000Z",
          });
        },
      } as never),
      Layer.succeed(AgentExecutionStateStore, {
        find: () => Effect.succeed(Option.none()),
        upsert: () => Effect.void,
      } as never),
      Layer.succeed(ExecutionDriverPort, {
        drive: () => {
          driveCalls += 1;
          return Effect.succeed({
            _tag: "Completed",
            result: { _tag: "TurnBudgetHandoff" },
          } as never);
        },
      }),
      Layer.succeed(RecoveryAttentionFactStore, {} as never),
      Layer.succeed(DomainEventJournal, {} as never),
      Layer.succeed(IdGenerator, {} as never),
      Layer.succeed(CommandGateway, {} as never),
      Layer.succeed(Clock, {
        now: () => Effect.succeed("2026-12-07T00:00:05.000Z"),
      }),
      RuntimeSafetyGateLive(),
    );

    const outcome = await Effect.runPromise(
      runExecution(executionId, wakeReason, principal).pipe(
        Effect.provide(layer),
      ),
    );
    expect(outcome).toEqual({ _tag: "RecoveryBlocked" });
    expect(dispatchCalls).toBe(0);
    expect(leaseAcquireCalls).toBe(0);
    expect(driveCalls).toBe(0);
  });

  it("claimExecutionLease inside runExecution refuses to acquire a lease when execution settles concurrently before claim transaction", async () => {
    let executionStatus: "Active" | "Settled" = "Active";
    let dispatchCalls = 0;
    let leaseAcquireCalls = 0;
    let stateUpsertCalls = 0;
    let driveCalls = 0;
    let gatewayCalls = 0;

    const layer = Layer.mergeAll(
      Layer.succeed(TransactionPort, {
        transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
          Effect.provideService(body, TransactionScope, {
            session: { id: "race-claim-tx" },
          }),
      }),
      Layer.succeed(ExecutionRepository, {
        findById: () =>
          Effect.sync(() => Option.some(makeExecution(executionStatus))),
      } as never),
      Layer.succeed(ControlApprovalStore, {
        findPendingForExecution: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(ExecutableApprovalStore, {
        findPendingForExecution: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(WorkerDispatchPort, {
        dispatch: () => {
          dispatchCalls += 1;
          return Effect.succeed({
            dispatchId: "dsp_1",
            acceptedAt: "2026-12-07T00:00:00.000Z",
          });
        },
      }),
      Layer.succeed(LeaseService, {
        acquire: () => {
          leaseAcquireCalls += 1;
          return Effect.succeed({
            executionId,
            workerId: "worker:local",
            workerIncarnationId: "inc_1",
            generation: 1 as LeaseGeneration,
            expiresAt: "2026-12-07T00:00:30.000Z",
            updatedAt: "2026-12-07T00:00:00.000Z",
          });
        },
      } as never),
      Layer.succeed(AgentExecutionStateStore, {
        find: () => Effect.succeed(Option.none()),
        upsert: () =>
          Effect.sync(() => {
            stateUpsertCalls += 1;
          }),
      } as never),
      Layer.succeed(ExecutionDriverPort, {
        drive: () => {
          driveCalls += 1;
          return Effect.succeed({
            _tag: "Completed",
            result: { _tag: "TurnBudgetHandoff" },
          } as never);
        },
      }),
      Layer.succeed(RecoveryAttentionFactStore, {} as never),
      Layer.succeed(DomainEventJournal, {} as never),
      Layer.succeed(IdGenerator, {} as never),
      Layer.succeed(CommandGateway, {
        execute: () => {
          gatewayCalls += 1;
          return Effect.succeed({
            resolution: { _tag: "Committed", result: {} },
          } as never);
        },
      } as never),
      Layer.succeed(Clock, {
        now: () => Effect.succeed("2026-12-07T00:00:05.000Z"),
      }),
      RuntimeSafetyGateLive(),
    );

    const outcome = await Effect.runPromise(
      runExecution(
        executionId,
        wakeReason,
        principal,
        undefined,
        undefined,
        async (event) => {
          if (event.boundary === "AH10BeforeLeaseAcquired") {
            // Simulate concurrent winner settling the execution right before claimExecutionLease tx runs.
            executionStatus = "Settled";
          }
        },
      ).pipe(Effect.provide(layer)),
    );

    expect(outcome).toEqual({ _tag: "RecoveryBlocked" });
    expect(dispatchCalls).toBe(1);
    expect(leaseAcquireCalls).toBe(0);
    expect(stateUpsertCalls).toBe(0);
    expect(driveCalls).toBe(0);
    expect(gatewayCalls).toBe(0);
  });
});
