import type { ExecutionId, Principal, WorkspaceId } from "@arbor/domain";
import {
  Clock,
  ExecutionRepository,
  ExecutionScheduler,
  type SchedulerTimer,
  SchedulerTimerStore,
  TransactionPort,
  WorkRepository,
  type WorkWait,
  WorkWaitStore,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SubmittedDecisionRecoveryQualificationProbe } from "./recovery.js";
import { runRecovery } from "./recovery.js";

const hasSatisfiedTimeReached = (wait: WorkWait, nowMs: number): boolean =>
  wait.waitSpec.conditions.some((condition) => {
    if (condition._tag !== "TimeReached") return false;
    const instantMs = Date.parse(condition.instant);
    return Number.isFinite(instantMs) && instantMs <= nowMs;
  });

/** P9 `03` §3 (B-9) / P2 `05` §6: fire due timers — clear the timer row and
 * any satisfied TimeReached `work_waits` row in the SAME transaction as the
 * fire decision, then drive `reevaluate` for each owning Workspace (existing
 * TimeReached condition semantics, DID §8.16). Wake delivery is at-least-once;
 * re-delivery re-runs reevaluate, idempotent given current canonical state. No
 * Worker in-memory timer is authoritative. */
export const fireDueTimers: Effect.Effect<
  ReadonlyArray<SchedulerTimer>,
  unknown,
  TransactionPort | SchedulerTimerStore | ExecutionScheduler | Clock
> = Effect.gen(function* () {
  const tx = yield* TransactionPort;
  const timers = yield* SchedulerTimerStore;
  const waits = yield* Effect.serviceOption(WorkWaitStore);
  const works = yield* Effect.serviceOption(WorkRepository);
  const clock = yield* Clock;
  const now = yield* clock.now();
  const nowMs = Date.parse(now);
  const { due, wokenWorkspaces } = yield* tx.transact(
    Effect.gen(function* () {
      const due = yield* timers.due(now);
      const workspaces = new Set<WorkspaceId>();
      for (const timer of due) {
        yield* timers.cancel(timer.timerId);
        workspaces.add(timer.workspaceId);
      }
      if (Option.isSome(waits) && Number.isFinite(nowMs)) {
        const activeWaits = yield* waits.value.listActive();
        for (const wait of activeWaits) {
          if (!hasSatisfiedTimeReached(wait, nowMs)) {
            continue;
          }
          yield* waits.value.clear(wait.workId);
          if (Option.isSome(works)) {
            const work = yield* works.value.findById(wait.workId);
            if (Option.isSome(work)) {
              workspaces.add(work.value.workspaceId);
            }
          }
        }
      }
      return { due, wokenWorkspaces: [...workspaces] };
    }),
  );
  if (wokenWorkspaces.length > 0) {
    // Point-of-use resolution: a pass with no due timers/waits touches no
    // scheduler — the wake drive runs only when something fired.
    const scheduler = yield* ExecutionScheduler;
    for (const workspaceId of wokenWorkspaces) {
      yield* scheduler.reevaluate(workspaceId, { _tag: "Recovery" });
    }
  }
  return due;
});

const fullRecoveryPass = (
  principal: Principal,
  qualificationProbe?: SubmittedDecisionRecoveryQualificationProbe,
) =>
  Effect.gen(function* () {
    const recovery = yield* runRecovery(principal, qualificationProbe);
    const firedTimers = yield* fireDueTimers;
    return { recovery, firedTimers };
  });

/** T1 (P9 `03` §2): startup full recovery — the nine-step pass plus the
 * durable-timer re-drive, exactly once per daemon startup, before any new
 * dispatch or admission; idempotent re-entry on crash-during-T1 restart. */
export const startupRecovery = fullRecoveryPass;

/** T2/T3 (P9 `03` §2): periodic + event-triggered sweeps — the same
 * nine-step pass as T1, coalesced; single-flight is the caller's
 * discipline (P2 `05` §8). */
export const sweepRecovery = fullRecoveryPass;

/** T4 (GQ3 prohibition): the targeted pre-dispatch check — the
 * lease-fence predicate ONLY, never the nine-step recovery. A live,
 * unexpired lease for the execution skips the dispatch; an expired lease
 * is lazily invalidated at acquisition (P2 `06` §3), so the dispatch may
 * proceed. Zero side effects: a single-predicate read. */
export const preDispatchCheck = (
  executionId: ExecutionId,
): Effect.Effect<
  boolean,
  unknown,
  ExecutionRepository | TransactionPort | Clock
> =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const repository = yield* ExecutionRepository;
    const clock = yield* Clock;
    const now = yield* clock.now();
    return yield* tx.transact(
      Effect.gen(function* () {
        const execution = yield* repository.findById(executionId);
        if (
          Option.isNone(execution) ||
          execution.value.state.status !== "Active"
        ) {
          return false;
        }
        const lease = yield* repository.currentLease(executionId);
        if (Option.isNone(lease)) {
          return true;
        }
        return Date.parse(lease.value.expiresAt) <= Date.parse(now);
      }),
    );
  });

/** The GQ3-frozen trigger surface (P9 `01` §3 / `03` §2). */
export const recoveryPass = {
  startup: startupRecovery,
  sweep: sweepRecovery,
  preDispatchCheck,
} as const;
