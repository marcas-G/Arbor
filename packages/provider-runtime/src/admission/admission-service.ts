import {
  ProviderAdmission,
  type ProviderAdmissionAcquireInput,
  type ProviderAdmissionError,
  type ProviderAdmissionOutcome,
  type ProviderAdmissionPermit,
  type ProviderAdmissionQueueStatus,
  type ProviderAdmissionService,
  type ProviderAdmissionSnapshot,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import {
  type AimdAcquireReceipt,
  type DeploymentAimdController,
  makeDeploymentAimdController,
} from "./aimd-controller.js";
import {
  type FairPriorityQueue,
  makeFairPriorityQueue,
} from "./fair-priority-queue.js";

const DEFAULT_QUEUE_WAIT_TIMEOUT_MS = 180_000;
const DEFAULT_MIN_LIMIT = 1;
const DEFAULT_MAX_LIMIT = 24;
const DEFAULT_REMOTE_INITIAL_LIMIT = 4;

export interface AdaptiveProviderAdmissionOptions {
  readonly minLimit?: number | undefined;
  readonly maxLimit?: number | undefined;
  readonly remoteInitialLimit?: number | undefined;
  readonly localInitialLimit?: number | undefined;
  readonly defaultQueueWaitTimeoutMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

interface QueuedWaiter {
  readonly isSettled: () => boolean;
  readonly grant: (receipt: AimdAcquireReceipt, grantedAtMs: number) => void;
  readonly notifyPosition: (status: ProviderAdmissionQueueStatus) => void;
}

interface TimerHandle {
  readonly unref?: () => void;
}

interface TimerGlobals {
  readonly setTimeout: (cb: () => void, ms: number) => TimerHandle;
  readonly clearTimeout: (handle: TimerHandle) => void;
}

const timerGlobals = globalThis as unknown as TimerGlobals;

interface DeploymentBucket {
  readonly controller: DeploymentAimdController;
  readonly queue: FairPriorityQueue<QueuedWaiter>;
  pauseTimer: TimerHandle | null;
}

const ENDPOINT_HOST_RE =
  /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?(\[[^\]]+\]|[^/:?#]+)/i;

export const isLoopbackEndpointUrl = (
  endpoint: string | undefined,
): boolean => {
  if (endpoint === undefined || endpoint.trim().length === 0) {
    return false;
  }
  const match = ENDPOINT_HOST_RE.exec(endpoint.trim());
  if (match === null) return false;
  const host = (match[1] ?? "").toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host.startsWith("127.") ||
    host.endsWith(".localhost")
  );
};

export const makeAdaptiveProviderAdmission = (
  options: AdaptiveProviderAdmissionOptions = {},
): ProviderAdmissionService => {
  const clock = options.nowMs ?? (() => Date.now());
  const defaultQueueWaitTimeoutMs =
    options.defaultQueueWaitTimeoutMs ?? DEFAULT_QUEUE_WAIT_TIMEOUT_MS;
  const buckets = new Map<string, DeploymentBucket>();

  const getOrCreateBucket = (
    deploymentKey: string,
    isLocalEndpoint: boolean | undefined,
  ): DeploymentBucket => {
    const existing = buckets.get(deploymentKey);
    if (existing !== undefined) return existing;
    const created: DeploymentBucket = {
      controller: makeDeploymentAimdController({
        deploymentKey,
        isLocalEndpoint,
        minLimit: options.minLimit,
        maxLimit: options.maxLimit,
        remoteInitialLimit: options.remoteInitialLimit,
        localInitialLimit: options.localInitialLimit,
        nowMs: clock,
      }),
      queue: makeFairPriorityQueue<QueuedWaiter>(),
      pauseTimer: null,
    };
    buckets.set(deploymentKey, created);
    return created;
  };

  const clearPauseTimer = (bucket: DeploymentBucket): void => {
    if (bucket.pauseTimer !== null) {
      timerGlobals.clearTimeout(bucket.pauseTimer);
      bucket.pauseTimer = null;
    }
  };

  const notifyWaiterPositions = (
    bucket: DeploymentBucket,
    now: number,
  ): void => {
    const queueDepth = bucket.queue.size();
    if (queueDepth === 0) return;
    const snap = bucket.controller.snapshot(queueDepth, now);
    for (const entry of bucket.queue.entries()) {
      if (entry.id.isSettled()) continue;
      const position = bucket.queue.positionOf(
        (candidate) => candidate.id === entry.id,
        now,
      );
      if (position > 0) {
        entry.id.notifyPosition({
          position,
          queueDepth,
          inFlight: snap.inFlight,
          limit: snap.limit,
        });
      }
    }
  };

  const makePermit = (
    deploymentKey: string,
    bucket: DeploymentBucket,
    receipt: AimdAcquireReceipt,
    waitedMs: number,
  ): ProviderAdmissionPermit => {
    let released = false;
    return {
      deploymentKey,
      waitedMs,
      inFlightAtAcquire: receipt.inFlightAtAcquire,
      limitAtAcquire: receipt.limitAtAcquire,
      noteHealthyActivity: () => {
        if (!released) {
          bucket.controller.onHealthyActivity(clock());
        }
      },
      release: (outcome: ProviderAdmissionOutcome) => {
        if (released) return;
        released = true;
        bucket.controller.onRelease(
          outcome,
          receipt.inFlightAtAcquire,
          clock(),
        );
        drainBucket(deploymentKey, bucket);
      },
    };
  };

  const schedulePauseDrain = (
    deploymentKey: string,
    bucket: DeploymentBucket,
    now: number,
  ): void => {
    const nextAt = bucket.controller.nextDispatchAtMs(now);
    if (nextAt === null) {
      clearPauseTimer(bucket);
      return;
    }
    clearPauseTimer(bucket);
    const delayMs = Math.max(1, nextAt - now);
    const timer = timerGlobals.setTimeout(() => {
      bucket.pauseTimer = null;
      drainBucket(deploymentKey, bucket);
    }, delayMs);
    timer.unref?.();
    bucket.pauseTimer = timer;
  };

  const drainBucket = (
    deploymentKey: string,
    bucket: DeploymentBucket,
  ): void => {
    const now = clock();
    let dispatchedAny = false;
    while (bucket.queue.size() > 0 && bucket.controller.canDispatch(now)) {
      const next = bucket.queue.dequeue(now);
      if (next === undefined) break;
      if (next.id.isSettled()) continue;
      const receipt = bucket.controller.onAcquire(now);
      next.id.grant(receipt, now);
      dispatchedAny = true;
    }

    if (bucket.queue.size() > 0) {
      schedulePauseDrain(deploymentKey, bucket, now);
      if (dispatchedAny) {
        notifyWaiterPositions(bucket, now);
      }
    } else {
      clearPauseTimer(bucket);
    }
  };

  const acquireWithRestore = (
    input: ProviderAdmissionAcquireInput,
    restore: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>,
  ): Effect.Effect<ProviderAdmissionPermit, ProviderAdmissionError> =>
    Effect.gen(function* () {
      if (input.cancellationSignal?.aborted === true) {
        return yield* Effect.fail<ProviderAdmissionError>({
          _tag: "ProviderAdmissionCancelled",
          waitedMs: 0,
        });
      }

      const bucket = getOrCreateBucket(
        input.deploymentKey,
        input.isLocalEndpoint,
      );
      const now = clock();
      if (bucket.queue.size() === 0 && bucket.controller.canDispatch(now)) {
        const receipt = bucket.controller.onAcquire(now);
        return makePermit(input.deploymentKey, bucket, receipt, 0);
      }

      let grantedPermit: ProviderAdmissionPermit | null = null;
      let handedOff = false;

      const releaseUngrantedHandoff = (): void => {
        if (grantedPermit !== null && !handedOff) {
          grantedPermit.release({ _tag: "Cancelled" });
        }
      };

      const waited = yield* restore(
        Effect.callback<ProviderAdmissionPermit, ProviderAdmissionError>(
          (resume) => {
            const enqueuedAtMs = clock();
            let settled = false;
            let timeoutHandle: TimerHandle | null = null;

            const detachListeners = (): void => {
              if (timeoutHandle !== null) {
                timerGlobals.clearTimeout(timeoutHandle);
                timeoutHandle = null;
              }
              input.cancellationSignal?.removeEventListener("abort", onAbort);
            };

            const waiter: QueuedWaiter = {
              isSettled: () => settled,
              grant: (receipt, grantedAtMs) => {
                if (settled) return;
                settled = true;
                detachListeners();
                const waitedMs = Math.max(0, grantedAtMs - enqueuedAtMs);
                const permit = makePermit(
                  input.deploymentKey,
                  bucket,
                  receipt,
                  waitedMs,
                );
                grantedPermit = permit;
                resume(Effect.succeed(permit));
              },
              notifyPosition: (status) => {
                if (settled || input.onQueueUpdate === undefined) return;
                try {
                  input.onQueueUpdate(status);
                } catch {
                  // Presentation-only queue observers must never break admission.
                }
              },
            };

            const onAbort = (): void => {
              if (settled) return;
              settled = true;
              detachListeners();
              bucket.queue.remove((entry) => entry.id === waiter);
              resume(
                Effect.fail({
                  _tag: "ProviderAdmissionCancelled",
                  waitedMs: Math.max(0, clock() - enqueuedAtMs),
                }),
              );
              drainBucket(input.deploymentKey, bucket);
            };

            if (input.cancellationSignal?.aborted === true) {
              onAbort();
              return;
            }
            input.cancellationSignal?.addEventListener("abort", onAbort, {
              once: true,
            });

            bucket.queue.enqueue({
              id: waiter,
              lane: input.lane,
              fairKey: input.fairKey,
              enqueuedAtMs,
            });

            const queueWaitTimeoutMs =
              input.queueWaitTimeoutMs ?? defaultQueueWaitTimeoutMs;
            if (Number.isFinite(queueWaitTimeoutMs) && queueWaitTimeoutMs > 0) {
              timeoutHandle = timerGlobals.setTimeout(() => {
                if (settled) return;
                settled = true;
                detachListeners();
                bucket.queue.remove((entry) => entry.id === waiter);
                resume(
                  Effect.fail({
                    _tag: "ProviderAdmissionQueueTimeout",
                    waitedMs: Math.max(0, clock() - enqueuedAtMs),
                  }),
                );
                drainBucket(input.deploymentKey, bucket);
              }, queueWaitTimeoutMs);
              timeoutHandle.unref?.();
            }

            const currentNow = clock();
            const initialPosition = bucket.queue.positionOf(
              (entry) => entry.id === waiter,
              currentNow,
            );
            if (initialPosition > 0) {
              const snap = bucket.controller.snapshot(
                bucket.queue.size(),
                currentNow,
              );
              waiter.notifyPosition({
                position: initialPosition,
                queueDepth: bucket.queue.size(),
                inFlight: snap.inFlight,
                limit: snap.limit,
              });
            }

            drainBucket(input.deploymentKey, bucket);

            return Effect.sync(() => {
              if (!settled) {
                settled = true;
                detachListeners();
                bucket.queue.remove((entry) => entry.id === waiter);
                drainBucket(input.deploymentKey, bucket);
                return;
              }
              // Interruption raced with drainBucket -> waiter.grant() in the
              // same tick before the caller claimed ownership of the permit.
              releaseUngrantedHandoff();
            });
          },
        ),
      ).pipe(Effect.onInterrupt(() => Effect.sync(releaseUngrantedHandoff)));

      // Still inside uninterruptibleMask: atomically claim permit ownership.
      handedOff = true;
      return waited;
    });

  const acquire: ProviderAdmissionService["acquire"] = (
    input: ProviderAdmissionAcquireInput,
  ) =>
    Effect.uninterruptibleMask((restore) => acquireWithRestore(input, restore));

  const withPermit: ProviderAdmissionService["withPermit"] = (input, use) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let outcome: ProviderAdmissionOutcome = { _tag: "Cancelled" };
        const permit = yield* acquireWithRestore(input, restore);
        return yield* restore(
          use({
            permit,
            setOutcome: (next) => {
              outcome = next;
            },
          }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              permit.release(outcome);
            }),
          ),
        );
      }),
    );

  const inspect: ProviderAdmissionService["inspect"] = (
    deploymentKey: string,
  ): ProviderAdmissionSnapshot => {
    const bucket = buckets.get(deploymentKey);
    if (bucket !== undefined) {
      return bucket.controller.snapshot(bucket.queue.size(), clock());
    }
    const minLimit = Math.max(
      1,
      Math.floor(options.minLimit ?? DEFAULT_MIN_LIMIT),
    );
    const maxLimit = Math.max(
      minLimit,
      Math.floor(options.maxLimit ?? DEFAULT_MAX_LIMIT),
    );
    const initialLimit = Math.max(
      minLimit,
      Math.min(
        maxLimit,
        Math.floor(options.remoteInitialLimit ?? DEFAULT_REMOTE_INITIAL_LIMIT),
      ),
    );
    return {
      deploymentKey,
      inFlight: 0,
      limit: initialLimit,
      minLimit,
      maxLimit,
      queueDepth: 0,
      pausedUntilMs: null,
      lastHealthyAtMs: null,
    };
  };

  return { acquire, withPermit, inspect };
};

export const AdaptiveProviderAdmissionLive = (
  options: AdaptiveProviderAdmissionOptions = {},
): Layer.Layer<ProviderAdmission> =>
  Layer.succeed(ProviderAdmission, makeAdaptiveProviderAdmission(options));
