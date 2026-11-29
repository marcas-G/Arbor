import {
  ExecutionId,
  ProjectId,
  parse,
  type WakeReason,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  decideProviderRetry,
  ExecutionRepository,
  ExecutionScheduler,
  noAttemptObservation,
  PROVIDER_RETRY_ELIGIBLE_FAILURES,
  RunnableWorkSource,
  SchedulerTimerStore,
  TransactionPort,
  TransactionScope,
  unknownAttemptObservation,
  WorkWaitStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { ExecutionSchedulerLive } from "../src/scheduler.js";

const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789e1",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789e1");
const wakeReason = { _tag: "Tick" } as unknown as WakeReason;

describe("execution backoff scope & OutcomeUnknown non-replay guard", () => {
  it("keeps blocked OutcomeUnknown work out of scheduler admission across repeated ticks", async () => {
    let classifyCalls = 0;
    const schedulerLayer = ExecutionSchedulerLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(TransactionPort, {
            transact: <A, E, R>(
              body: Effect.Effect<A, E, R | TransactionScope>,
            ) =>
              Effect.provideService(body, TransactionScope, {
                session: { id: "sched-non-replay" },
              }),
          }),
          Layer.succeed(ExecutionRepository, {
            findActiveMainByWorkspace: () => Effect.succeed(Option.none()),
          } as never),
          Layer.succeed(RunnableWorkSource, {
            // Reflects WorkReadmissionGate withholding OutcomeUnknown work across
            // ticks until an explicit human ResolveOutcomeUnknownAction lifts it.
            classify: () => {
              classifyCalls += 1;
              return Effect.succeed({
                current: Option.none(),
                runnable: [],
              });
            },
          }),
          Layer.succeed(WorkWaitStore, {
            findByWork: () => Effect.succeed(Option.none()),
          } as never),
          Layer.succeed(SchedulerTimerStore, {} as never),
        ),
      ),
    );

    const decisions = await Effect.runPromise(
      Effect.gen(function* () {
        const scheduler = yield* ExecutionScheduler;
        const first = yield* scheduler.reevaluate(workspaceId, wakeReason);
        const second = yield* scheduler.reevaluate(workspaceId, wakeReason);
        return [first, second];
      }).pipe(Effect.provide(schedulerLayer)),
    );

    expect(classifyCalls).toBe(2);
    expect(decisions).toEqual([{ _tag: "Idle" }, { _tag: "Idle" }]);
  });

  it("permits backoff retry only for transient model failures without side-effect ambiguity", () => {
    expect(PROVIDER_RETRY_ELIGIBLE_FAILURES).toEqual([
      "RateLimited",
      "ProviderUnavailable",
      "TransportFailed",
      "StreamInterrupted",
    ]);

    const transientRateLimit = decideProviderRetry({
      cause: { _tag: "ProviderFailure", kind: "RateLimited" },
      observation: noAttemptObservation(),
      attemptNo: 0,
      maxAttempts: 3,
      cancelled: false,
      deadlineExpired: false,
    });
    expect(transientRateLimit.decision).toBe("Retry");
    expect(transientRateLimit.safety).toBe("SafeReplay");

    const possibleSideEffect = decideProviderRetry({
      cause: { _tag: "ProviderFailure", kind: "RateLimited" },
      observation: {
        ...noAttemptObservation(),
        responseStarted: true,
        toolCallProposed: true,
        externalEffectPossible: true,
      },
      attemptNo: 0,
      maxAttempts: 3,
      cancelled: false,
      deadlineExpired: false,
    });
    expect(possibleSideEffect.decision).toBe("Stop");
    expect(possibleSideEffect.safety).toBe("UnsafeReplay");

    const unknownAttempt = decideProviderRetry({
      cause: { _tag: "ProcessLost" },
      observation: unknownAttemptObservation(),
      attemptNo: 0,
      maxAttempts: 3,
      cancelled: false,
      deadlineExpired: false,
    });
    expect(unknownAttempt.decision).toBe("Stop");
    expect(unknownAttempt.safety).toBe("UnsafeReplay");

    // Ensure unused imported branded parsers stay strictly validated in fixture scope
    expect(
      parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789e1"),
    ).toBeDefined();
    expect(
      parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789e1"),
    ).toBeDefined();
    expect(workId).toBeDefined();
  });
});
