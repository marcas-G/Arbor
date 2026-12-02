import type { WakeReason, WorkId, WorkspaceId } from "@arbor/domain";
import {
  ExecutionRepository,
  ExecutionScheduler,
  type ExecutionSchedulerError,
  RunnableWorkSource,
  type SchedulerDecision,
  type SchedulerTimer,
  SchedulerTimerStore,
  TransactionPort,
  type WorkWait,
  WorkWaitStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";

export interface SchedulableWorkCandidate {
  readonly workId: WorkId;
  readonly priority?: number;
  readonly createdAt?: string;
}

/** BE-P1-05 / Domain 02 §1.2: Deterministic runnable Work comparator
 * `(priority DESC, createdAt ASC, workId ASC)`. */
export const compareRunnableWork = (
  left: SchedulableWorkCandidate,
  right: SchedulableWorkCandidate,
): number => {
  const leftPriority = left.priority ?? 0;
  const rightPriority = right.priority ?? 0;
  if (leftPriority !== rightPriority) {
    return rightPriority - leftPriority;
  }
  const leftCreatedAt = left.createdAt ?? "";
  const rightCreatedAt = right.createdAt ?? "";
  if (leftCreatedAt !== rightCreatedAt) {
    return leftCreatedAt < rightCreatedAt ? -1 : 1;
  }
  return left.workId < right.workId ? -1 : left.workId > right.workId ? 1 : 0;
};

/** Orders runnable Work candidates deterministically by
 * `(priority DESC, createdAt ASC, workId ASC)`. */
export const orderRunnableWorkDeterministically = (
  candidates: ReadonlyArray<WorkId | SchedulableWorkCandidate>,
): ReadonlyArray<WorkId> =>
  [...candidates]
    .map((item) => (typeof item === "string" ? { workId: item } : item))
    .sort(compareRunnableWork)
    .map((item) => item.workId);

/** Selects the next runnable Work deterministically by
 * `(priority DESC, createdAt ASC, workId ASC)` without spawning a DecisionEpisode. */
export const selectDeterministicNextWork = (
  candidates: ReadonlyArray<WorkId | SchedulableWorkCandidate>,
): Option.Option<WorkId> => {
  const ordered = orderRunnableWorkDeterministically(candidates);
  return ordered.length === 0
    ? Option.none()
    : Option.some(ordered[0] as WorkId);
};

const decide = (
  current: Option.Option<WorkId>,
  runnableWork: ReadonlyArray<WorkId | SchedulableWorkCandidate>,
  hasWait: boolean,
): SchedulerDecision => {
  const ordered = orderRunnableWorkDeterministically(runnableWork);
  const count = ordered.length;
  if (Option.isSome(current) && !hasWait) {
    return { _tag: "AdmitWork", workId: current.value };
  }
  if (count === 0) {
    return { _tag: "Idle" };
  }
  if (count === 1) {
    return { _tag: "SelectCurrentWork", workId: ordered[0] as WorkId };
  }
  return { _tag: "RequestWorkSelection", candidateWorkIds: ordered };
};

export const ExecutionSchedulerLive: Layer.Layer<
  ExecutionScheduler,
  never,
  | ExecutionRepository
  | RunnableWorkSource
  | WorkWaitStore
  | SchedulerTimerStore
  | TransactionPort
> = Layer.effect(
  ExecutionScheduler,
  Effect.gen(function* () {
    const repository = yield* ExecutionRepository;
    const runnable = yield* RunnableWorkSource;
    const waits = yield* WorkWaitStore;
    const timers = yield* SchedulerTimerStore;
    const tx = yield* TransactionPort;

    const reevaluate = (
      workspaceId: WorkspaceId,
      _wakeReason: WakeReason,
    ): Effect.Effect<SchedulerDecision, ExecutionSchedulerError> =>
      tx
        .transact(
          Effect.gen(function* () {
            const active =
              yield* repository.findActiveMainByWorkspace(workspaceId);
            if (Option.isSome(active)) {
              return {
                _tag: "Noop",
                reason: "ActiveMainExecution",
              } as SchedulerDecision;
            }
            const classified = yield* runnable.classify(workspaceId);
            const hasWait = Option.isSome(classified.current)
              ? Option.isSome(yield* waits.findByWork(classified.current.value))
              : false;
            const candidates =
              "candidates" in classified &&
              Array.isArray(
                (
                  classified as {
                    readonly candidates?: ReadonlyArray<SchedulableWorkCandidate>;
                  }
                ).candidates,
              )
                ? (
                    classified as {
                      readonly candidates: ReadonlyArray<SchedulableWorkCandidate>;
                    }
                  ).candidates
                : classified.runnable;
            return decide(classified.current, candidates, hasWait);
          }),
        )
        .pipe(
          Effect.mapError(
            (cause): ExecutionSchedulerError => ({
              _tag: "ExecutionSchedulerError",
              cause,
            }),
          ),
        );

    return ExecutionScheduler.of({
      reevaluate,
      registerWorkWait: (wait: WorkWait) => waits.upsert(wait),
      clearWorkWait: (workId) => waits.clear(workId),
      scheduleTimer: (timer: SchedulerTimer) => timers.schedule(timer),
      dueTimers: (now) => timers.due(now),
    });
  }),
);

export const RunnableWorkSourceStubLive: Layer.Layer<RunnableWorkSource> =
  Layer.succeed(RunnableWorkSource, {
    classify: (_workspaceId: WorkspaceId) =>
      Effect.succeed({ current: Option.none(), runnable: [] }),
  });
