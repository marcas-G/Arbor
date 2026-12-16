import type { CpuIrqRecord } from "@arbor/ports";

export const DEFAULT_MAX_CONSECUTIVE_EMPTY_WAKES = 3;
export const DEFAULT_IRQ_DEBOUNCE_WINDOW_MS = 2_000;

export type ExternalWakeEventKind =
  | "Deliver"
  | "Escalate"
  | "Alert"
  | "SettlementReport"
  | "HumanMessage"
  | "Chatter";

export interface IncomingExternalWakeCandidate {
  readonly eventId: string;
  readonly kind: ExternalWakeEventKind;
  readonly sourceWorkspaceId?: string;
  readonly originFrontierEpoch?: number;
  readonly correlationId?: string;
  readonly occurredAtMs: number;
  readonly summary: string;
}

export interface ExternalWakeGuardState {
  readonly currentFrontierEpoch: number;
  readonly waitCorrelationId: string | null;
  readonly watchedWorkspaceRefs: ReadonlyArray<string>;
  readonly existingIrqs: ReadonlyArray<CpuIrqRecord>;
  readonly consecutiveEmptyWakes: number;
  readonly lastWakeAtMs: number | null;
  readonly maxConsecutiveEmptyWakes?: number;
  readonly debounceWindowMs?: number;
}

export type ExternalWakeGuardDecision =
  | {
      readonly action: "WAKE_NOW";
      readonly priority: 0 | 1 | 2;
      readonly reason: string;
    }
  | {
      readonly action: "DEBOUNCE_COALESCE";
      readonly retryAfterMs: number;
      readonly reason: string;
    }
  | {
      readonly action: "DROP_STALE_EPOCH";
      readonly reason: string;
    }
  | {
      readonly action: "DROP_DUPLICATE";
      readonly reason: string;
    }
  | {
      readonly action: "QUEUE_PASSIVE";
      readonly reason: string;
    }
  | {
      readonly action: "ESCALATE_PING_PONG_LIMIT";
      readonly reason: string;
    };

const priorityForKind = (kind: ExternalWakeEventKind): 0 | 1 | 2 => {
  if (kind === "HumanMessage" || kind === "Alert") return 0;
  if (
    kind === "Deliver" ||
    kind === "Escalate" ||
    kind === "SettlementReport"
  ) {
    return 1;
  }
  return 2;
};

/**
 * 5-Layer Anti-Ping-Pong & Ghost-Revival Guard (`V3-D8`):
 * 1. `origin_frontier_epoch` mismatch -> DROP_STALE_EPOCH (prevents ghost revival
 *    after ClearRootConversation / AcceptWorkOutcome / CancelWork).
 * 2. Duplicate event/correlation idempotency -> DROP_DUPLICATE.
 * 3. Relevance / watch-set filter -> chatter stays QUEUE_PASSIVE instead of waking.
 * 4. Max consecutive empty wakes without durable progress -> ESCALATE_PING_PONG_LIMIT.
 * 5. Rapid burst debounce window -> DEBOUNCE_COALESCE so multiple simultaneous child
 *    deliveries arrive in a single Seg 4 IRQ burst (human messages bypass debounce).
 */
export const evaluateExternalWakeGuard = (
  candidate: IncomingExternalWakeCandidate,
  state: ExternalWakeGuardState,
): ExternalWakeGuardDecision => {
  // Layer 1: origin_frontier_epoch ghost-revival guard (human messages always apply to current epoch).
  if (
    candidate.kind !== "HumanMessage" &&
    candidate.originFrontierEpoch !== undefined &&
    candidate.originFrontierEpoch !== state.currentFrontierEpoch
  ) {
    return {
      action: "DROP_STALE_EPOCH",
      reason: `Ignoring event ${candidate.eventId} from stale frontier epoch ${candidate.originFrontierEpoch} (current: ${state.currentFrontierEpoch})`,
    };
  }

  // Layer 2: Idempotent deduplication by sourceEventId or exact active correlationId.
  const duplicate = state.existingIrqs.some(
    (irq) =>
      irq.dedupKey === candidate.eventId ||
      (candidate.correlationId !== undefined &&
        candidate.correlationId.length > 0 &&
        irq.inlineJson?.includes(candidate.correlationId) === true &&
        irq.status === "PENDING"),
  );
  if (duplicate) {
    return {
      action: "DROP_DUPLICATE",
      reason: `Event ${candidate.eventId} already present in IRQ queue`,
    };
  }

  // Layer 3: Non-waking chatter is queued passively without waking an idle LLM.
  if (candidate.kind === "Chatter") {
    return {
      action: "QUEUE_PASSIVE",
      reason: "Passive chatter does not wake SUSPENDED_WAIT_EXTERNAL workspace",
    };
  }

  // Layer 4: Ping-pong circuit breaker (human messages reset the loop and always wake).
  const maxEmpty =
    state.maxConsecutiveEmptyWakes ?? DEFAULT_MAX_CONSECUTIVE_EMPTY_WAKES;
  if (
    candidate.kind !== "HumanMessage" &&
    state.consecutiveEmptyWakes >= maxEmpty
  ) {
    return {
      action: "ESCALATE_PING_PONG_LIMIT",
      reason: `Reached ${state.consecutiveEmptyWakes}/${maxEmpty} consecutive empty wakes without durable progress`,
    };
  }

  // Layer 5: Short debounce window to coalesce simultaneous multi-child reports.
  const debounceMs = state.debounceWindowMs ?? DEFAULT_IRQ_DEBOUNCE_WINDOW_MS;
  if (
    candidate.kind !== "HumanMessage" &&
    candidate.kind !== "Alert" &&
    state.lastWakeAtMs !== null
  ) {
    const elapsed = candidate.occurredAtMs - state.lastWakeAtMs;
    if (elapsed >= 0 && elapsed < debounceMs) {
      return {
        action: "DEBOUNCE_COALESCE",
        retryAfterMs: debounceMs - elapsed,
        reason: `Coalescing child event within ${debounceMs}ms wake window`,
      };
    }
  }

  return {
    action: "WAKE_NOW",
    priority: priorityForKind(candidate.kind),
    reason: `Admitted ${candidate.kind} event ${candidate.eventId} for deterministic wake`,
  };
};
