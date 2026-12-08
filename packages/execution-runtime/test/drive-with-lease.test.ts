import {
  type AgentExecutionState,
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
  type ExecutionDriverPortService,
  ExecutionRepository,
  type LeaseRecord,
  LeaseService,
  type ProviderCancellationSignal,
  RuntimeSafetyGate,
  TransactionPort,
} from "@arbor/ports";
import { Deferred, Effect, Fiber, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { driveWithLease } from "../src/execution/drive-with-lease.js";
import {
  RuntimeSafetyGateLive,
  trackedExecutionSafetyStateCount,
} from "../src/runtime-safety.js";

const projectId = "prj_00000000-0000-7000-8000-000000000021" as ProjectId;
const workspaceId = "wsp_00000000-0000-7000-8000-000000000021" as WorkspaceId;
const workId = "wrk_00000000-0000-7000-8000-000000000021" as WorkId;
const sessionId = "ses_00000000-0000-7000-8000-000000000021" as SessionId;
const executionId = parse(ExecutionId)(
  "exe_00000000-0000-7000-8000-000000000021",
);
const principal = "system:execution-scheduler" as Principal;
const wakeReason = { _tag: "Tick" } as unknown as WakeReason;

const executionRecord: Execution = {
  executionId,
  projectId,
  workspaceId,
  binding: workspaceEpisodeExecution(workspaceId, {
    _tag: "WorkEpisode",
    workId,
    targetWorkRevision: 1 as WorkRevision,
  }),
  sessionId,
  admittedAt: "2026-12-06T00:00:00.000Z",
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
};

const agentExecutionState: AgentExecutionState = {
  executionId,
  episode: {
    _tag: "WorkEpisode",
    workId,
    targetWorkRevision: 1 as WorkRevision,
  },
  wakeReason,
  currentMode: null,
  activeSkillRefs: [],
  turnNo: 0,
  recentDirectiveRefs: [],
  recentActionFingerprints: [],
  updatedAt: "2026-12-06T00:00:00.000Z",
};

const leaseRecord: LeaseRecord = {
  executionId,
  workerId: "worker:local",
  workerIncarnationId: "inc_1",
  generation: 0 as LeaseGeneration,
  expiresAt: "2026-12-06T00:00:30.000Z",
  updatedAt: "2026-12-06T00:00:00.000Z",
};

const makeBaseLayers = (renewFail: boolean) =>
  Layer.mergeAll(
    Layer.succeed(TransactionPort, {
      transact: (effect) => effect as never,
    }),
    Layer.succeed(ExecutionRepository, {
      findById: () => Effect.succeed(Option.some(executionRecord)),
    } as never),
    Layer.succeed(LeaseService, {
      acquire: () => Effect.succeed(leaseRecord),
      renew: () =>
        renewFail
          ? Effect.fail({
              _tag: "LeaseFencingRejected" as const,
              executionId,
              generation: leaseRecord.generation,
            })
          : Effect.succeed(leaseRecord),
      release: () => Effect.succeed(true),
      invalidateExpired: () => Effect.succeed(0),
    }),
    RuntimeSafetyGateLive(),
  );

describe("driveWithLease cancellation & safety eviction (R5.3 + R2.4b)", () => {
  it("aborts cancellationSignal immediately on LeaseLost and evicts safety state", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const safety = yield* RuntimeSafetyGate;
        let capturedSignal: ProviderCancellationSignal | undefined;
        let abortObserved = false;

        const driver: ExecutionDriverPortService = {
          drive: (input) =>
            Effect.gen(function* () {
              capturedSignal = input.cancellationSignal;
              capturedSignal?.addEventListener("abort", () => {
                abortObserved = true;
              });
              yield* input.safetyGate.admitActivity(executionId, {
                _tag: "ProviderTurn",
                fingerprint: "turn-1",
              });
              expect(trackedExecutionSafetyStateCount(safety)).toBe(1);
              return yield* Effect.never;
            }),
        };

        const failure = yield* Effect.flip(
          driveWithLease(
            executionRecord,
            executionId,
            agentExecutionState,
            wakeReason,
            principal,
            leaseRecord,
            driver,
            safety,
            5,
          ),
        );

        expect(failure._tag).toBe("LeaseLost");
        expect(capturedSignal?.aborted).toBe(true);
        expect(abortObserved).toBe(true);
        expect(trackedExecutionSafetyStateCount(safety)).toBe(0);
      }).pipe(Effect.provide(makeBaseLayers(true))),
    );
  });

  it("aborts cancellationSignal when outer fiber is interrupted and evicts safety state", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const safety = yield* RuntimeSafetyGate;
        const driveStarted = yield* Deferred.make<void>();
        let capturedSignal: ProviderCancellationSignal | undefined;
        let abortObserved = false;

        const driver: ExecutionDriverPortService = {
          drive: (input) =>
            Effect.gen(function* () {
              capturedSignal = input.cancellationSignal;
              capturedSignal?.addEventListener("abort", () => {
                abortObserved = true;
              });
              yield* input.safetyGate.admitActivity(executionId, {
                _tag: "ProviderTurn",
                fingerprint: "turn-interrupt",
              });
              yield* Deferred.succeed(driveStarted, undefined);
              return yield* Effect.never;
            }),
        };

        const fiber = yield* Effect.forkChild(
          driveWithLease(
            executionRecord,
            executionId,
            agentExecutionState,
            wakeReason,
            principal,
            leaseRecord,
            driver,
            safety,
            5_000,
          ),
        );

        yield* Deferred.await(driveStarted);
        expect(trackedExecutionSafetyStateCount(safety)).toBe(1);

        yield* Fiber.interrupt(fiber);

        expect(capturedSignal?.aborted).toBe(true);
        expect(abortObserved).toBe(true);
        expect(trackedExecutionSafetyStateCount(safety)).toBe(0);
      }).pipe(Effect.provide(makeBaseLayers(false))),
    );
  });

  it("evicts safety state on terminal settlement without aborting cancellationSignal, and preserves state on ApprovalRequired", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const safety = yield* RuntimeSafetyGate;
        let capturedSignal: ProviderCancellationSignal | undefined;

        const approvalDriver: ExecutionDriverPortService = {
          drive: (input) =>
            Effect.gen(function* () {
              capturedSignal = input.cancellationSignal;
              yield* input.safetyGate.admitActivity(executionId, {
                _tag: "ToolInvocation",
                fingerprint: "shell:approval",
              });
              return {
                _tag: "ApprovalRequired" as const,
                approvalId: "apr_1",
                revision: 1,
              };
            }),
        };

        const approvalOutcome = yield* driveWithLease(
          executionRecord,
          executionId,
          agentExecutionState,
          wakeReason,
          principal,
          leaseRecord,
          approvalDriver,
          safety,
          5_000,
        );
        expect(approvalOutcome._tag).toBe("ApprovalRequired");
        expect(capturedSignal?.aborted).toBe(false);
        expect(trackedExecutionSafetyStateCount(safety)).toBe(1);

        const completedDriver: ExecutionDriverPortService = {
          drive: (input) =>
            Effect.gen(function* () {
              capturedSignal = input.cancellationSignal;
              yield* input.safetyGate.admitActivity(executionId, {
                _tag: "ProviderTurn",
                fingerprint: "turn-done",
              });
              return {
                _tag: "Completed" as const,
                result: { _tag: "TurnBudgetHandoff" as const },
              } as never;
            }),
        };

        const settledOutcome = yield* driveWithLease(
          executionRecord,
          executionId,
          agentExecutionState,
          wakeReason,
          principal,
          leaseRecord,
          completedDriver,
          safety,
          5_000,
        );
        expect(settledOutcome._tag).toBe("Completed");
        expect(capturedSignal?.aborted).toBe(false);
        expect(trackedExecutionSafetyStateCount(safety)).toBe(0);
      }).pipe(Effect.provide(makeBaseLayers(false))),
    );
  });
});
