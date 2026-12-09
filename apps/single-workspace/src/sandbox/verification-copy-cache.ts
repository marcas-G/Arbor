import type { ExecutionId } from "@arbor/domain";
import { Effect } from "effect";
import type { PreparedVerificationCommandEnvironment } from "./verification-command-environment.js";

const DEFAULT_CACHE_TTL_MS = 300_000;

export interface VerificationCopyCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly invalidations: number;
  readonly activeEntries: number;
}

export interface VerificationCopyLeaseCache {
  readonly acquire: <E>(input: {
    readonly executionId: ExecutionId;
    readonly now: string;
    readonly prepareFresh: () => Effect.Effect<
      PreparedVerificationCommandEnvironment,
      E
    >;
  }) => Effect.Effect<
    {
      readonly prepared: PreparedVerificationCommandEnvironment;
      readonly reused: boolean;
    },
    E
  >;
  readonly release: (executionId: ExecutionId) => Effect.Effect<void>;
  readonly disposeAll: () => Effect.Effect<void>;
  readonly stats: () => VerificationCopyCacheStats;
}

interface CachedEntry {
  readonly prepared: PreparedVerificationCommandEnvironment;
  readonly expiresAtMs: number;
}

const disposeSilently = (
  prepared: PreparedVerificationCommandEnvironment,
): Effect.Effect<void> =>
  Effect.match(prepared.dispose(), {
    onFailure: () => undefined,
    onSuccess: () => undefined,
  });

const resolveExpiresAtMs = (
  prepared: PreparedVerificationCommandEnvironment,
  nowMs: number,
): number => {
  const rawExpiry = prepared.verificationBinding?.expiresAt;
  if (typeof rawExpiry === "string") {
    const parsed = Date.parse(rawExpiry);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.isFinite(nowMs) ? nowMs + DEFAULT_CACHE_TTL_MS : 0;
};

/**
 * Process-local verification input copy cache scoped to open verification
 * executions. Reuses an already-verified copy across multiple `shell` calls
 * within the same verification episode after revalidating expiry and source
 * currency, and disposes immediately on invalidation, settlement, or shutdown.
 */
export const makeVerificationCopyLeaseCache =
  (): VerificationCopyLeaseCache => {
    const entries = new Map<string, CachedEntry>();
    const locks = new Map<string, Promise<void>>();
    let hits = 0;
    let misses = 0;
    let invalidations = 0;

    const withExecutionLock = <A, E>(
      key: string,
      effect: Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      Effect.suspend(() => {
        let releaseLock!: () => void;
        const prev = locks.get(key) ?? Promise.resolve();
        const current = new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        const chained = prev.then(() => current);
        locks.set(key, chained);
        return Effect.promise(() => prev).pipe(
          Effect.flatMap(() => effect),
          Effect.ensuring(
            Effect.sync(() => {
              releaseLock();
              if (locks.get(key) === chained) {
                locks.delete(key);
              }
            }),
          ),
        );
      });

    return {
      acquire: ({ executionId, now, prepareFresh }) =>
        withExecutionLock(
          String(executionId),
          Effect.gen(function* () {
            const key = String(executionId);
            const nowMs = Date.parse(now);
            const existing = entries.get(key);
            if (existing !== undefined) {
              const notExpired =
                Number.isFinite(nowMs) && existing.expiresAtMs > nowMs;
              const stillCurrent = notExpired
                ? yield* Effect.match(existing.prepared.revalidate(), {
                    onFailure: () => false,
                    onSuccess: (ok) => ok,
                  })
                : false;
              if (stillCurrent) {
                hits += 1;
                return { prepared: existing.prepared, reused: true };
              }
              entries.delete(key);
              invalidations += 1;
              yield* disposeSilently(existing.prepared);
            }

            const prepared = yield* prepareFresh();
            const expiresAtMs = resolveExpiresAtMs(prepared, nowMs);
            entries.set(key, { prepared, expiresAtMs });
            misses += 1;
            return { prepared, reused: false };
          }),
        ),

      release: (executionId) =>
        withExecutionLock(
          String(executionId),
          Effect.gen(function* () {
            const key = String(executionId);
            const existing = entries.get(key);
            if (existing === undefined) return;
            entries.delete(key);
            yield* disposeSilently(existing.prepared);
          }),
        ),

      disposeAll: () =>
        Effect.gen(function* () {
          const snapshot = [...entries.values()];
          entries.clear();
          for (const item of snapshot) {
            yield* disposeSilently(item.prepared);
          }
        }),

      stats: () => ({
        hits,
        misses,
        invalidations,
        activeEntries: entries.size,
      }),
    };
  };
