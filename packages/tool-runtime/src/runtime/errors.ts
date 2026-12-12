import {
  type BoundedObservation,
  type CanonicalToolObservation,
  type ExecutableApprovalRecord,
  type LeaseFencingRejected,
  type NoEffectDenialCode,
  TOOL_OBSERVATION_MAX_TEXT_UTF16_CODE_UNITS,
  type ToolRuntimeError,
} from "@arbor/ports";

export const DEFAULT_TOOL_OBSERVATION_LIMIT =
  TOOL_OBSERVATION_MAX_TEXT_UTF16_CODE_UNITS;

const fullObservationTextStore = new WeakMap<BoundedObservation, string>();

/** Associate the full unabridged raw output with a bounded inline observation
 * so settlement persists the complete text to ArtifactService. */
export const attachFullObservationText = (
  observation: BoundedObservation,
  fullText: string,
): BoundedObservation => {
  fullObservationTextStore.set(observation, fullText);
  return observation;
};

export const getFullObservationText = (
  observation: BoundedObservation,
): string => fullObservationTextStore.get(observation) ?? observation.text;

export const bounded = (
  text: string,
  limit = DEFAULT_TOOL_OBSERVATION_LIMIT,
): BoundedObservation => {
  const observation: BoundedObservation = {
    text: text.length > limit ? text.slice(0, limit) : text,
    truncated: text.length > limit,
  };
  if (text.length > limit) {
    attachFullObservationText(observation, text);
  }
  return observation;
};

export const truncateHeadTail = (
  text: string,
  maxChars: number,
  options: { readonly headRatio?: number } = {},
): {
  readonly text: string;
  readonly truncated: boolean;
  readonly headChars: number;
} => {
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) {
    return { text, truncated: false, headChars: text.length };
  }
  if (limit === 0) {
    return { text: "", truncated: true, headChars: 0 };
  }
  const headRatio = Math.min(Math.max(options.headRatio ?? 0.5, 0), 1);
  const sampleMarker = `\n...[truncated ${text.length} chars]...\n`;
  if (limit <= sampleMarker.length) {
    return { text: text.slice(0, limit), truncated: true, headChars: limit };
  }
  const available = limit - sampleMarker.length;
  const headChars = Math.floor(available * headRatio);
  const tailChars = available - headChars;
  const omitted = text.length - headChars - tailChars;
  const marker = `\n...[truncated ${omitted} chars]...\n`;
  const head = headChars > 0 ? text.slice(0, headChars) : "";
  const tail = tailChars > 0 ? text.slice(text.length - tailChars) : "";
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    headChars,
  };
};

/** Serialize a structured tool payload into a guaranteed-valid JSON string
 * within the inline observation budget, while attaching the full unabridged
 * raw output for ArtifactService persistence. */
export const boundedJsonObservation = (
  buildPayload: (textBudget: number) => {
    readonly value: unknown;
    readonly truncated: boolean;
  },
  options: {
    readonly fullRawText: string;
    readonly maxChars?: number;
  },
): BoundedObservation => {
  const maxChars = options.maxChars ?? DEFAULT_TOOL_OBSERVATION_LIMIT;
  let budget = maxChars;
  let serialized = "";
  let truncated = false;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const built = buildPayload(budget);
    serialized = JSON.stringify(built.value);
    truncated = built.truncated;
    if (serialized.length <= maxChars) {
      return attachFullObservationText(
        { text: serialized, truncated },
        options.fullRawText,
      );
    }
    if (budget <= 0) break;
    const ratio = maxChars / serialized.length;
    const nextBudget = Math.min(
      budget - 1,
      Math.max(0, Math.floor(budget * ratio * 0.85)),
    );
    budget = nextBudget;
  }
  const fallback = buildPayload(0);
  const fallbackText = JSON.stringify(fallback.value);
  return attachFullObservationText(
    {
      text:
        fallbackText.length <= maxChars
          ? fallbackText
          : JSON.stringify({ truncated: true }),
      truncated: true,
    },
    options.fullRawText,
  );
};

export const denialReason = (reasonCode: NoEffectDenialCode): string => {
  switch (reasonCode) {
    case "InvocationAuthorityDenied":
      return "tool authority denied";
    case "ApprovalRequired":
      return "approval required";
    case "ApprovalRejected":
      return "approval rejected";
    case "ApprovalNotFound":
      return "approval not found";
    case "ApprovalMismatch":
      return "approval does not match this invocation";
    case "ApprovalExpired":
      return "approval expired";
    case "ApprovalConsumedByOtherInvocation":
      return "approval was consumed by another invocation";
    case "ResourceResolutionDenied":
      return "tool resource could not be resolved";
    case "ResourceAdmissionDenied":
      return "tool resource admission denied";
    case "ApprovalNoLongerAuthorized":
      return "approval is no longer authorized";
    case "ProcessExecutionDisabled":
      return "Process execution is disabled for this daemon; the action was not started.";
    case "NativeOsTupleUnavailable":
      return "No qualified Native OS process tuple is available; the action was not started.";
  }
};

/** Preserve an already-committed human Reject across later replay. Expiry is
 * a transition from Pending/Approved, never a reinterpretation of Rejected. */
export const executableApprovalTerminalDenial = (
  approval: Pick<ExecutableApprovalRecord, "state" | "expiresAt">,
  now: string,
): "ApprovalRejected" | "ApprovalExpired" | null => {
  if (approval.state === "Rejected") return "ApprovalRejected";
  if (approval.state === "Expired" || approval.expiresAt <= now) {
    return "ApprovalExpired";
  }
  return null;
};

export const V39_RESOURCE_RESOLUTION_STALE = {
  _tag: "ResourceResolutionStale",
} as const;

export const denied = (
  reasonCode: NoEffectDenialCode,
  detail?: string | null,
): CanonicalToolObservation => {
  const base = denialReason(reasonCode);
  const trimmed = typeof detail === "string" ? detail.trim() : "";
  return {
    _tag: "Denied",
    reasonCode,
    reason: trimmed.length > 0 ? `${base}: ${trimmed}` : base,
  };
};

export const approvalDenialCode = (reason: string): NoEffectDenialCode => {
  if (reason === "approval already consumed") {
    return "ApprovalConsumedByOtherInvocation";
  }
  if (reason === "approval expired") return "ApprovalExpired";
  return "ApprovalMismatch";
};

export const reconciliationRetryDenialReasonCode = (
  reasonCode: NoEffectDenialCode,
): "ApprovalNoLongerAuthorized" | "AuthoritySnapshotChanged" =>
  reasonCode === "ApprovalRequired" ||
  reasonCode === "ApprovalRejected" ||
  reasonCode === "ApprovalNotFound" ||
  reasonCode === "ApprovalMismatch" ||
  reasonCode === "ApprovalExpired" ||
  reasonCode === "ApprovalConsumedByOtherInvocation" ||
  reasonCode === "ApprovalNoLongerAuthorized"
    ? "ApprovalNoLongerAuthorized"
    : "AuthoritySnapshotChanged";

export const isLeaseFencingRejected = (
  cause: unknown,
): cause is LeaseFencingRejected =>
  typeof cause === "object" &&
  cause !== null &&
  "_tag" in cause &&
  cause._tag === "LeaseFencingRejected";

export const hasCompleteExecutionFence = (fence: unknown): boolean => {
  if (typeof fence !== "object" || fence === null) return false;
  const value = fence as Record<string, unknown>;
  return (
    typeof value.executionId === "string" &&
    value.executionId.length > 0 &&
    typeof value.workerId === "string" &&
    value.workerId.length > 0 &&
    typeof value.workerIncarnationId === "string" &&
    value.workerIncarnationId.length > 0 &&
    typeof value.fencingGeneration === "number" &&
    Number.isInteger(value.fencingGeneration) &&
    value.fencingGeneration >= 0
  );
};

export const isV39ResourceResolutionStale = (
  cause: unknown,
): cause is typeof V39_RESOURCE_RESOLUTION_STALE =>
  typeof cause === "object" &&
  cause !== null &&
  "_tag" in cause &&
  cause._tag === V39_RESOURCE_RESOLUTION_STALE._tag;

export const operationalFailure =
  (
    stage: import("@arbor/ports").ToolRuntimeOperationalStage,
    invocationRef: string,
  ) =>
  (cause: unknown): ToolRuntimeError => ({
    _tag: "ToolRuntimeOperationalFailure",
    stage,
    effectDisposition:
      stage === "Executor" || stage === "SettlementJournal"
        ? "OutcomeUncertain"
        : "NotStarted",
    invocationRef,
    cause,
  });
