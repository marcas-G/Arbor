import type { ExecutionId } from "@arbor/domain";
import {
  type ReadmissionGateIntegrityFailure,
  type ReadmissionSourceKind,
  TERMINAL_PROVIDER_FAILURE_KINDS,
  type TerminalProviderFailureKind,
  type WorkReadmissionGateStoreService,
} from "@arbor/ports";
import { hasValidOutcomeUnknownSettlement } from "./outcome-unknown.js";

type WorkReadmissionGateInput = Parameters<
  WorkReadmissionGateStoreService["hasBlockingSource"]
>[0];

export interface TargetRow {
  readonly work_id: string;
  readonly project_id: string;
  readonly workspace_id: string;
  readonly revision: number;
}

export interface ExecutionRow {
  readonly execution_id: string;
  readonly project_id: string;
  readonly binding_kind: string;
  readonly workspace_id: string;
  readonly session_id: string;
  readonly admitted_at: string;
  readonly episode_kind: string | null;
  readonly episode_ref: string | null;
  readonly episode_revision: number | null;
  readonly settlement_kind: string | null;
  readonly settlement_json: string | null;
  readonly settled_at: string | null;
  readonly stop_requested_at: string | null;
  readonly episode_json: string | null;
}

export interface TerminalStepRow {
  readonly logical_step_no: number;
  readonly repair_attempt: number;
  readonly provider_turn_id: string;
  readonly manifest_id: string | null;
  readonly state: string;
  readonly settlement_json: string | null;
}

export interface TerminalTurnRow {
  readonly provider_turn_id: string;
  readonly execution_id: string;
  readonly session_id: string;
  readonly manifest_id: string | null;
  readonly output_contract_ref: string;
  readonly settled_at: string | null;
  readonly finish_reason: string | null;
  readonly manifest_execution_id: string | null;
  readonly manifest_session_id: string | null;
  readonly manifest_provider_turn_id: string | null;
  readonly compiled_request_hash: string | null;
  readonly manifest_json: string | null;
}

export interface TerminalAttemptRow {
  readonly attempt_no: number;
  readonly settled_at: string | null;
  readonly outcome: string;
  readonly provider_error_kind: string | null;
  readonly failure_taxonomy_version: string;
  readonly retry_decision: string | null;
}

export interface ExecutionScopeRow {
  readonly execution_id: string;
  readonly project_id: string;
  readonly workspace_id: string;
}

export interface FactRow {
  readonly attention_fact_id: string;
  readonly event_id: string;
  readonly project_id: string;
  readonly execution_id: string;
  readonly target_workspace_id: string;
  readonly logical_action_id: string;
  readonly failure_code: string;
  readonly fact_kind: "DeliverReplayFact" | "AssignWorkBindingFact";
  readonly detail_id: string;
}

export interface EventRow {
  readonly event_id: string;
  readonly project_id: string;
  readonly event_type: string;
  readonly event_version: number;
  readonly aggregate_ref: string;
  readonly correlation_ref: string | null;
  readonly payload_json: string;
}

export interface Episode {
  readonly _tag: string;
  readonly workId?: string;
  readonly targetWorkRevision?: number;
}

export type IntegrityMaker = (
  reasonCode: ReadmissionGateIntegrityFailure["reasonCode"],
  executionId?: ExecutionId,
  sourceKind?: ReadmissionSourceKind,
) => ReadmissionGateIntegrityFailure;

export const makeIntegrityFactory =
  (input: WorkReadmissionGateInput): IntegrityMaker =>
  (reasonCode, executionId, sourceKind) => ({
    _tag: "ReadmissionGateIntegrityFailure",
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    workId: input.workId,
    requestedWorkRevision: input.workRevision,
    ...(executionId === undefined ? {} : { executionId }),
    ...(sourceKind === undefined ? {} : { sourceKind }),
    reasonCode,
  });

export const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export const decodeJson = (value: string): unknown =>
  JSON.parse(value) as unknown;

const matchesWorkspaceEpisodeFields = (
  row: ExecutionRow,
  value: Record<string, unknown>,
  tag: string,
): boolean => {
  switch (tag) {
    case "WorkEpisode":
      return (
        typeof value.workId === "string" &&
        typeof value.targetWorkRevision === "number" &&
        Number.isSafeInteger(value.targetWorkRevision) &&
        value.targetWorkRevision >= 0 &&
        row.binding_kind === "workspace" &&
        row.episode_kind === "WorkEpisode" &&
        row.episode_ref === value.workId &&
        Number(row.episode_revision) === value.targetWorkRevision
      );
    case "ConversationResponseEpisode":
      return (
        typeof value.messageId === "string" &&
        typeof value.responseJobRevision === "number" &&
        Number.isSafeInteger(value.responseJobRevision) &&
        row.binding_kind === "workspace" &&
        row.episode_kind === tag &&
        row.episode_ref === value.messageId &&
        Number(row.episode_revision) === value.responseJobRevision
      );
    case "InboxEpisode":
      return (
        typeof value.entryKey === "string" &&
        typeof value.inputKind === "string" &&
        row.binding_kind === "workspace" &&
        row.episode_kind === tag &&
        row.episode_ref === value.entryKey &&
        Number(row.episode_revision) === 0
      );
    case "DecisionEpisode":
      return (
        typeof value.decisionId === "string" &&
        value.decisionKind === "SelectCurrentWork" &&
        typeof value.requestRevision === "number" &&
        Number.isSafeInteger(value.requestRevision) &&
        row.binding_kind === "workspace" &&
        row.episode_kind === tag &&
        row.episode_ref === value.decisionId &&
        Number(row.episode_revision) === value.requestRevision
      );
    case "ExecutionBoundEpisode":
      return (
        typeof value.executionId === "string" &&
        value.executionId === row.execution_id &&
        row.binding_kind === "execution_bound"
      );
    default:
      return false;
  }
};

export const exactEpisode = (
  row: ExecutionRow,
):
  | { readonly episode: Episode; readonly reason?: never }
  | {
      readonly episode?: never;
      readonly reason: "EpisodeMalformed" | "EpisodeVersionUnsupported";
    } => {
  if (row.episode_json === null) {
    return { reason: "EpisodeMalformed" };
  }
  let parsed: unknown;
  try {
    parsed = decodeJson(row.episode_json);
  } catch {
    return { reason: "EpisodeMalformed" };
  }
  const value = record(parsed);
  if (value === null || typeof value._tag !== "string") {
    return { reason: "EpisodeMalformed" };
  }
  if (
    ![
      "WorkEpisode",
      "ConversationResponseEpisode",
      "InboxEpisode",
      "DecisionEpisode",
      "ExecutionBoundEpisode",
      "LegacyAmbiguousEpisode",
    ].includes(value._tag)
  ) {
    return { reason: "EpisodeVersionUnsupported" };
  }
  if (!matchesWorkspaceEpisodeFields(row, value, value._tag)) {
    return { reason: "EpisodeMalformed" };
  }
  return { episode: value as unknown as Episode };
};

const BLOCKING_CONTROLLED_INTERRUPTION_REASONS = new Set([
  "RuntimeSafetyStop",
  "UnknownTool",
  "StaleToolRegistration",
  "ControlActionHandlerRejected",
]);

export const isTurnBudgetHandoff = (row: ExecutionRow): boolean => {
  if (row.settled_at === null || row.settlement_kind !== "Interrupted") {
    return false;
  }
  const value = record(decodeJson(row.settlement_json ?? ""));
  const result = record(value?.result);
  return (
    result?._tag === "ControlledInterruption" &&
    result.reason === "turn_budget_handoff"
  );
};

export const runtimeSafetyStop = (row: ExecutionRow): boolean => {
  if (row.settled_at === null || row.settlement_kind !== "Interrupted")
    return false;
  let value: Record<string, unknown> | null;
  try {
    value = record(decodeJson(row.settlement_json ?? ""));
  } catch {
    throw new Error("SettlementMalformed");
  }
  if (value === null || value._tag !== "Interrupted") {
    throw new Error("SettlementMalformed");
  }
  const result = record(value.result);
  if (result?._tag === "StopRequested") {
    if (row.stop_requested_at === null) {
      throw new Error("SettlementMalformed");
    }
    // Hold readmission for durable WorkEpisode StopRequested settlements, while
    // keeping legacy StopRequested rows without agent_execution_state outside
    // the gate so restart continuity does not fail closed with missing episode state.
    return row.episode_json !== null;
  }
  if (
    result?._tag !== "ControlledInterruption" ||
    typeof result.reason !== "string"
  ) {
    throw new Error("SettlementMalformed");
  }
  return (
    BLOCKING_CONTROLLED_INTERRUPTION_REASONS.has(result.reason) ||
    result.reason.startsWith("SessionContextBlocked:")
  );
};

export const blockingExecutionFailure = (row: ExecutionRow): boolean => {
  if (row.settled_at === null || row.settlement_kind !== "Failed") return false;
  let value: Record<string, unknown> | null;
  try {
    value = record(decodeJson(row.settlement_json ?? ""));
  } catch {
    throw new Error("SettlementMalformed");
  }
  const failure = record(value?.failure);
  if (
    value?._tag !== "Failed" ||
    failure?._tag !== "ExecutionFailure" ||
    typeof failure.reason !== "string"
  ) {
    throw new Error("SettlementMalformed");
  }
  return (
    failure.reason === "max turns reached" ||
    failure.reason.startsWith("ProviderExecutionTimedOut:")
  );
};

export const outcomeUnknown = (row: ExecutionRow): boolean =>
  hasValidOutcomeUnknownSettlement(
    row.settlement_kind,
    row.settlement_json,
    row.settled_at,
  );

export const terminalProviderFailureKind = (
  row: ExecutionRow,
): TerminalProviderFailureKind | null => {
  if (row.settled_at === null || row.settlement_kind !== "Failed") return null;
  let value: Record<string, unknown> | null;
  try {
    value = record(decodeJson(row.settlement_json ?? ""));
  } catch {
    throw new Error("SettlementMalformed");
  }
  const failure = record(value?.failure);
  if (
    value?._tag !== "Failed" ||
    failure?._tag !== "ExecutionFailure" ||
    typeof failure.reason !== "string"
  ) {
    throw new Error("SettlementMalformed");
  }
  const prefix = "ProviderFailure:";
  if (!failure.reason.startsWith(prefix)) return null;
  const kind = failure.reason.slice(prefix.length);
  return (TERMINAL_PROVIDER_FAILURE_KINDS as ReadonlyArray<string>).includes(
    kind,
  )
    ? (kind as TerminalProviderFailureKind)
    : null;
};

export const unknownProviderFailureSettlement = (
  row: ExecutionRow,
): boolean => {
  if (row.settled_at === null || row.settlement_kind !== "Failed") return false;
  let value: Record<string, unknown> | null;
  try {
    value = record(decodeJson(row.settlement_json ?? ""));
  } catch {
    throw new Error("SettlementMalformed");
  }
  const failure = record(value?.failure);
  return (
    value?._tag === "Failed" &&
    failure?._tag === "ExecutionFailure" &&
    failure.reason === "ProviderFailure:UnknownProviderFailure"
  );
};

export const isCanonicalUtc = (value: string): boolean => {
  const millis = Date.parse(value);
  return Number.isFinite(millis) && new Date(millis).toISOString() === value;
};

export const isFailureCode = (
  kind: FactRow["fact_kind"],
  code: string,
): boolean =>
  kind === "DeliverReplayFact"
    ? [
        "LegacyMessageMissingEvent",
        "LegacyEventMissingMessage",
        "LegacyMessageBindingMismatch",
        "LegacyInboxConflict",
        "PriorReceiptDecodeMismatch",
        "PriorReceiptResultMismatch",
        "RejectedReceiptEffectConflict",
        "PriorReceiptEffectConflict",
      ].includes(code)
    : [
        "LegacyUnbound",
        "MissingBinding",
        "DuplicateBinding",
        "MalformedBinding",
        "RefMismatch",
        "AuthorityMismatch",
        "ForeignTarget",
        "PlacementMismatch",
        "SourceActionMismatch",
        "ReceiptMismatch",
        "WorkMismatch",
        "ProvenanceMismatch",
        "EventMismatch",
        "CommitLifecycleMismatch",
      ].includes(code);
