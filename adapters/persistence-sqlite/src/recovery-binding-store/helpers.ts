import type { ToolInvocationId } from "@arbor/domain";
import {
  type RepositoryFailure,
  type SelectedV39EffectAttempt,
  type SelectedV39RecoveryEvidence,
  verifyRecoveryBindingV1,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { persistenceCorruption } from "../repository-error.js";

type RecoveryEvidenceStoreError = RepositoryFailure<"RecoveryEvidenceStore">;

export interface SelectedRecoveryRow {
  readonly recovery_binding_state: string;
  readonly recovery_binding_sha256: string | null;
  readonly settlement_provenance: string | null;
  readonly selected_attempt_no: number | null;
  readonly selected_fact_id: string | null;
  readonly binding_version: number | null;
  readonly canonical_binding_json: string | null;
  readonly stored_binding_sha256: string | null;
  readonly attempt_no: number | null;
  readonly admission_state: string | null;
  readonly attempt_binding_sha256: string | null;
  readonly tool_definition_hash: string | null;
  readonly side_effect_semantics: string | null;
  readonly profile_id: string | null;
  readonly profile_version: string | null;
  readonly profile_hash: string | null;
  readonly profile_protocol: string | null;
  readonly effect_key: string | null;
  readonly admitted_at: string | null;
  readonly admission_source: string | null;
  readonly admission_time_precision: string | null;
  readonly fact_id: string | null;
  readonly fact_invocation_id: string | null;
  readonly fact_attempt_no: number | null;
  readonly fact_binding_sha256: string | null;
  readonly fact_profile_hash: string | null;
  readonly fact_effect_key: string | null;
  readonly fact_origin: string | null;
  readonly legacy_reason: string | null;
  readonly fact_disposition: string | null;
  readonly outcome: string | null;
  readonly reason_code: string | null;
  readonly evidence_ref: string | null;
  readonly evidence_sha256: string | null;
  readonly result_ref: string | null;
  readonly observed_at: string | null;
}

export interface LatestAttemptRow {
  readonly recovery_binding_state: string;
  readonly recovery_binding_sha256: string | null;
  readonly binding_version: number | null;
  readonly canonical_binding_json: string | null;
  readonly stored_binding_sha256: string | null;
  readonly attempt_no: number | null;
  readonly admission_state: string | null;
  readonly attempt_binding_sha256: string | null;
  readonly tool_definition_hash: string | null;
  readonly side_effect_semantics: string | null;
  readonly profile_id: string | null;
  readonly profile_version: string | null;
  readonly profile_hash: string | null;
  readonly profile_protocol: string | null;
  readonly effect_key: string | null;
  readonly admitted_at: string | null;
  readonly admission_source: string | null;
  readonly admission_time_precision: string | null;
}

export interface BindingRow {
  readonly recovery_binding_state: string;
  readonly recovery_binding_sha256: string | null;
  readonly effect_admission_state: string;
  readonly settled_at: string | null;
  readonly binding_version: number | null;
  readonly canonical_binding_json: string | null;
  readonly binding_sha256: string | null;
}

export interface DeniedUnboundRow {
  readonly recovery_binding_state: string;
  readonly recovery_binding_sha256: string | null;
  readonly effect_admission_state: string;
  readonly settlement_provenance: string | null;
  readonly settled_at: string | null;
  readonly settlement_kind: string | null;
  readonly result_ref: string | null;
  readonly selected_attempt_no: number | null;
  readonly selected_fact_id: string | null;
  readonly binding_invocation_id: string | null;
}

export const isAdmissionSource = (
  value: string | null,
): value is "P36Backfill" | "P39Claim" | "P39Admission" =>
  value === "P36Backfill" || value === "P39Claim" || value === "P39Admission";

export const isAdmissionTimePrecision = (
  value: string | null,
): value is "NotAdmitted" | "TransactionTimestamp" | "UnknownLegacy" =>
  value === "NotAdmitted" ||
  value === "TransactionTimestamp" ||
  value === "UnknownLegacy";

export const isSideEffectSemantics = (
  value: string | null,
): value is "ReadOnly" | "Idempotent" | "Reconcilable" | "NonIdempotent" =>
  value === "ReadOnly" ||
  value === "Idempotent" ||
  value === "Reconcilable" ||
  value === "NonIdempotent";

export const isOutcome = (
  value: string | null,
): value is "NotOccurred" | "Occurred" | "StillUnknown" =>
  value === "NotOccurred" || value === "Occurred" || value === "StillUnknown";

const corrupt = (
  reason: string,
): Effect.Effect<never, RecoveryEvidenceStoreError> =>
  Effect.fail(
    persistenceCorruption("RecoveryEvidenceStore", "find-selected", reason),
  );

export const decodeLatestAttemptRow = (
  invocationId: ToolInvocationId,
  row: LatestAttemptRow | undefined,
): Effect.Effect<
  Option.Option<SelectedV39EffectAttempt>,
  RecoveryEvidenceStoreError
> => {
  if (row === undefined) return Effect.succeed(Option.none());
  if (
    row.recovery_binding_state !== "Bound" ||
    row.recovery_binding_sha256 === null ||
    row.binding_version !== 1 ||
    row.canonical_binding_json === null ||
    row.stored_binding_sha256 !== row.recovery_binding_sha256 ||
    (row.attempt_no !== 0 && row.attempt_no !== 1) ||
    (row.admission_state !== "NotAdmitted" &&
      row.admission_state !== "MayHaveStarted") ||
    row.attempt_binding_sha256 !== row.recovery_binding_sha256 ||
    row.tool_definition_hash === null ||
    !isSideEffectSemantics(row.side_effect_semantics) ||
    row.profile_id === null ||
    row.profile_version === null ||
    row.profile_hash === null ||
    row.profile_protocol === null ||
    row.effect_key === null ||
    !row.admission_source ||
    !row.admission_time_precision
  ) {
    return corrupt("latest P39 attempt is not a complete bound profile tuple");
  }
  const binding = verifyRecoveryBindingV1({
    invocationId,
    canonicalJson: row.canonical_binding_json,
    bindingSha256: row.recovery_binding_sha256,
  });
  if (
    binding === null ||
    binding.value.profileId !== row.profile_id ||
    binding.value.profileVersion !== row.profile_version ||
    binding.value.profileHash !== row.profile_hash ||
    binding.value.profileProtocol !== row.profile_protocol ||
    binding.value.effectKey !== row.effect_key ||
    binding.value.toolDefinitionHash !== row.tool_definition_hash ||
    binding.value.sideEffectSemantics !== row.side_effect_semantics
  ) {
    return corrupt(
      "latest P39 attempt conflicts with its canonical RecoveryBinding",
    );
  }
  return Effect.succeed(
    Option.some({
      invocationId,
      attemptNo: row.attempt_no as 0 | 1,
      admissionState: row.admission_state as "NotAdmitted" | "MayHaveStarted",
      bindingSha256: row.attempt_binding_sha256,
      toolDefinitionHash: row.tool_definition_hash,
      sideEffectSemantics: row.side_effect_semantics,
      profileId: row.profile_id,
      profileVersion: row.profile_version,
      profileHash: row.profile_hash,
      profileProtocol: row.profile_protocol,
      effectKey: row.effect_key,
      admittedAt: row.admitted_at,
      admissionSource:
        row.admission_source as SelectedV39EffectAttempt["admissionSource"],
      admissionTimePrecision:
        row.admission_time_precision as SelectedV39EffectAttempt["admissionTimePrecision"],
    } satisfies SelectedV39EffectAttempt),
  );
};

export const decodeSelectedRecoveryRow = (
  invocationId: ToolInvocationId,
  row: SelectedRecoveryRow | undefined,
): Effect.Effect<
  Option.Option<SelectedV39RecoveryEvidence>,
  RecoveryEvidenceStoreError
> => {
  if (row === undefined) return Effect.succeed(Option.none());
  if (row.selected_attempt_no === null && row.selected_fact_id === null) {
    return Effect.succeed(Option.none());
  }
  const tupleValid =
    row.selected_attempt_no !== null &&
    row.selected_fact_id !== null &&
    row.recovery_binding_state === "Bound" &&
    row.settlement_provenance === "Reconciliation" &&
    row.recovery_binding_sha256 !== null &&
    row.binding_version === 1 &&
    row.canonical_binding_json !== null &&
    (row.selected_attempt_no === 0 || row.selected_attempt_no === 1) &&
    row.stored_binding_sha256 === row.recovery_binding_sha256 &&
    row.attempt_no === row.selected_attempt_no &&
    row.admission_state === "MayHaveStarted" &&
    row.attempt_binding_sha256 === row.recovery_binding_sha256 &&
    row.tool_definition_hash !== null &&
    isSideEffectSemantics(row.side_effect_semantics) &&
    row.profile_id !== null &&
    row.profile_version !== null &&
    row.profile_hash !== null &&
    row.profile_protocol !== null &&
    row.effect_key !== null &&
    row.admitted_at !== null &&
    row.admission_source === "P39Admission" &&
    row.admission_time_precision === "TransactionTimestamp";
  const factValid =
    tupleValid &&
    row.fact_id === row.selected_fact_id &&
    row.fact_invocation_id === invocationId &&
    row.fact_attempt_no === row.selected_attempt_no &&
    row.fact_binding_sha256 === row.recovery_binding_sha256 &&
    row.fact_profile_hash === row.profile_hash &&
    row.fact_effect_key === row.effect_key &&
    row.fact_origin === "ProfileReconciliation" &&
    row.legacy_reason === null &&
    row.fact_disposition === "RecoveryInput" &&
    isOutcome(row.outcome) &&
    row.observed_at !== null &&
    isAdmissionSource(row.admission_source) &&
    isAdmissionTimePrecision(row.admission_time_precision);
  if (!factValid) {
    return corrupt(
      "selected invocation, binding, effect attempt, and fact do not form one exact P39 tuple",
    );
  }
  const binding = verifyRecoveryBindingV1({
    invocationId,
    canonicalJson: row.canonical_binding_json as string,
    bindingSha256: row.recovery_binding_sha256 as string,
  });
  if (
    binding === null ||
    binding.value.profileId !== row.profile_id ||
    binding.value.profileVersion !== row.profile_version ||
    binding.value.profileHash !== row.profile_hash ||
    binding.value.profileProtocol !== row.profile_protocol ||
    binding.value.effectKey !== row.effect_key ||
    binding.value.toolDefinitionHash !== row.tool_definition_hash ||
    binding.value.sideEffectSemantics !== row.side_effect_semantics
  ) {
    return corrupt(
      "selected P39 evidence has an invalid or inconsistent RecoveryBindingV1",
    );
  }
  return Effect.succeed(
    Option.some({
      binding,
      attempt: {
        invocationId,
        attemptNo: row.attempt_no as 0 | 1,
        admissionState: "MayHaveStarted" as const,
        bindingSha256: row.attempt_binding_sha256 as string,
        toolDefinitionHash: row.tool_definition_hash as string,
        sideEffectSemantics: row.side_effect_semantics as
          | "ReadOnly"
          | "Idempotent"
          | "Reconcilable"
          | "NonIdempotent",
        profileId: row.profile_id as string,
        profileVersion: row.profile_version as string,
        profileHash: row.profile_hash as string,
        profileProtocol: row.profile_protocol as string,
        effectKey: row.effect_key as string,
        admittedAt: row.admitted_at as string,
        admissionSource: "P39Admission" as const,
        admissionTimePrecision: "TransactionTimestamp" as const,
      },
      fact: {
        factId: row.fact_id as string,
        invocationId,
        attemptNo: row.fact_attempt_no as 0 | 1,
        bindingSha256: row.fact_binding_sha256 as string,
        profileHash: row.fact_profile_hash as string,
        effectKey: row.fact_effect_key as string,
        factOrigin: "ProfileReconciliation" as const,
        legacyReason: null,
        factDisposition: "RecoveryInput" as const,
        outcome: row.outcome as "NotOccurred" | "Occurred" | "StillUnknown",
        reasonCode: row.reason_code,
        evidenceRef: row.evidence_ref,
        evidenceSha256: row.evidence_sha256,
        resultRef: row.result_ref,
        observedAt: row.observed_at as string,
      },
    }),
  );
};
