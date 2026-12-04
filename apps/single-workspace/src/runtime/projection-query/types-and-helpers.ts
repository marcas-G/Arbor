import type { ConversationResponseStatus } from "@arbor/api-contracts";
import {
  encodeExecutionEpisodeBinding,
  type ProjectId,
  type SandboxPolicyAuthoritySnapshotV2,
} from "@arbor/domain";
import {
  type AcceptanceRepository,
  type AgentLoopStepStore,
  type AttentionProjectionStore,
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

export const loadLatestDiagnosticsByMessage = (
  sql: Effect.Success<typeof SqlClient>,
  messageIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const diagnostics = new Map<string, string>();
    if (messageIds.length === 0) return diagnostics;
    const attemptRows = yield* sql.unsafe<{
      message_id: string;
      provider_error_kind: string | null;
      transport_metadata_json: string | null;
    }>(
      `SELECT ca.message_id, pa.provider_error_kind, pa.transport_metadata_json
       FROM conversation_attempts ca
       JOIN provider_turns pt ON pt.execution_id = ca.execution_id
       JOIN provider_attempts pa ON pa.provider_turn_id = pt.provider_turn_id
       WHERE ca.message_id IN (${messageIds.map(() => "?").join(",")})
         AND pa.outcome IN ('TerminalFailure', 'RetryableFailure', 'TimedOut')
       ORDER BY ca.attempt_no DESC, pt.created_at DESC, pa.attempt_no DESC`,
      messageIds,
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

export const responseStatusOf = (
  row: ConversationJobViewRow,
  safeDiagnostic?: string,
): ConversationResponseStatus | undefined => {
  const revision = Number(row.job_revision ?? 0);
  const sanitizedDiagnostic = sanitizeSafeDiagnostic(safeDiagnostic);
  switch (row.job_state) {
    case "Queued":
      return { state: "Queued", revision };
    case "Running":
      return {
        state: "Running",
        revision,
        executionId: row.active_execution_id ?? "",
        attemptNo: Math.max(0, Number(row.next_attempt_no ?? 1) - 1),
      };
    case "RetryScheduled":
      return {
        state: "RetryScheduled",
        revision,
        nextEligibleAt: row.next_eligible_at ?? "",
        safeReason: row.attention_reason ?? "Provider 暂时不可用",
        ...(sanitizedDiagnostic === undefined
          ? {}
          : { safeDiagnostic: sanitizedDiagnostic }),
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
      };
    case "Answered":
      return {
        state: "Answered",
        revision,
        executionId: row.response_execution_id ?? "",
      };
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
  readonly agentLoopSteps: Effect.Success<typeof AgentLoopStepStore>;
  readonly providerTurns: Effect.Success<typeof ProviderTurnStore>;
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
