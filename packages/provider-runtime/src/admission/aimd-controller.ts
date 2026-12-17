import type {
  ProviderAdmissionOutcome,
  ProviderAdmissionSnapshot,
} from "@arbor/ports";

const DEFAULT_MIN_LIMIT = 1;
const DEFAULT_MAX_LIMIT = 24;
const DEFAULT_REMOTE_INITIAL_LIMIT = 4;
const DEFAULT_LOCAL_INITIAL_LIMIT = 2;

const HARD_DECREASE_DEBOUNCE_MS = 2_000;
const SOFT_DECREASE_DEBOUNCE_MS = 2_000;
const ADDITIVE_INCREASE_COOLDOWN_MS = 8_000;
const ADDITIVE_INCREASE_THRESHOLD = 3;

const RETRY_AFTER_MIN_MS = 500;
const RETRY_AFTER_MAX_MS = 60_000;

const MIN_NORMALIZED_INPUT_TOKENS = 1_000;
const TTFT_EWMA_ALPHA = 0.2;
const TTFT_SOFT_FLOOR_MS = 15_000;
const TTFT_SOFT_RATIO_THRESHOLD = 4.0;
const TTFT_SOFT_STREAK_REQUIRED = 2;
const TTFT_HEALTHY_INCREASE_FLOOR_MS = 12_000;
const TTFT_HEALTHY_INCREASE_MULTIPLIER = 2.5;

export interface DeploymentAimdControllerOptions {
  readonly deploymentKey: string;
  readonly isLocalEndpoint?: boolean | undefined;
  readonly minLimit?: number | undefined;
  readonly maxLimit?: number | undefined;
  readonly remoteInitialLimit?: number | undefined;
  readonly localInitialLimit?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface AimdAcquireReceipt {
  readonly inFlightAtAcquire: number;
  readonly limitAtAcquire: number;
}

export interface DeploymentAimdController {
  readonly canDispatch: (nowMs?: number) => boolean;
  readonly nextDispatchAtMs: (nowMs?: number) => number | null;
  readonly onAcquire: (nowMs?: number) => AimdAcquireReceipt;
  readonly onHealthyActivity: (nowMs?: number) => void;
  readonly onRelease: (
    outcome: ProviderAdmissionOutcome,
    inFlightAtAcquire: number,
    nowMs?: number,
  ) => void;
  readonly snapshot: (
    queueDepth: number,
    nowMs?: number,
  ) => ProviderAdmissionSnapshot;
}

const clampInt = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, Math.floor(value)));

const normalizeTtftPer1kTokens = (
  ttftMs: number,
  approxInputTokens: number | undefined,
): number => {
  const effectiveTokens = Math.max(
    MIN_NORMALIZED_INPUT_TOKENS,
    approxInputTokens ?? MIN_NORMALIZED_INPUT_TOKENS,
  );
  return ttftMs / (effectiveTokens / 1_000);
};

export const makeDeploymentAimdController = (
  options: DeploymentAimdControllerOptions,
): DeploymentAimdController => {
  const clock = options.nowMs ?? (() => Date.now());
  const minLimit = Math.max(
    1,
    Math.floor(options.minLimit ?? DEFAULT_MIN_LIMIT),
  );
  const maxLimit = Math.max(
    minLimit,
    Math.floor(options.maxLimit ?? DEFAULT_MAX_LIMIT),
  );
  const initialRaw = options.isLocalEndpoint
    ? (options.localInitialLimit ?? DEFAULT_LOCAL_INITIAL_LIMIT)
    : (options.remoteInitialLimit ?? DEFAULT_REMOTE_INITIAL_LIMIT);

  let limit = clampInt(initialRaw, minLimit, maxLimit);
  let inFlight = 0;
  let peakInFlightSinceIdle = 0;
  let healthyAtCapCount = 0;
  let softTtftStreak = 0;
  let lastDecreaseAtMs = Number.NEGATIVE_INFINITY;
  let lastHardDecreaseAtMs = Number.NEGATIVE_INFINITY;
  let lastSoftDecreaseAtMs = Number.NEGATIVE_INFINITY;
  let pausedUntilMs: number | null = null;
  let lastHealthyAtMs: number | null = null;
  let baselineTtftPer1kMs: number | null = null;

  const activePauseUntil = (now: number): number | null => {
    if (pausedUntilMs === null) return null;
    if (pausedUntilMs <= now) {
      pausedUntilMs = null;
      return null;
    }
    return pausedUntilMs;
  };

  const applyRetryAfterPause = (
    retryAfterMs: number | undefined,
    now: number,
  ): void => {
    if (
      retryAfterMs === undefined ||
      !Number.isFinite(retryAfterMs) ||
      retryAfterMs <= 0
    ) {
      return;
    }
    const clamped = Math.max(
      RETRY_AFTER_MIN_MS,
      Math.min(RETRY_AFTER_MAX_MS, Math.round(retryAfterMs)),
    );
    const candidate = now + clamped;
    pausedUntilMs =
      pausedUntilMs === null ? candidate : Math.max(pausedUntilMs, candidate);
  };

  const applyHardDecrease = (now: number): void => {
    healthyAtCapCount = 0;
    softTtftStreak = 0;
    if (now - lastHardDecreaseAtMs < HARD_DECREASE_DEBOUNCE_MS) {
      return;
    }
    limit = Math.max(minLimit, Math.floor(limit / 2));
    lastHardDecreaseAtMs = now;
    lastDecreaseAtMs = now;
  };

  const applySoftDecrease = (now: number): void => {
    healthyAtCapCount = 0;
    softTtftStreak = 0;
    if (now - lastSoftDecreaseAtMs < SOFT_DECREASE_DEBOUNCE_MS) {
      return;
    }
    limit = Math.max(minLimit, limit - 1);
    lastSoftDecreaseAtMs = now;
    lastDecreaseAtMs = now;
  };

  const handleHealthyRelease = (
    outcome: Extract<ProviderAdmissionOutcome, { readonly _tag: "Healthy" }>,
    observedInFlight: number,
    now: number,
  ): void => {
    lastHealthyAtMs = now;
    const ttftMs = outcome.ttftMs;
    let ttftHealthyForIncrease = true;

    if (ttftMs !== undefined && Number.isFinite(ttftMs) && ttftMs >= 0) {
      const normalized = normalizeTtftPer1kTokens(
        ttftMs,
        outcome.approxInputTokens,
      );
      const expectedTtftMs =
        baselineTtftPer1kMs === null
          ? null
          : baselineTtftPer1kMs *
            (Math.max(
              MIN_NORMALIZED_INPUT_TOKENS,
              outcome.approxInputTokens ?? MIN_NORMALIZED_INPUT_TOKENS,
            ) /
              1_000);

      const isSoftCongestion =
        baselineTtftPer1kMs !== null &&
        observedInFlight >= 2 &&
        ttftMs > TTFT_SOFT_FLOOR_MS &&
        normalized > baselineTtftPer1kMs * TTFT_SOFT_RATIO_THRESHOLD;

      if (isSoftCongestion) {
        ttftHealthyForIncrease = false;
        softTtftStreak += 1;
        if (softTtftStreak >= TTFT_SOFT_STREAK_REQUIRED) {
          applySoftDecrease(now);
        }
        return;
      }

      softTtftStreak = 0;
      if (
        expectedTtftMs !== null &&
        ttftMs >
          Math.max(
            TTFT_HEALTHY_INCREASE_FLOOR_MS,
            expectedTtftMs * TTFT_HEALTHY_INCREASE_MULTIPLIER,
          )
      ) {
        ttftHealthyForIncrease = false;
      }

      baselineTtftPer1kMs =
        baselineTtftPer1kMs === null
          ? normalized
          : baselineTtftPer1kMs * (1 - TTFT_EWMA_ALPHA) +
            normalized * TTFT_EWMA_ALPHA;
    } else {
      softTtftStreak = 0;
    }

    if (
      ttftHealthyForIncrease &&
      observedInFlight >= limit &&
      now - lastDecreaseAtMs >= ADDITIVE_INCREASE_COOLDOWN_MS
    ) {
      healthyAtCapCount += 1;
      if (healthyAtCapCount >= ADDITIVE_INCREASE_THRESHOLD) {
        limit = Math.min(maxLimit, limit + 1);
        healthyAtCapCount = 0;
      }
    }
  };

  return {
    canDispatch: (nowMs) => {
      const now = nowMs ?? clock();
      if (activePauseUntil(now) !== null) return false;
      return inFlight < limit;
    },
    nextDispatchAtMs: (nowMs) => {
      const now = nowMs ?? clock();
      return activePauseUntil(now);
    },
    onAcquire: () => {
      inFlight += 1;
      if (inFlight > peakInFlightSinceIdle) {
        peakInFlightSinceIdle = inFlight;
      }
      return {
        inFlightAtAcquire: inFlight,
        limitAtAcquire: limit,
      };
    },
    onHealthyActivity: (nowMs) => {
      lastHealthyAtMs = nowMs ?? clock();
    },
    onRelease: (outcome, inFlightAtAcquire, nowMs) => {
      const now = nowMs ?? clock();
      const inFlightBeforeRelease = inFlight;
      const observedInFlight = Math.max(
        inFlightAtAcquire,
        inFlightBeforeRelease,
        peakInFlightSinceIdle,
      );
      inFlight = Math.max(0, inFlight - 1);
      if (inFlight === 0) {
        peakInFlightSinceIdle = 0;
      }

      switch (outcome._tag) {
        case "Healthy":
          handleHealthyRelease(outcome, observedInFlight, now);
          break;
        case "RateLimited":
          applyRetryAfterPause(outcome.retryAfterMs, now);
          applyHardDecrease(now);
          break;
        case "Overloaded":
          applyRetryAfterPause(outcome.retryAfterMs, now);
          applyHardDecrease(now);
          break;
        case "Timeout":
          if (observedInFlight >= 2) {
            applyHardDecrease(now);
          }
          break;
        case "Cancelled":
        case "OtherFailure":
          break;
      }
    },
    snapshot: (queueDepth, nowMs) => {
      const now = nowMs ?? clock();
      return {
        deploymentKey: options.deploymentKey,
        inFlight,
        limit,
        minLimit,
        maxLimit,
        queueDepth,
        pausedUntilMs: activePauseUntil(now),
        lastHealthyAtMs,
      };
    },
  };
};
