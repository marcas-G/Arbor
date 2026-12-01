import {
  decodeCanonicalExecutionEpisodeBinding,
  type EventId,
  type ExecutionId,
  encodeExecutionEpisodeBinding,
  type ProjectId,
  type SandboxProfile,
  type SandboxProviderId,
  type WorkspaceId,
} from "@arbor/domain";
import {
  type RecordSandboxProviderUnavailableInput,
  type SandboxProviderUnavailableFactV1,
  type SandboxProviderUnavailableStoreError,
  sha256Hex,
} from "@arbor/ports";

export interface FactDbRow {
  readonly attention_fact_id: string;
  readonly event_id: string;
  readonly project_id: string;
  readonly execution_id: string;
  readonly workspace_id: string;
  readonly episode_binding_json: string;
  readonly policy_revision: number;
  readonly policy_digest: string;
  readonly profile_id: string;
  readonly provider_id: string;
  readonly provider_version: string;
  readonly probe_evidence_ref: string | null;
  readonly failure_code: string;
  readonly first_detected_at: string;
}

export const FACT_COLUMNS = `attention_fact_id, event_id, project_id, execution_id,
  workspace_id, episode_binding_json, policy_revision, policy_digest,
  profile_id, provider_id, provider_version, probe_evidence_ref, failure_code,
  first_detected_at`;
export const digestPattern = /^[0-9a-f]{64}$/u;
export const profiles: ReadonlyArray<string> = [
  "ReadOnly",
  "WorkspaceWrite",
  "FullAccess",
];

export const canonicalUtc = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return (
    Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
  );
};

export const validFailureCode = (value: string): boolean => {
  const bytes = new TextEncoder().encode(value).length;
  return (
    bytes > 0 && bytes <= 128 && value.trim() === value && value.length > 0
  );
};

export const sandboxProviderUnavailableFactIdV1 = (
  executionId: string,
  policyRevision: number,
): string =>
  `att_${sha256Hex(
    JSON.stringify({ version: 1, executionId, policyRevision }),
  )}`;

export const toFact = (row: FactDbRow): SandboxProviderUnavailableFactV1 => {
  const episodeBinding = decodeCanonicalExecutionEpisodeBinding(
    row.episode_binding_json,
  );
  const invalid: Array<string> = [];
  if (
    episodeBinding === undefined ||
    encodeExecutionEpisodeBinding(episodeBinding) !== row.episode_binding_json
  )
    invalid.push("episodeBinding");
  if (!Number.isSafeInteger(row.policy_revision) || row.policy_revision < 1)
    invalid.push("policyRevision");
  if (!digestPattern.test(row.policy_digest)) invalid.push("policyDigest");
  if (!profiles.includes(row.profile_id)) invalid.push("profileId");
  if (
    row.provider_id.trim() !== row.provider_id ||
    row.provider_id.length === 0
  )
    invalid.push("providerId");
  if (
    row.provider_version.trim() !== row.provider_version ||
    row.provider_version.length === 0
  )
    invalid.push("providerVersion");
  if (
    row.probe_evidence_ref !== null &&
    (row.probe_evidence_ref.trim() !== row.probe_evidence_ref ||
      row.probe_evidence_ref.length === 0)
  )
    invalid.push("probeEvidenceRef");
  if (!validFailureCode(row.failure_code)) invalid.push("failureCode");
  if (!canonicalUtc(row.first_detected_at)) invalid.push("firstDetectedAt");
  if (
    row.attention_fact_id !==
    sandboxProviderUnavailableFactIdV1(row.execution_id, row.policy_revision)
  )
    invalid.push("attentionFactId");
  if (row.event_id.length === 0) invalid.push("eventId");
  if (invalid.length > 0) {
    throw new TypeError(
      `persisted sandbox provider unavailable fact malformed: ${invalid.join(",")}`,
    );
  }
  if (episodeBinding === undefined) {
    throw new TypeError(
      "persisted sandbox provider unavailable episode binding is invalid",
    );
  }
  return {
    attentionFactId: row.attention_fact_id,
    eventId: row.event_id as EventId,
    projectId: row.project_id as ProjectId,
    executionId: row.execution_id as ExecutionId,
    workspaceId: row.workspace_id as WorkspaceId,
    episodeBinding,
    policyRevision: row.policy_revision,
    policyDigest: row.policy_digest,
    profileId: row.profile_id as SandboxProfile,
    providerId: row.provider_id as SandboxProviderId,
    providerVersion: row.provider_version,
    probeEvidenceRef: row.probe_evidence_ref,
    failureCode: row.failure_code,
    firstDetectedAt: row.first_detected_at,
  };
};

export const rowMatchesInput = (
  fact: SandboxProviderUnavailableFactV1,
  input: RecordSandboxProviderUnavailableInput,
): boolean => {
  const { outcome } = input;
  return (
    fact.projectId === outcome.projectId &&
    fact.executionId === outcome.executionId &&
    fact.workspaceId === outcome.workspaceId &&
    encodeExecutionEpisodeBinding(fact.episodeBinding) ===
      encodeExecutionEpisodeBinding(outcome.episodeBinding) &&
    fact.policyRevision === outcome.policyRevision &&
    fact.policyDigest === outcome.policyDigest &&
    fact.profileId === outcome.profileId &&
    fact.providerId === outcome.providerId &&
    fact.providerVersion === outcome.providerVersion &&
    fact.probeEvidenceRef === outcome.probeEvidenceRef &&
    fact.failureCode === outcome.failureCode
  );
};

export const invariant = (
  reason: string,
): SandboxProviderUnavailableStoreError => ({
  _tag: "SandboxProviderUnavailableFactInvariantConflict",
  reason,
});
