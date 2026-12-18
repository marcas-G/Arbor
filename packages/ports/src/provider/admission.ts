import { Context, type Effect } from "effect";
import type { ProviderCancellationSignal } from "./cancellation.js";

/**
 * Priority lanes for ordered per-deployment provider concurrency admission.
 * Lower rank = higher urgency; aging prevents indefinite starvation of lower lanes.
 */
export type ProviderAdmissionLane =
  | "probe"
  | "interactive"
  | "delegated"
  | "background";

export interface ProviderAdmissionHint {
  /** Isolation key for the target model deployment (deploymentId or bindingFingerprint). */
  readonly deploymentKey?: string | undefined;
  /** True when the target endpoint is loopback/local (starts conservatively at 2 and auto-scales). */
  readonly isLocalEndpoint?: boolean | undefined;
  /** Scheduling priority lane. Defaults to "interactive". */
  readonly lane?: ProviderAdmissionLane | undefined;
  /** Fair round-robin grouping key (typically workspaceId) to prevent sibling starvation. */
  readonly fairKey?: string | undefined;
  /** Optional approximate input token count used to normalize TTFT backpressure on large prompts. */
  readonly approxInputTokens?: number | undefined;
}

export interface ProviderAdmissionQueueStatus {
  readonly position: number;
  readonly queueDepth: number;
  readonly inFlight: number;
  readonly limit: number;
}

export interface ProviderAdmissionAcquireInput {
  readonly deploymentKey: string;
  readonly isLocalEndpoint?: boolean | undefined;
  readonly lane: ProviderAdmissionLane;
  readonly fairKey: string;
  readonly cancellationSignal?: ProviderCancellationSignal | undefined;
  readonly queueWaitTimeoutMs?: number | undefined;
  readonly onQueueUpdate?:
    | ((status: ProviderAdmissionQueueStatus) => void)
    | undefined;
}

export type ProviderAdmissionOutcome =
  | {
      readonly _tag: "Healthy";
      readonly ttftMs?: number | undefined;
      readonly approxInputTokens?: number | undefined;
    }
  | {
      readonly _tag: "RateLimited";
      readonly retryAfterMs?: number | undefined;
    }
  | {
      readonly _tag: "Overloaded";
      readonly retryAfterMs?: number | undefined;
    }
  | {
      readonly _tag: "Timeout";
    }
  | {
      readonly _tag: "Cancelled";
    }
  | {
      readonly _tag: "OtherFailure";
    };

export interface ProviderAdmissionPermit {
  readonly deploymentKey: string;
  readonly waitedMs: number;
  readonly inFlightAtAcquire: number;
  readonly limitAtAcquire: number;
  /** Mark that this live attempt observed healthy provider output (for online-busy probe awareness). */
  readonly noteHealthyActivity: () => void;
  /** Idempotent permit release; safe to invoke in Effect.ensuring. */
  readonly release: (outcome: ProviderAdmissionOutcome) => void;
}

export interface ProviderAdmissionSnapshot {
  readonly deploymentKey: string;
  readonly inFlight: number;
  readonly limit: number;
  readonly minLimit: number;
  readonly maxLimit: number;
  readonly queueDepth: number;
  readonly pausedUntilMs: number | null;
  readonly lastHealthyAtMs: number | null;
}

export interface ProviderAdmissionError {
  readonly _tag: "ProviderAdmissionCancelled" | "ProviderAdmissionQueueTimeout";
  readonly waitedMs: number;
}

export interface ProviderAdmissionPermitSession {
  readonly permit: ProviderAdmissionPermit;
  readonly setOutcome: (outcome: ProviderAdmissionOutcome) => void;
}

export interface ProviderAdmissionService {
  readonly acquire: (
    input: ProviderAdmissionAcquireInput,
  ) => Effect.Effect<ProviderAdmissionPermit, ProviderAdmissionError>;
  /**
   * Atomically acquires an admission permit inside an uninterruptible boundary
   * (keeping queue waiting interruptible) and binds its release to the lifetime
   * of `use` across success, typed failure, defect, and fiber interruption.
   */
  readonly withPermit: <A, E, R>(
    input: ProviderAdmissionAcquireInput,
    use: (session: ProviderAdmissionPermitSession) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderAdmissionError, R>;
  readonly inspect: (deploymentKey: string) => ProviderAdmissionSnapshot;
}

export class ProviderAdmission extends Context.Service<
  ProviderAdmission,
  ProviderAdmissionService
>()("arbor/ProviderAdmission") {}
