import type {
  ConversationFailureDiagnostic,
  ConversationResponseStatus,
} from "@arbor/api-contracts";
import {
  encodeExecutionEpisodeBinding,
  type ProjectId,
  type SandboxPolicyAuthoritySnapshotV2,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  type AcceptanceRepository,
  type ActionApprovalStore,
  type AgentLoopStepStore,
  type AttentionProjectionStore,
  type BlobStorePort,
  type Clock,
  type CommandStore,
  type CurrentSandboxAuthoritySnapshotPort,
  type DeliverableRepository,
  type DependencyRepository,
  type DomainEventJournal,
  type EvidenceRepository,
  type ExecutableApprovalStore,
  type ExecutionRepository,
  type FormationFulfillmentStore,
  type FormationProposalStore,
  type LocalPlanStore,
  type MessageStore,
  type ProjectRepository,
  type ProviderTurnStore,
  type ReadmissionGateIntegrityFailure,
  type RecoveryAttentionFactStore,
  type RetryVerificationOriginRepository,
  type RunnableWorkSource,
  type SandboxOutcomeReadPort,
  type SandboxPolicyCandidateBoundaryReadPort,
  type SandboxPolicyDecisionStore,
  type SandboxPolicyRequirement,
  type SandboxPolicyRequirementReadPort,
  type SandboxProviderUnavailableStore,
  sameSandboxPolicyPreIntentRequirement,
  type ToolCatalogPort,
  type TransactionPort,
  type TransactionScope,
  type VerificationRepository,
  type WorkBlockerStore,
  type WorkReadmissionGateStore,
  type WorkRepository,
  type WorkspaceRepository,
  type WorkspaceSandboxAuthorizationStore,
  type WorkWaitStore,
} from "@arbor/ports";
import {
  type ProjectionIntegrityFailure,
  projectionReadError,
} from "@arbor/projection-runtime";
import { sanitizeSafeDiagnostic } from "@arbor/provider-runtime";
import { Effect, type Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

export interface ConversationJobViewRow {
  readonly message_id: string;
  readonly job_state: string | null;
  readonly job_revision: number | null;
  readonly active_execution_id: string | null;
  readonly next_attempt_no: number | null;
  readonly next_eligible_at: string | null;
  readonly attention_reason: string | null;
  readonly response_execution_id: string | null;
  readonly verification_id?: string | null;
  readonly verification_verdict?: string | null;
  readonly verification_rework_count?: number | null;
}

export const recordValue = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export const extractSafeDiagnosticFromAttempt = (
  transportMetadataJson: string | null,
  providerErrorKind: string | null,
): string | undefined => {
  if (transportMetadataJson !== null && transportMetadataJson.length > 0) {
    try {
      const parsed = recordValue(JSON.parse(transportMetadataJson));
      if (parsed !== null && typeof parsed.safeDiagnostic === "string") {
        const sanitized = sanitizeSafeDiagnostic(parsed.safeDiagnostic);
        if (sanitized !== undefined) return sanitized;
      }
    } catch {
      // Ignore malformed transport metadata and fall back to error kind.
    }
  }
  return sanitizeSafeDiagnostic(providerErrorKind);
};

export const SQLITE_IN_CHUNK_SIZE = 500;

export const chunkSqlParams = <T>(
  items: ReadonlyArray<T>,
  chunkSize = SQLITE_IN_CHUNK_SIZE,
): ReadonlyArray<ReadonlyArray<T>> => {
  if (items.length === 0) return [];
  const size = Math.max(1, chunkSize);
  const chunks: Array<ReadonlyArray<T>> = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
};

export const loadLatestDiagnosticsByMessage = (
  sql: Effect.Success<typeof SqlClient>,
  messageIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const diagnostics = new Map<string, string>();
    const uniqueIds = [...new Set(messageIds)];
    if (uniqueIds.length === 0) return diagnostics;
    const attemptRows = yield* withSerializedSqliteRead(
      sql,
      Effect.gen(function* () {
        const collected: Array<{
          message_id: string;
          provider_error_kind: string | null;
          transport_metadata_json: string | null;
        }> = [];
        for (const chunk of chunkSqlParams(uniqueIds)) {
          const batch = yield* sql.unsafe<{
            message_id: string;
            provider_error_kind: string | null;
            transport_metadata_json: string | null;
          }>(
            `SELECT ca.message_id, pa.provider_error_kind, pa.transport_metadata_json
             FROM conversation_attempts ca
             JOIN provider_turns pt ON pt.execution_id = ca.execution_id
             JOIN provider_attempts pa ON pa.provider_turn_id = pt.provider_turn_id
             WHERE ca.message_id IN (${chunk.map(() => "?").join(",")})
               AND pa.outcome IN ('TerminalFailure', 'RetryableFailure', 'TimedOut')
             ORDER BY ca.attempt_no DESC, pt.created_at DESC, pa.attempt_no DESC`,
            chunk,
          );
          collected.push(...batch);
        }
        return collected;
      }),
    );
    for (const attemptRow of attemptRows) {
      if (diagnostics.has(attemptRow.message_id)) continue;
      const diagnostic = extractSafeDiagnosticFromAttempt(
        attemptRow.transport_metadata_json,
        attemptRow.provider_error_kind,
      );
      if (diagnostic !== undefined) {
        diagnostics.set(attemptRow.message_id, diagnostic);
      }
    }
    return diagnostics;
  });

const parseFailureDiagnosticRow = (row: {
  readonly settlement_json: string | null;
  readonly model_ref: string | null;
  readonly provider_error_kind: string | null;
  readonly transport_metadata_json: string | null;
  readonly provider_attempts: number | null;
}): ConversationFailureDiagnostic | undefined => {
  let settlementErrorKind: string | undefined;
  let timeoutPhase: string | undefined;
  if (
    typeof row.settlement_json === "string" &&
    row.settlement_json.length > 0
  ) {
    try {
      const settlement = recordValue(JSON.parse(row.settlement_json));
      const failure = recordValue(settlement?.failure);
      const reason =
        settlement?._tag === "Failed" && typeof failure?.reason === "string"
          ? failure.reason
          : undefined;
      if (reason?.startsWith("ProviderFailure:")) {
        settlementErrorKind = reason.slice("ProviderFailure:".length);
      } else if (reason?.startsWith("ProviderExecutionTimedOut:")) {
        timeoutPhase = reason.slice("ProviderExecutionTimedOut:".length);
      }
    } catch {
      // Ignore malformed historical settlement payload in read-only diagnostic hint.
    }
  }

  let safeDiagnostic: string | undefined;
  let httpStatus: number | undefined;
  if (
    typeof row.transport_metadata_json === "string" &&
    row.transport_metadata_json.length > 0
  ) {
    try {
      const meta = recordValue(JSON.parse(row.transport_metadata_json));
      if (
        typeof meta?.safeDiagnostic === "string" &&
        meta.safeDiagnostic.length > 0
      ) {
        safeDiagnostic = sanitizeSafeDiagnostic(meta.safeDiagnostic);
      }
      if (
        typeof meta?.httpStatus === "number" &&
        Number.isInteger(meta.httpStatus) &&
        meta.httpStatus >= 100 &&
        meta.httpStatus <= 599
      ) {
        httpStatus = meta.httpStatus;
      }
    } catch {
      // Ignore malformed transport metadata JSON.
    }
  }
  if (httpStatus === undefined && safeDiagnostic !== undefined) {
    const httpMatch = /\bHTTP\s+(\d{3})\b|^http[-_\s:]?(\d{3})\b/iu.exec(
      safeDiagnostic,
    );
    const parsed = Number(httpMatch?.[1] ?? httpMatch?.[2]);
    if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) {
      httpStatus = parsed;
    }
  }

  const providerErrorKind =
    typeof row.provider_error_kind === "string" &&
    row.provider_error_kind.length > 0
      ? row.provider_error_kind
      : settlementErrorKind;
  const modelRef =
    typeof row.model_ref === "string" && row.model_ref.length > 0
      ? row.model_ref
      : undefined;
  const attemptsCount = Number(row.provider_attempts ?? 0);
  const providerAttempts =
    Number.isFinite(attemptsCount) && attemptsCount > 0
      ? attemptsCount
      : undefined;

  if (
    providerErrorKind === undefined &&
    safeDiagnostic === undefined &&
    httpStatus === undefined &&
    timeoutPhase === undefined &&
    modelRef === undefined &&
    providerAttempts === undefined
  ) {
    return undefined;
  }

  return {
    ...(providerErrorKind === undefined ? {} : { providerErrorKind }),
    ...(safeDiagnostic === undefined ? {} : { safeDiagnostic }),
    ...(httpStatus === undefined ? {} : { httpStatus }),
    ...(timeoutPhase === undefined ? {} : { timeoutPhase }),
    ...(modelRef === undefined ? {} : { modelRef }),
    ...(providerAttempts === undefined ? {} : { providerAttempts }),
  };
};

export const loadConversationFailureDiagnostics = (
  sql: Effect.Success<typeof SqlClient>,
  rows: ReadonlyArray<Pick<ConversationJobViewRow, "message_id" | "job_state">>,
) =>
  Effect.gen(function* () {
    const targetIds = [
      ...new Set(
        rows
          .filter(
            (row) =>
              row.job_state === "NeedsAttention" ||
              row.job_state === "RetryScheduled",
          )
          .map((row) => row.message_id),
      ),
    ];
    if (targetIds.length === 0) {
      return new Map<string, ConversationFailureDiagnostic>();
    }
    const diagRows = yield* withSerializedSqliteRead(
      sql,
      Effect.gen(function* () {
        const collected: Array<{
          readonly message_id: string;
          readonly settlement_json: string | null;
          readonly model_ref: string | null;
          readonly provider_error_kind: string | null;
          readonly transport_metadata_json: string | null;
          readonly provider_attempts: number | null;
        }> = [];
        for (const chunk of chunkSqlParams(targetIds)) {
          const batch = yield* sql.unsafe<{
            readonly message_id: string;
            readonly settlement_json: string | null;
            readonly model_ref: string | null;
            readonly provider_error_kind: string | null;
            readonly transport_metadata_json: string | null;
            readonly provider_attempts: number | null;
          }>(
            `WITH target_jobs AS (
               SELECT
                 job.message_id,
                 COALESCE(
                   job.active_execution_id,
                   (
                     SELECT ca.execution_id
                     FROM conversation_attempts ca
                     WHERE ca.message_id = job.message_id
                     ORDER BY ca.attempt_no DESC
                     LIMIT 1
                   )
                 ) AS last_execution_id
               FROM conversation_response_jobs job
               WHERE job.message_id IN (${chunk.map(() => "?").join(",")})
             )
             SELECT
               tj.message_id,
               e.settlement_json,
               (
                 SELECT pt.model_ref
                 FROM provider_turns pt
                 WHERE pt.execution_id = tj.last_execution_id
                 ORDER BY pt.created_at DESC, pt.provider_turn_id DESC
                 LIMIT 1
               ) AS model_ref,
               (
                 SELECT pa.provider_error_kind
                 FROM provider_turns pt
                 JOIN provider_attempts pa ON pa.provider_turn_id = pt.provider_turn_id
                 WHERE pt.execution_id = tj.last_execution_id
                 ORDER BY pt.created_at DESC, pa.attempt_no DESC
                 LIMIT 1
               ) AS provider_error_kind,
               (
                 SELECT pa.transport_metadata_json
                 FROM provider_turns pt
                 JOIN provider_attempts pa ON pa.provider_turn_id = pt.provider_turn_id
                 WHERE pt.execution_id = tj.last_execution_id
                 ORDER BY pt.created_at DESC, pa.attempt_no DESC
                 LIMIT 1
               ) AS transport_metadata_json,
               (
                 SELECT COUNT(*)
                 FROM conversation_attempts ca
                 JOIN provider_turns pt ON pt.execution_id = ca.execution_id
                 JOIN provider_attempts pa ON pa.provider_turn_id = pt.provider_turn_id
                 WHERE ca.message_id = tj.message_id
               ) AS provider_attempts
             FROM target_jobs tj
             LEFT JOIN executions e ON e.execution_id = tj.last_execution_id`,
            chunk,
          );
          collected.push(...batch);
        }
        return collected;
      }),
    );
    const out = new Map<string, ConversationFailureDiagnostic>();
    for (const row of diagRows) {
      const parsed = parseFailureDiagnosticRow(row);
      if (parsed !== undefined) {
        out.set(row.message_id, parsed);
      }
    }
    return out;
  });

export const answeredVerificationFieldsOf = (
  status: ConversationResponseStatus | undefined,
): {
  readonly verificationId?: string;
  readonly verificationVerdict?: "Pass" | "Fail" | "Unknown";
  readonly verificationReworkCount?: number;
} => {
  if (status?.state !== "Answered") return {};
  return {
    ...(status.verificationId !== undefined
      ? { verificationId: status.verificationId }
      : {}),
    ...(status.verificationVerdict !== undefined
      ? { verificationVerdict: status.verificationVerdict }
      : {}),
    ...(status.verificationReworkCount !== undefined
      ? { verificationReworkCount: status.verificationReworkCount }
      : {}),
  };
};

export const responseStatusOf = (
  row: ConversationJobViewRow,
  safeDiagnostic?: string,
  diagnostic?: ConversationFailureDiagnostic,
): ConversationResponseStatus | undefined => {
  const revision = Number(row.job_revision ?? 0);
  const sanitizedDiagnostic = sanitizeSafeDiagnostic(safeDiagnostic);
  switch (row.job_state) {
    case "Queued":
      return { state: "Queued", revision };
    case "Running": {
      const verificationId =
        typeof row.verification_id === "string" &&
        row.verification_id.length > 0
          ? row.verification_id
          : undefined;
      const reworkCount = Number(row.verification_rework_count ?? 0);
      return {
        state: "Running",
        revision,
        executionId: row.active_execution_id ?? "",
        attemptNo: Math.max(0, Number(row.next_attempt_no ?? 1) - 1),
        ...(verificationId !== undefined
          ? { verifying: true, verificationId }
          : {}),
        ...(reworkCount > 0 ? { verificationReworkCount: reworkCount } : {}),
      };
    }
    case "RetryScheduled":
      return {
        state: "RetryScheduled",
        revision,
        nextEligibleAt: row.next_eligible_at ?? "",
        safeReason:
          row.attention_reason ??
          diagnostic?.safeDiagnostic ??
          diagnostic?.providerErrorKind ??
          "Provider 暂时不可用",
        ...(sanitizedDiagnostic === undefined
          ? {}
          : { safeDiagnostic: sanitizedDiagnostic }),
        ...(diagnostic === undefined ? {} : { diagnostic }),
      };
    case "NeedsAttention":
      return {
        state: "NeedsAttention",
        revision,
        reason: row.attention_reason ?? "UnknownFailure",
        canResume: true,
        ...(sanitizedDiagnostic === undefined
          ? {}
          : { safeDiagnostic: sanitizedDiagnostic }),
        ...(diagnostic === undefined ? {} : { diagnostic }),
      };
    case "Answered": {
      const verificationId =
        typeof row.verification_id === "string" &&
        row.verification_id.length > 0
          ? row.verification_id
          : undefined;
      const verdict =
        row.verification_verdict === "Pass" ||
        row.verification_verdict === "Fail" ||
        row.verification_verdict === "Unknown"
          ? row.verification_verdict
          : undefined;
      const reworkCount = Number(row.verification_rework_count ?? 0);
      return {
        state: "Answered",
        revision,
        executionId: row.response_execution_id ?? "",
        ...(verificationId !== undefined ? { verificationId } : {}),
        ...(verdict !== undefined ? { verificationVerdict: verdict } : {}),
        ...(reworkCount > 0 ? { verificationReworkCount: reworkCount } : {}),
      };
    }
    case "Cancelled":
      return {
        state: "Cancelled",
        revision,
        reason: row.attention_reason ?? "ControlledStop",
      };
    default:
      return undefined;
  }
};

export const sameSandboxPolicyRequirement = (
  left: SandboxPolicyRequirement,
  right: SandboxPolicyRequirement,
): boolean => {
  if (left._tag !== right._tag) return false;
  if (
    left._tag === "SandboxPolicyPreIntentRequirementV1" &&
    right._tag === "SandboxPolicyPreIntentRequirementV1"
  )
    return sameSandboxPolicyPreIntentRequirement(left, right);
  if (
    left._tag !== "SandboxPolicyRequirementV1" ||
    right._tag !== "SandboxPolicyRequirementV1"
  )
    return false;
  return (
    left.projectId === right.projectId &&
    left.workspaceId === right.workspaceId &&
    left.executionId === right.executionId &&
    encodeExecutionEpisodeBinding(left.episodeBinding) ===
      encodeExecutionEpisodeBinding(right.episodeBinding) &&
    left.expectedEpisodeRevision === right.expectedEpisodeRevision &&
    left.invocationId === right.invocationId &&
    left.providerTurnId === right.providerTurnId &&
    left.logicalStepNo === right.logicalStepNo &&
    left.repairAttempt === right.repairAttempt &&
    left.logicalActionId === right.logicalActionId &&
    left.actionIndex === right.actionIndex &&
    left.callRef === right.callRef &&
    left.recoveryBindingDigest === right.recoveryBindingDigest
  );
};

export type ProjectionQueryWiringServices =
  | SqlClient
  | Clock
  | TransactionPort
  | WorkspaceRepository
  | WorkRepository
  | ExecutionRepository
  | WorkWaitStore
  | WorkBlockerStore
  | WorkReadmissionGateStore
  | DependencyRepository
  | VerificationRepository
  | EvidenceRepository
  | AcceptanceRepository
  | DomainEventJournal
  | RecoveryAttentionFactStore
  | SandboxPolicyDecisionStore
  | SandboxPolicyCandidateBoundaryReadPort
  | SandboxPolicyRequirementReadPort
  | CurrentSandboxAuthoritySnapshotPort
  | SandboxProviderUnavailableStore
  | AttentionProjectionStore
  | MessageStore
  | RunnableWorkSource
  | ExecutableApprovalStore
  | AgentLoopStepStore
  | ProviderTurnStore
  | ToolCatalogPort;

/** @internal Pure reader seam for the manifest-binding projection tests. */
export const approvedToolHashFromManifest = (input: {
  readonly manifestJson: string;
  readonly providerTurnId: string;
  readonly executionId: string;
  readonly logicalStepNo: number;
  readonly repairAttempt: number;
  readonly toolName: string;
  readonly toolVersion: string;
}): string | null => {
  try {
    const manifest = JSON.parse(input.manifestJson) as {
      readonly providerTurnId?: unknown;
      readonly executionId?: unknown;
      readonly logicalStepNo?: unknown;
      readonly repairAttempt?: unknown;
      readonly toolRefs?: unknown;
      readonly toolRoutes?: unknown;
    };
    if (
      manifest.providerTurnId !== input.providerTurnId ||
      manifest.executionId !== input.executionId ||
      manifest.logicalStepNo !== input.logicalStepNo ||
      manifest.repairAttempt !== input.repairAttempt ||
      !Array.isArray(manifest.toolRoutes) ||
      !Array.isArray(manifest.toolRefs)
    ) {
      return null;
    }
    const sameNameRoutes = manifest.toolRoutes.filter(
      (route): route is Record<string, unknown> =>
        typeof route === "object" &&
        route !== null &&
        "name" in route &&
        route.name === input.toolName,
    );
    if (sameNameRoutes.length !== 1) return null;
    const route = sameNameRoutes[0];
    if (
      route === undefined ||
      route.route !== "Executable" ||
      route.version !== input.toolVersion ||
      typeof route.hash !== "string" ||
      route.hash.length === 0
    ) {
      return null;
    }
    const exactRef = `Executable:${input.toolName}@${input.toolVersion}#${route.hash}`;
    const refs = manifest.toolRefs.filter((ref) => typeof ref === "string");
    if (refs.filter((ref) => ref === exactRef).length !== 1) return null;
    return route.hash;
  } catch {
    return null;
  }
};

export const hasDispatchExecutorControlRouteInManifest = (input: {
  readonly manifestJson: string;
  readonly providerTurnId: string;
  readonly executionId: string;
  readonly logicalStepNo: number;
  readonly repairAttempt: number;
}): boolean => {
  try {
    const manifest = JSON.parse(input.manifestJson) as {
      readonly providerTurnId?: unknown;
      readonly executionId?: unknown;
      readonly logicalStepNo?: unknown;
      readonly repairAttempt?: unknown;
      readonly toolRoutes?: unknown;
    };
    if (
      manifest.providerTurnId !== input.providerTurnId ||
      manifest.executionId !== input.executionId ||
      manifest.logicalStepNo !== input.logicalStepNo ||
      manifest.repairAttempt !== input.repairAttempt ||
      !Array.isArray(manifest.toolRoutes)
    ) {
      return false;
    }
    return manifest.toolRoutes.some(
      (route) =>
        typeof route === "object" &&
        route !== null &&
        "name" in route &&
        "route" in route &&
        route.name === "dispatch_executor" &&
        route.route === "Control",
    );
  } catch {
    return false;
  }
};

export const isCanonicalUtcTimestamp = (value: string): boolean => {
  const millis = Date.parse(value);
  return Number.isFinite(millis) && new Date(millis).toISOString() === value;
};

export const isReadmissionGateIntegrityFailure = (
  error: unknown,
): error is ReadmissionGateIntegrityFailure =>
  typeof error === "object" &&
  error !== null &&
  (error as { readonly _tag?: unknown })._tag ===
    "ReadmissionGateIntegrityFailure";

export const terminalProviderIntegrityProjectionFailure = (
  error: ReadmissionGateIntegrityFailure,
): ProjectionIntegrityFailure => ({
  _tag: "ProjectionIntegrityFailure",
  code: "projection/unavailable",
  category: "unavailable",
  correlationId: null,
  retryDisposition: "non-retryable",
  safeDetails: {
    sourceTag: "TerminalProviderFailureIntegrity",
    projectId: error.projectId,
    ...(error.executionId === undefined
      ? {}
      : { executionId: error.executionId }),
    reasonCode: error.reasonCode,
  },
});

export interface ProjectionQueryServices {
  readonly catalogProjectId: ProjectId | undefined;
  readonly sandboxAuthoritySnapshot:
    | SandboxPolicyAuthoritySnapshotV2
    | undefined;
  readonly sql: Effect.Success<typeof SqlClient>;
  readonly clock: Effect.Success<typeof Clock>;
  readonly tx: Effect.Success<typeof TransactionPort>;
  readonly workspaces: Effect.Success<typeof WorkspaceRepository>;
  readonly works: Effect.Success<typeof WorkRepository>;
  readonly executions: Effect.Success<typeof ExecutionRepository>;
  readonly waits: Effect.Success<typeof WorkWaitStore>;
  readonly blockers: Effect.Success<typeof WorkBlockerStore> | undefined;
  readonly readmissionGate: Effect.Success<typeof WorkReadmissionGateStore>;
  readonly dependencies: Effect.Success<typeof DependencyRepository>;
  readonly projectRepository: Option.Option<
    Effect.Success<typeof ProjectRepository>
  >;
  readonly formationProposals: Option.Option<
    Effect.Success<typeof FormationProposalStore>
  >;
  readonly formationFulfillments: Option.Option<
    Effect.Success<typeof FormationFulfillmentStore>
  >;
  readonly deliverableRepository: Option.Option<
    Effect.Success<typeof DeliverableRepository>
  >;
  readonly commandStore: Option.Option<Effect.Success<typeof CommandStore>>;
  readonly verifications: Effect.Success<typeof VerificationRepository>;
  readonly evidence: Effect.Success<typeof EvidenceRepository>;
  readonly acceptances: Effect.Success<typeof AcceptanceRepository>;
  readonly blobs: Option.Option<Effect.Success<typeof BlobStorePort>>;
  readonly retryVerificationOrigins: Option.Option<
    Effect.Success<typeof RetryVerificationOriginRepository>
  >;
  readonly journal: Effect.Success<typeof DomainEventJournal>;
  readonly bindingAttention: Effect.Success<typeof RecoveryAttentionFactStore>;
  readonly attentionProjection: Effect.Success<typeof AttentionProjectionStore>;
  readonly workspaceAuthorizations: Option.Option<
    Effect.Success<typeof WorkspaceSandboxAuthorizationStore>
  >;
  readonly sandboxPolicyStore: Option.Option<
    Effect.Success<typeof SandboxPolicyDecisionStore>
  >;
  readonly sandboxPolicyCandidateBoundary: Option.Option<
    Effect.Success<typeof SandboxPolicyCandidateBoundaryReadPort>
  >;
  readonly sandboxPolicyRequirement: Option.Option<
    Effect.Success<typeof SandboxPolicyRequirementReadPort>
  >;
  readonly currentSandboxAuthority: Option.Option<
    Effect.Success<typeof CurrentSandboxAuthoritySnapshotPort>
  >;
  readonly sandboxOutcomeReadPort: Option.Option<
    Effect.Success<typeof SandboxOutcomeReadPort>
  >;
  readonly sandboxUnavailableStore: Option.Option<
    Effect.Success<typeof SandboxProviderUnavailableStore>
  >;
  readonly messages: Effect.Success<typeof MessageStore>;
  readonly source: Effect.Success<typeof RunnableWorkSource>;
  readonly executableApprovals: Effect.Success<typeof ExecutableApprovalStore>;
  readonly actionApprovals?:
    | Effect.Success<typeof ActionApprovalStore>
    | undefined;
  readonly agentLoopSteps: Effect.Success<typeof AgentLoopStepStore>;
  readonly providerTurns: Effect.Success<typeof ProviderTurnStore>;
  readonly localPlans?: Effect.Success<typeof LocalPlanStore> | undefined;
  readonly toolCatalog: Effect.Success<typeof ToolCatalogPort>;
  readonly inTx: <A>(
    body: Effect.Effect<A, unknown, TransactionScope>,
  ) => Effect.Effect<A, ReturnType<typeof projectionReadError>>;
  readonly inTxProjection: <A>(
    body: Effect.Effect<A, unknown, TransactionScope>,
  ) => Effect.Effect<
    A,
    ProjectionIntegrityFailure | ReturnType<typeof projectionReadError>
  >;
}

export const makeProjectionTxHelpers = (
  tx: Effect.Success<typeof TransactionPort>,
) => ({
  inTx: <A>(body: Effect.Effect<A, unknown, TransactionScope>) =>
    tx.transact(body).pipe(Effect.mapError(projectionReadError)),
  inTxProjection: <A>(body: Effect.Effect<A, unknown, TransactionScope>) =>
    tx
      .transact(body)
      .pipe(
        Effect.mapError((error) =>
          typeof error === "object" &&
          error !== null &&
          (error as { readonly _tag?: unknown })._tag ===
            "ProjectionIntegrityFailure"
            ? (error as ProjectionIntegrityFailure)
            : projectionReadError(error),
        ),
      ),
});
