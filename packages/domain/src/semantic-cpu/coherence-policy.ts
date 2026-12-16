export const WARM_EXECUTOR_MID_STEP_YIELD_WATERMARK = 0.75;
export const DIRTY_STEP_FLUSH_MIN_TOOL_CALLS = 6;
export const DIRTY_STEP_FLUSH_MIN_FAILED_RETRIES = 2;
export const DIRTY_STEP_FLUSH_MIN_TOKEN_DELTA = 12_000;
export const EXECUTOR_REPORT_MAX_BYTES = 4_096;

export type WarmStepOutcome =
  | "OK"
  | "FAILED"
  | "REJECTED_BY_HUMAN"
  | "YIELDED_WATERMARK"
  | "SUSPENDED_APPROVAL";

export interface DirtyStepFlushMetrics {
  readonly toolCallsCount: number;
  readonly failedRetryCount: number;
  readonly netTokenDelta: number;
  readonly hasErrorChurn: boolean;
  readonly stepOutcome: WarmStepOutcome;
}

export type DirtyStepFlushDecision =
  | { readonly flush: false; readonly reason: "CleanCommit" }
  | {
      readonly flush: true;
      readonly reason:
        | "StepFailedOrRejected"
        | "ToolRetryChurn"
        | "TokenDeltaErrorChurn";
    };

/**
 * Pure V3-D11 Clean Commit vs Dirty-Step Pipeline Flush decision (R = never).
 * - Smooth steps keep append-only warm history (`CleanCommit`) for max KV cache hit.
 * - Localized rollback to pre-step checkpoint `K` triggers only on genuine churn
 *   or failed/human-rejected steps, never over 1 minor transient error.
 */
export const evaluateDirtyStepFlush = (
  metrics: DirtyStepFlushMetrics,
): DirtyStepFlushDecision => {
  if (
    metrics.stepOutcome === "FAILED" ||
    metrics.stepOutcome === "REJECTED_BY_HUMAN"
  ) {
    return { flush: true, reason: "StepFailedOrRejected" };
  }
  if (
    metrics.toolCallsCount >= DIRTY_STEP_FLUSH_MIN_TOOL_CALLS &&
    metrics.failedRetryCount >= DIRTY_STEP_FLUSH_MIN_FAILED_RETRIES
  ) {
    return { flush: true, reason: "ToolRetryChurn" };
  }
  if (
    metrics.netTokenDelta >= DIRTY_STEP_FLUSH_MIN_TOKEN_DELTA &&
    metrics.hasErrorChurn
  ) {
    return { flush: true, reason: "TokenDeltaErrorChurn" };
  }
  return { flush: false, reason: "CleanCommit" };
};

export interface EffectiveFileChange {
  readonly path: string;
  readonly contentHash: string;
  readonly action: "modified" | "created" | "deleted" | "moved";
}

export interface VerifiedFactEntry {
  readonly summary: string;
  readonly blobRef?: string;
}

/**
 * Fixed 3-part commit summary appended after a Dirty-Step Pipeline Flush so
 * subsequent warm turns preserve effective state and never repeat failed paths.
 */
export interface DirtyStepCommitSummary {
  readonly effectiveChanges: ReadonlyArray<EffectiveFileChange>;
  readonly verifiedFacts: ReadonlyArray<VerifiedFactEntry>;
  /** Concise 1–2 sentence memo of approaches tried and proven invalid. */
  readonly avoidanceMemo: string;
}

export const formatDirtyStepCommitSummary = (
  summary: DirtyStepCommitSummary,
): string => {
  const lines: string[] = ["[STEP COMMIT SUMMARY (DIRTY TRACE FLUSHED)]"];
  if (summary.effectiveChanges.length > 0) {
    lines.push("1. Effective changes:");
    for (const change of summary.effectiveChanges.slice(0, 20)) {
      lines.push(
        `   - ${change.action} ${change.path} (sha:${change.contentHash.slice(0, 12)})`,
      );
    }
  } else {
    lines.push("1. Effective changes: none");
  }
  if (summary.verifiedFacts.length > 0) {
    lines.push("2. Verified facts:");
    for (const fact of summary.verifiedFacts.slice(0, 12)) {
      lines.push(
        fact.blobRef !== undefined
          ? `   - ${fact.summary} [blob:${fact.blobRef}]`
          : `   - ${fact.summary}`,
      );
    }
  } else {
    lines.push("2. Verified facts: none");
  }
  const memo = summary.avoidanceMemo.trim();
  lines.push(
    `3. Avoid repeating: ${memo.length > 0 ? memo.slice(0, 400) : "none recorded"}`,
  );
  return lines.join("\n");
};

export interface WarmFileObservation {
  readonly path: string;
  readonly contentHash: string;
  readonly observedAtTurn: number;
  readonly invalidatedByHash?: string;
}

export interface WarmDCacheState {
  readonly entries: Readonly<Record<string, WarmFileObservation>>;
}

export const emptyWarmDCacheState = (): WarmDCacheState => ({ entries: {} });

export const recordWarmFileRead = (
  state: WarmDCacheState,
  input: {
    readonly path: string;
    readonly contentHash: string;
    readonly turn: number;
  },
): WarmDCacheState => ({
  entries: {
    ...state.entries,
    [input.path]: {
      path: input.path,
      contentHash: input.contentHash,
      observedAtTurn: input.turn,
    },
  },
});

export interface WarmFileMutationResult {
  readonly state: WarmDCacheState;
  /** Trailing append-only marker; null when the file had no prior differing read. */
  readonly invalidationMarker: string | null;
}

/**
 * Append-Only D-Cache invalidation (V3-D11 #2):
 * NEVER mutates historical prefix turns. Returns a tiny trailing invalidation
 * marker when a previously observed file changes hash so KV Prefix Cache stays
 * 100% intact until Flush or full reset.
 */
export const recordWarmFileMutation = (
  state: WarmDCacheState,
  input: {
    readonly path: string;
    readonly newContentHash: string;
    readonly turn: number;
  },
): WarmFileMutationResult => {
  const existing = state.entries[input.path];
  if (existing === undefined || existing.contentHash === input.newContentHash) {
    return {
      state: {
        entries: {
          ...state.entries,
          [input.path]: {
            path: input.path,
            contentHash: input.newContentHash,
            observedAtTurn: input.turn,
          },
        },
      },
      invalidationMarker: null,
    };
  }
  const oldShort = existing.contentHash.slice(0, 8);
  const newShort = input.newContentHash.slice(0, 8);
  return {
    state: {
      entries: {
        ...state.entries,
        [input.path]: {
          path: input.path,
          contentHash: input.newContentHash,
          observedAtTurn: input.turn,
          invalidatedByHash: input.newContentHash,
        },
      },
    },
    invalidationMarker: `[D-CACHE INVALIDATED: ${input.path} ${oldShort}->${newShort}; earlier read snapshot from turn ${existing.observedAtTurn} is stale]`,
  };
};

export const purgeInvalidatedDCacheEntries = (
  state: WarmDCacheState,
): WarmDCacheState => {
  const next: Record<string, WarmFileObservation> = {};
  for (const [path, entry] of Object.entries(state.entries)) {
    if (entry.invalidatedByHash === undefined) {
      next[path] = entry;
    }
  }
  return { entries: next };
};

export const shouldYieldMidStepWatermark = (input: {
  readonly estimatedUsedTokens: number;
  readonly contextWindowTokens: number;
}): boolean =>
  input.contextWindowTokens > 0 &&
  input.estimatedUsedTokens / input.contextWindowTokens >=
    WARM_EXECUTOR_MID_STEP_YIELD_WATERMARK;

export interface ExecutorHandoffReport {
  readonly mode: "WarmMain" | "ParallelReadOnly" | "PureExtract";
  readonly status:
    | "OK"
    | "FAILED"
    | "YIELDED_WATERMARK"
    | "REJECTED_BY_HUMAN"
    | "SUSPENDED_APPROVAL";
  readonly summary: string;
  readonly effectiveChanges: ReadonlyArray<EffectiveFileChange>;
  readonly verifiedFacts: ReadonlyArray<VerifiedFactEntry>;
  readonly avoidanceMemo?: string;
  readonly remainingChecklist?: ReadonlyArray<string>;
  readonly blobRefs: ReadonlyArray<{
    readonly blobId: string;
    readonly kind: string;
    readonly label: string;
  }>;
  readonly flushedDirtyTrace: boolean;
  readonly resetAfterStep: boolean;
  readonly metrics: {
    readonly toolCalls: number;
    readonly failedRetries: number;
    readonly executorTurns: number;
  };
}
