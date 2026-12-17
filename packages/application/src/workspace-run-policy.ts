import {
  type Execution,
  type ExecutionEpisodeBinding,
  type ExecutionSettlement,
  executionEpisode,
  type WorkId,
} from "@arbor/domain";
import type {
  ConversationAttentionReason,
  ConversationFailureClass,
  ProviderFailure,
} from "@arbor/ports";

/**
 * Canonical Workspace execution run mode.
 *
 * - `Conversational`: Settles on first text-only response (e.g., RootConversation
 *   or InboxEpisode). Even if a conversational turn initiates an Open Work, it
 *   still settles its reply cleanly so the human receives the answer and
 *   ExecutionScheduler immediately admits the newly created Work as a
 *   `GoalDirected` `WorkEpisode`.
 * - `GoalDirected`: Continues across turns with anti-stall nudges on text-only
 *   output and bounded MAX_TURNS auto-continuation handoffs (strictly for
 *   `WorkEpisode`).
 */
export type WorkspaceRunMode = "Conversational" | "GoalDirected";

export interface WorkspaceRunPolicy {
  readonly mode: WorkspaceRunMode;
  readonly settleOnTextOnly: boolean;
  readonly nudgeOnTextOnly: boolean;
  readonly handoffOnTurnBudgetExhausted: boolean;
  readonly allowAutoContinuation: boolean;
  readonly promotedFromConversational: boolean;
  readonly promotedWorkId?: WorkId | undefined;
}

export interface ClassifyWorkspaceRunInput {
  readonly execution?: Execution | undefined;
  readonly episode?: ExecutionEpisodeBinding | null | undefined;
  readonly conversation?: boolean | undefined;
  readonly initiatedOpenWorkId?: WorkId | undefined;
  readonly hasActiveOpenWork?: boolean | undefined;
  /** True when a Conversational run has executed tools during the episode and
   * therefore qualifies for bounded `TurnBudgetHandoff` continuation if it hits
   * `MAX_TURNS`. */
  readonly hasToolProgress?: boolean | undefined;
}

const WORK_INITIATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  "assign_work",
  "initiate_work",
  "create_work",
]);

export const isWorkInitiationToolName = (toolName: string): boolean =>
  WORK_INITIATION_TOOL_NAMES.has(toolName.trim().toLowerCase());

/**
 * Classifies a Workspace execution into `Conversational` vs `GoalDirected`
 * policy. `GoalDirected` behavior (anti-stall nudges and bounded `MAX_TURNS`
 * auto-continuation) is strictly reserved for `WorkEpisode`. When a
 * conversational turn initiates an `Open` `Work`, it records
 * `promotedFromConversational: true` (and `promotedWorkId` when known) to
 * signal that a `Work` is ready for `GoalDirected` scheduling without
 * suppressing `ConversationResponseProduced` settlement.
 */
export const classifyWorkspaceRun = (
  input: ClassifyWorkspaceRunInput,
): WorkspaceRunPolicy => {
  const episode =
    input.episode !== undefined
      ? input.episode
      : input.execution !== undefined
        ? executionEpisode(input.execution)
        : null;
  if (episode?._tag === "WorkEpisode") {
    return {
      mode: "GoalDirected",
      settleOnTextOnly: false,
      nudgeOnTextOnly: true,
      handoffOnTurnBudgetExhausted: true,
      allowAutoContinuation: true,
      promotedFromConversational: false,
    };
  }
  const hasInitiatedOpenWork =
    input.initiatedOpenWorkId !== undefined || input.hasActiveOpenWork === true;
  const conversationCanHandoff =
    episode?._tag === "ConversationResponseEpisode" &&
    input.hasToolProgress === true;
  return {
    mode: "Conversational",
    settleOnTextOnly: true,
    nudgeOnTextOnly: false,
    handoffOnTurnBudgetExhausted: conversationCanHandoff,
    allowAutoContinuation: conversationCanHandoff,
    promotedFromConversational: hasInitiatedOpenWork,
    ...(hasInitiatedOpenWork && input.initiatedOpenWorkId !== undefined
      ? { promotedWorkId: input.initiatedOpenWorkId }
      : {}),
  };
};

export type UnifiedRunTrack = "Conversation" | "Work";

export type UnifiedRunFailureDisposition =
  | "Succeeded"
  | "Retryable"
  | "FailClosedAttention"
  | "ControlledStop";

export type UnifiedRunFailureCategory =
  | "AuthenticationFailed"
  | "AuthorizationFailed"
  | "RequestRejected"
  | "ContextBlocked"
  | "TransientProviderUnavailable"
  | "DeterministicModelFailure"
  | "ReconciliationRequired"
  | "ControlledInterruption"
  | "UnknownFailure";

export interface UnifiedRunFailureInput {
  readonly track: UnifiedRunTrack;
  readonly settlement: ExecutionSettlement;
  readonly responseBody?: string | null | undefined;
  readonly providerFailure?: {
    readonly kind: ProviderFailure["kind"];
    readonly safeDiagnostic?: string | undefined;
    readonly httpStatus?: number | undefined;
  };
  readonly rawDiagnostic?: string | null | undefined;
  readonly retryBudgetExhausted?: boolean | undefined;
}

export interface UnifiedRunFailureClassification {
  readonly track: UnifiedRunTrack;
  readonly disposition: UnifiedRunFailureDisposition;
  readonly category: UnifiedRunFailureCategory | null;
  readonly conversationFailureClass: ConversationFailureClass | null;
  readonly attentionReason: ConversationAttentionReason | null;
  readonly shouldEscalateAttention: boolean;
  readonly retryable: boolean;
  readonly safeDiagnostic: string | undefined;
}

const SAFE_DIAGNOSTIC_MAX_LENGTH = 240;

/**
 * Redacts credentials/secrets and bounds length for operator-safe diagnostics
 * shared across Conversation and Work recovery tracks.
 */
export const extractSafeRunDiagnostic = (
  raw: string | null | undefined,
  fallbackKind?: string | null | undefined,
): string | undefined => {
  const candidate =
    raw !== undefined && raw !== null && raw.trim().length > 0
      ? raw
      : fallbackKind;
  if (candidate === undefined || candidate === null) return undefined;
  const collapsed = candidate
    .replace(/\s+/gu, " ")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/giu, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/gu, "[REDACTED]")
    .replace(
      /([?&](?:api_?key|token|key|secret|auth)=)[^&\s]+/giu,
      "$1[REDACTED]",
    )
    .trim();
  if (collapsed.length === 0) return undefined;
  if (collapsed.length <= SAFE_DIAGNOSTIC_MAX_LENGTH) return collapsed;
  return `${collapsed.slice(0, SAFE_DIAGNOSTIC_MAX_LENGTH - 3).trimEnd()}...`;
};

const categoryFromProviderFailureKind = (
  kind: ProviderFailure["kind"],
): UnifiedRunFailureCategory => {
  switch (kind) {
    case "AuthenticationFailed":
      return "AuthenticationFailed";
    case "AuthorizationFailed":
      return "AuthorizationFailed";
    case "RequestRejected":
      return "RequestRejected";
    case "ContextLimitExceeded":
      return "ContextBlocked";
    case "RateLimited":
    case "QuotaExceeded":
    case "ProviderUnavailable":
    case "TransportFailed":
    case "StreamInterrupted":
      return "TransientProviderUnavailable";
    case "ProtocolViolation":
      return "DeterministicModelFailure";
    case "Cancelled":
      return "ControlledInterruption";
    case "UnknownProviderFailure":
      return "UnknownFailure";
  }
};

const categoryFromFailureReason = (
  reasonText: string,
): UnifiedRunFailureCategory => {
  const reason = reasonText.toLowerCase();
  if (reason.includes("executionleasetakeoverlimitexceeded")) {
    return "UnknownFailure";
  }
  if (
    reason.includes("authentication") ||
    reason.includes("invalid_api_key") ||
    /(^|\D)401(\D|$)/.test(reason)
  ) {
    return "AuthenticationFailed";
  }
  if (reason.includes("authorization") || /(^|\D)403(\D|$)/.test(reason)) {
    return "AuthorizationFailed";
  }
  if (
    reason.includes("requestrejected") ||
    reason.includes("bad request") ||
    reason.includes("portable_request_incompatible")
  ) {
    return "RequestRejected";
  }
  if (
    reason.includes("sessioncontextblocked") ||
    reason.includes("contextblocked") ||
    reason.includes("contextunsatisfiable") ||
    reason.includes("contextlimitexceeded")
  ) {
    return "ContextBlocked";
  }
  if (
    reason.includes("providerexecutiontimedout") ||
    reason.includes("streamidletimeout") ||
    reason.includes("streaminterrupted") ||
    reason.includes("transportfailed") ||
    reason.includes("ratelimit") ||
    reason.includes("rate_limit") ||
    reason.includes("quotaexceeded") ||
    reason.includes("providerunavailable") ||
    /(^|\D)5\d\d(\D|$)/.test(reason) ||
    /(^|\D)429(\D|$)/.test(reason)
  ) {
    return "TransientProviderUnavailable";
  }
  if (
    reason.includes("neither text nor a tool invocation") ||
    reason.includes("protocolviolation") ||
    reason.includes("contract") ||
    reason.includes("max turns reached") ||
    reason.includes("repair")
  ) {
    return "DeterministicModelFailure";
  }
  return "UnknownFailure";
};

const conversationFailureClassOf = (
  category: UnifiedRunFailureCategory,
): ConversationFailureClass => {
  switch (category) {
    case "AuthenticationFailed":
    case "AuthorizationFailed":
      return "AuthenticationFailed";
    case "RequestRejected":
      return "RequestRejected";
    case "ContextBlocked":
      return "ContextBlocked";
    case "TransientProviderUnavailable":
      return "TransientProviderUnavailable";
    case "DeterministicModelFailure":
      return "DeterministicModelFailure";
    case "ReconciliationRequired":
      return "ReconciliationRequired";
    case "ControlledInterruption":
      return "ControlledInterruption";
    case "UnknownFailure":
      return "UnknownFailure";
  }
};

const attentionReasonOf = (
  category: UnifiedRunFailureCategory,
): ConversationAttentionReason => {
  switch (category) {
    case "AuthenticationFailed":
    case "AuthorizationFailed":
      return "AuthenticationFailed";
    case "RequestRejected":
      return "RequestRejected";
    case "ContextBlocked":
      return "ContextBlocked";
    case "DeterministicModelFailure":
      return "DeterministicModelFailure";
    case "ReconciliationRequired":
      return "ReconciliationRequired";
    case "TransientProviderUnavailable":
      return "RetryBudgetExhausted";
    case "ControlledInterruption":
    case "UnknownFailure":
      return "UnknownFailure";
  }
};

/**
 * Unifies recovery classification across both Conversation and Work execution
 * tracks so both share the exact same retryable vs fail-closed taxonomy,
 * safe diagnostic extraction, and Attention escalation rules.
 */
export const classifyUnifiedRunFailure = (
  input: UnifiedRunFailureInput,
): UnifiedRunFailureClassification => {
  const providerDiagnostic =
    input.providerFailure === undefined
      ? undefined
      : [
          input.providerFailure.httpStatus === undefined
            ? undefined
            : `HTTP ${String(input.providerFailure.httpStatus)}`,
          input.providerFailure.kind,
          input.providerFailure.safeDiagnostic,
        ]
          .filter(
            (part): part is string => part !== undefined && part.length > 0,
          )
          .join(" · ");

  const safeDiagnostic = extractSafeRunDiagnostic(
    input.rawDiagnostic ?? providerDiagnostic,
    input.providerFailure?.kind ??
      (input.settlement._tag === "Failed"
        ? input.settlement.failure.reason
        : undefined),
  );

  if (input.settlement._tag === "Completed") {
    if (
      input.track === "Conversation" &&
      (input.responseBody === null || input.responseBody === undefined)
    ) {
      return {
        track: input.track,
        disposition: "FailClosedAttention",
        category: "DeterministicModelFailure",
        conversationFailureClass: "DeterministicModelFailure",
        attentionReason: "DeterministicModelFailure",
        shouldEscalateAttention: true,
        retryable: false,
        safeDiagnostic,
      };
    }
    return {
      track: input.track,
      disposition: "Succeeded",
      category: null,
      conversationFailureClass: null,
      attentionReason: null,
      shouldEscalateAttention: false,
      retryable: false,
      safeDiagnostic: undefined,
    };
  }

  if (input.settlement._tag === "OutcomeUnknown") {
    return {
      track: input.track,
      disposition: "FailClosedAttention",
      category: "ReconciliationRequired",
      conversationFailureClass: "ReconciliationRequired",
      attentionReason: "ReconciliationRequired",
      shouldEscalateAttention: true,
      retryable: false,
      safeDiagnostic,
    };
  }

  if (input.settlement._tag === "Interrupted") {
    return {
      track: input.track,
      disposition: "ControlledStop",
      category: "ControlledInterruption",
      conversationFailureClass: "ControlledInterruption",
      attentionReason: null,
      shouldEscalateAttention: false,
      retryable: false,
      safeDiagnostic,
    };
  }

  const category =
    input.providerFailure !== undefined
      ? categoryFromProviderFailureKind(input.providerFailure.kind)
      : categoryFromFailureReason(input.settlement.failure.reason);

  if (category === "ControlledInterruption") {
    return {
      track: input.track,
      disposition: "ControlledStop",
      category,
      conversationFailureClass: "ControlledInterruption",
      attentionReason: null,
      shouldEscalateAttention: false,
      retryable: false,
      safeDiagnostic,
    };
  }

  if (category === "TransientProviderUnavailable") {
    const exhausted = input.retryBudgetExhausted === true;
    return {
      track: input.track,
      disposition: exhausted ? "FailClosedAttention" : "Retryable",
      category,
      conversationFailureClass: "TransientProviderUnavailable",
      attentionReason: "RetryBudgetExhausted",
      shouldEscalateAttention: exhausted,
      retryable: !exhausted,
      safeDiagnostic,
    };
  }

  return {
    track: input.track,
    disposition: "FailClosedAttention",
    category,
    conversationFailureClass: conversationFailureClassOf(category),
    attentionReason: attentionReasonOf(category),
    shouldEscalateAttention: true,
    retryable: false,
    safeDiagnostic,
  };
};
