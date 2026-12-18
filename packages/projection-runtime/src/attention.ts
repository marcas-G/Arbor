import type {
  Sha256,
  WorkBlocker,
  WorkId,
  WorkspaceId,
  WorkspaceLifecycle,
} from "@arbor/domain";
import type {
  ReadmissionGateIntegrityFailure,
  TerminalProviderFailureKind,
} from "@arbor/ports";
import type {
  ConversationAttentionProjection,
  OutcomeUnknownAttentionDetail,
} from "./attention-loader/types.js";

// --- P10 `02` §1 frozen vocabulary ---

/** SD §12.3 severities. `Normal` is the absence of facts (default state,
 * not a row) — rows only ever carry Attention or ActionRequired. */
export type AttentionSeverity = "Attention" | "ActionRequired";

/** P10's frozen base Attention labels (including GAP-01's derived
 * `WaitingOnVacantProducer`) plus the accepted additive materialized sources
 * for FT-DG-02 and F21 OPEN-3. */
export type AttentionSource =
  | "DependencyUnfulfillable"
  | "Deadlock"
  | "RuntimeSafetyEnvelope"
  | "ReconciliationEscalated"
  | "AssignWorkTargetBindingFailure"
  | "DeliverReplayFailure"
  | "ToolObservationReplayEvidenceFailure"
  | "SubmittedDecisionBindingFailure"
  | "LegacyAdoptionEvidenceInsufficient"
  | "WorkspaceResourceActivationPending"
  | "SandboxProviderUnavailable"
  | "SandboxRecoveryBindingFailure"
  | "SandboxPolicyDecisionRequired"
  | "ProcessExecutionUnavailable"
  | "VerificationSignalReconciliation"
  | "TerminalProviderFailure"
  | "TerminalProviderFailureIntegrity"
  | "ConversationNeedsAttention"
  | "WorkEpisodeBlocked"
  | "VerifierOrphan"
  | "WaitingOnVacantProducer";

export const isVerificationSignalReconciliationSource = (
  source: string,
): boolean =>
  source === "VerificationSignalReconciliation" ||
  source === "F18VerificationSignalReconciliation";

export const toReconciliationAttentionRow = (row: {
  readonly severity: AttentionSeverity;
  readonly targetWorkspaceId: WorkspaceId;
  readonly dedupKey: string;
  readonly summary: string;
  readonly occurredAt: string;
  readonly failureCode: string;
}): AttentionRow => ({
  source: "VerificationSignalReconciliation",
  severity: row.severity,
  targetWorkspaceId: row.targetWorkspaceId,
  dedupKey: row.dedupKey,
  summary: row.summary,
  occurredAt: row.occurredAt,
  failureCode: row.failureCode,
});

/** Attention read-model row (P10 `05` §1 AttentionReq response core). */
export interface AttentionRow {
  readonly source: AttentionSource;
  readonly severity: AttentionSeverity;
  readonly targetWorkspaceId: WorkspaceId;
  readonly dedupKey: string;
  readonly summary: string;
  /** Event-carried sources carry occurredAt; state-derived joins
   * (vacant producer) have no event timestamp and render null. */
  readonly occurredAt: string | null;
  readonly failureCode?: string;
  readonly diagnosticSummary?: string;
  /** Present for WorkEpisodeBlocked; identifies the open work_blockers row. */
  readonly blockerId?: string;
  /** Present for VerifierOrphan or WorkEpisodeBlocked; preserves the exact
   * Work/Verification target for a possible human recovery command. */
  readonly workId?: WorkId;
  readonly verificationId?: string;
  readonly targetWorkRevision?: number;
  readonly executionId?: string;
  readonly outcomeUnknown?: OutcomeUnknownAttentionDetail;
  readonly conversationAttention?: ConversationAttentionProjection;
  readonly availableActions?: ReadonlyArray<
    | "RetryVerification"
    | "ResumeConversationResponse"
    | "CancelConversationResponse"
    | "DismissBlocker"
  >;
  readonly terminalProviderFailure?:
    | {
        readonly kind: "TerminalProviderFailure";
        readonly workId: WorkId;
        readonly workRevision: number;
        readonly occurredAt: string;
        readonly failureCode: TerminalProviderFailureKind;
        readonly failureFingerprint: Sha256;
      }
    | {
        readonly kind: "TerminalProviderFailureIntegrity";
        readonly workId?: WorkId;
        readonly workRevision?: number;
        readonly occurredAt: string;
        readonly failureCode: ReadmissionGateIntegrityFailure["reasonCode"];
      };
}

// --- fact inputs (extracted journal rows / canonical-state joins) ---

/** `DependencyMarkedUnfulfillable` event fact (consumer resolved from the
 * dependency row — the payload carries only ids). */
export interface UnfulfillableEventFact {
  readonly dependencyId: string;
  readonly dependencyRevision: number;
  readonly consumerWorkId: WorkId;
  readonly occurredAt: string;
}

/** `DeadlockAttentionRequested` event fact (emitted only under the No.42
 * project-idle gate — every emitted fact is already Action Required). */
export interface DeadlockEventFact {
  readonly cycleWorkIds: ReadonlyArray<WorkId>;
  readonly dependencyIds: ReadonlyArray<string>;
  readonly detectedAt: string;
}

/** `Interrupted(RuntimeSafetyStop)` settlement fact. */
export interface SafetyStopFact {
  readonly executionId: string;
  readonly workspaceId: WorkspaceId;
  readonly settledAt: string | null;
}

/** `ReconciliationEscalated` event fact (target workspace resolved from
 * the execution row). */
export interface EscalationEventFact {
  readonly executionId: string;
  readonly invocationRefsFingerprint: string;
  readonly invocationRefs?: ReadonlyArray<string>;
  readonly workspaceId: WorkspaceId;
  readonly occurredAt: string;
}

export interface AssignWorkBindingFailureEventFact {
  readonly attentionFactId: string;
  readonly executionId: string;
  readonly targetWorkspaceId: WorkspaceId;
  readonly logicalActionId: string;
  readonly committedCommandId: string;
  readonly failureCode: string;
  readonly occurredAt: string;
}

export interface SubmittedDecisionBindingFailureEventFact {
  readonly attentionFactId: string;
  readonly executionId: string;
  readonly workspaceId: WorkspaceId;
  readonly firstDetectedAt: string;
}

export interface LegacyAdoptionEvidenceFailureEventFact {
  readonly attentionFactId: string;
  readonly executionId: string;
  readonly targetWorkspaceId: WorkspaceId;
  readonly failureCode: "LegacyActionDispositionUnproven";
  readonly firstDetectedAt: string;
}

/** Open verification fact (owner workspace = owning workspace of the
 * target Work, P8 `02` §3). */
export interface OpenVerificationFact {
  readonly verificationId: string;
  readonly workId: WorkId;
  readonly targetWorkRevision: number;
  readonly ownerWorkspaceId: WorkspaceId;
  readonly executionIds: ReadonlyArray<string>;
}

/** Execution settlement fact for the verifier-orphan and blocker-time joins. */
export interface ExecutionSettlementFact {
  readonly executionId: string;
  readonly settled: boolean;
  readonly settledAt: string | null;
  readonly admittedAt?: string | null;
}

/** GAP-01 join input: an `Unsatisfied ∧ WorkspaceBound(ws)` dependency. */
export interface VacantProducerCandidateFact {
  readonly dependencyId: string;
  readonly producerWorkspaceId: WorkspaceId;
  readonly consumerWorkId: WorkId;
}

/** APW-3 candidate already reduced from a single canonical snapshot. */
export interface AnyProducerSettledWaitFact {
  readonly dependencyId: string;
  readonly consumerWorkspaceId: WorkspaceId;
}

/** GAP-01 join input: producer workspace vacancy facts
 * (`works(no Open Work) ∧ ¬Retired`). */
export interface WorkspaceVacancyFact {
  readonly workspaceId: WorkspaceId;
  readonly lifecycle: WorkspaceLifecycle;
  readonly hasOpenWork: boolean;
}

/** workId → owning workspace resolution for consumer/member targets. */
export interface WorkOwnerFact {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
}

export interface AttentionFacts {
  readonly unfulfillableEvents: ReadonlyArray<UnfulfillableEventFact>;
  readonly deadlockEvents: ReadonlyArray<DeadlockEventFact>;
  readonly safetyStopSettlements: ReadonlyArray<SafetyStopFact>;
  readonly reconciliationEscalatedEvents: ReadonlyArray<EscalationEventFact>;
  readonly assignWorkBindingFailureEvents?: ReadonlyArray<AssignWorkBindingFailureEventFact>;
  readonly submittedDecisionBindingFailureEvents?: ReadonlyArray<SubmittedDecisionBindingFailureEventFact>;
  readonly legacyAdoptionEvidenceFailureEvents?: ReadonlyArray<LegacyAdoptionEvidenceFailureEventFact>;
  readonly openVerifications: ReadonlyArray<OpenVerificationFact>;
  readonly executionSettlements: ReadonlyArray<ExecutionSettlementFact>;
  readonly vacantProducerCandidates: ReadonlyArray<VacantProducerCandidateFact>;
  readonly anyProducerSettledWaits?: ReadonlyArray<AnyProducerSettledWaitFact>;
  readonly workspaceVacancies: ReadonlyArray<WorkspaceVacancyFact>;
  readonly workOwners: ReadonlyArray<WorkOwnerFact>;
  readonly workBlockers?: ReadonlyArray<WorkBlocker>;
  readonly workBlockerOccurredAt?: ReadonlyMap<string, string>;
  readonly activeWorkEpisodeIds?: ReadonlyArray<WorkId>;
}

// --- frozen dedup identities (P10 `02` §2) ---

/** Deadlock dedup identity: the cycle fingerprint (member works +
 * dependency edges, order-canonicalized; detection time excluded — the
 * same cycle re-detected is the same fact). */
export const deadlockCycleFingerprint = (
  cycleWorkIds: ReadonlyArray<WorkId>,
  dependencyIds: ReadonlyArray<string>,
): string =>
  `[${[...cycleWorkIds].sort().join(",")}|${[...dependencyIds].sort().join(",")}]`;

const unfulfillableDedupKey = (fact: UnfulfillableEventFact): string =>
  `unfulfillable:${fact.dependencyId}:${fact.dependencyRevision}`;

const deadlockDedupKey = (
  fact: DeadlockEventFact,
  target: WorkspaceId,
): string =>
  `deadlock:${deadlockCycleFingerprint(fact.cycleWorkIds, fact.dependencyIds)}:${target}`;

const safetyStopDedupKey = (fact: SafetyStopFact): string =>
  `safety-stop:${fact.executionId}`;

const escalationDedupKey = (fact: EscalationEventFact): string =>
  `reconciliation-escalated:${fact.executionId}:${fact.invocationRefsFingerprint}`;

const verifierOrphanDedupKey = (verificationId: string): string =>
  `verifier-orphan:${verificationId}`;

const vacantProducerDedupKey = (dependencyId: string): string =>
  `vacant-producer:${dependencyId}`;

/** Verifier-orphan derived condition (P8 `02` §3): an Open verification
 * with at least one bound execution whose executions are all settled
 * (settle-without-conclude → nobody drives the verification anymore). */
export const isVerifierOrphan = (
  verification: OpenVerificationFact,
  settlements: ReadonlyMap<string, ExecutionSettlementFact>,
): boolean => {
  if (verification.executionIds.length === 0) {
    return false;
  }
  return verification.executionIds.every((executionId) => {
    const settlement = settlements.get(executionId);
    return settlement?.settled === true;
  });
};

/** GAP-01 predicate (P7-GAP-01 ruling): dependencies(Unsatisfied ∧
 * WorkspaceBound) × works(no Open Work) ∧ ¬Retired. The retired-workspace
 * negative fixture is mandatory — a retired producer with no Open Work
 * does NOT report. */
export const isVacantProducer = (
  candidate: VacantProducerCandidateFact,
  vacancies: ReadonlyMap<WorkspaceId, WorkspaceVacancyFact>,
): boolean => {
  const vacancy = vacancies.get(candidate.producerWorkspaceId);
  if (vacancy === undefined) {
    return false;
  }
  return vacancy.lifecycle !== "Retired" && !vacancy.hasOpenWork;
};

const MAX_BLOCKER_DIAGNOSTIC_CHARS = 600;

const extractBlockerReasonCodes = (
  blocker: WorkBlocker,
): ReadonlyArray<string> => {
  const codes: string[] = [];
  const seen = new Set<string>();
  const refs = Array.isArray(blocker.failedActionRefs)
    ? blocker.failedActionRefs
    : [];
  for (const ref of refs) {
    const denial = ref?.terminalDenial;
    if (denial === undefined || denial === null) continue;
    const code =
      denial._tag === "P4NoEffectDenied"
        ? denial.reasonCode
        : denial._tag === "CognitiveEscalation"
          ? denial.category
          : denial._tag === "HandlerRejected"
            ? "HandlerRejected"
            : undefined;
    if (typeof code === "string" && code.length > 0 && !seen.has(code)) {
      seen.add(code);
      codes.push(code);
    }
  }
  return codes;
};

const formatBlockerDiagnostic = (
  blocker: WorkBlocker,
  reasonCodes: ReadonlyArray<string>,
): string | undefined => {
  const rawRequest =
    typeof blocker.latestRequestRef === "string"
      ? blocker.latestRequestRef.replace(/\s+/gu, " ").trim()
      : "";
  const suffix = reasonCodes.length > 0 ? `[${reasonCodes.join(", ")}]` : "";
  if (rawRequest.length === 0 && suffix.length === 0) {
    return undefined;
  }
  if (rawRequest.length === 0) {
    return reasonCodes.join(", ").slice(0, MAX_BLOCKER_DIAGNOSTIC_CHARS);
  }
  if (suffix.length === 0) {
    return rawRequest.length > MAX_BLOCKER_DIAGNOSTIC_CHARS
      ? `${rawRequest.slice(0, MAX_BLOCKER_DIAGNOSTIC_CHARS - 1)}…`
      : rawRequest;
  }
  const combined = `${rawRequest} ${suffix}`;
  if (combined.length <= MAX_BLOCKER_DIAGNOSTIC_CHARS) {
    return combined;
  }
  const requestBudget = Math.max(
    1,
    MAX_BLOCKER_DIAGNOSTIC_CHARS - suffix.length - 2,
  );
  return `${rawRequest.slice(0, requestBudget)}… ${suffix}`;
};

const resolveBlockerOccurredAt = (
  blocker: WorkBlocker,
  settlements: ReadonlyMap<string, ExecutionSettlementFact>,
  blockerOccurredAt?: ReadonlyMap<string, string>,
): string | null => {
  const mapped = blockerOccurredAt?.get(blocker.blockerId);
  if (typeof mapped === "string" && mapped.length > 0) {
    return mapped;
  }
  const cycleId =
    typeof blocker.openCycleId === "string" ? blocker.openCycleId : undefined;
  if (cycleId !== undefined) {
    const settlement = settlements.get(cycleId);
    if (
      typeof settlement?.settledAt === "string" &&
      settlement.settledAt.length > 0
    ) {
      return settlement.settledAt;
    }
    if (
      typeof settlement?.admittedAt === "string" &&
      settlement.admittedAt.length > 0
    ) {
      return settlement.admittedAt;
    }
  }
  const legacyCreatedAt = (
    blocker as unknown as { readonly createdAt?: unknown }
  ).createdAt;
  if (typeof legacyCreatedAt === "string" && legacyCreatedAt.length > 0) {
    return legacyCreatedAt;
  }
  return null;
};

/** Six-source fact → row derivation, exactly per P10 `02` §1. Pure
 * function of canonical state + journal facts; Normal is the absence of
 * rows. Deduplicated on read by the frozen dedup identities (bubbling
 * aggregates deduplicated facts, not raw events). */
export const deriveAttentionRows = (
  facts: AttentionFacts,
): ReadonlyArray<AttentionRow> => {
  const workOwnerOf = new Map(
    facts.workOwners.map((o) => [o.workId, o.workspaceId]),
  );
  const settlements = new Map(
    facts.executionSettlements.map((s) => [s.executionId, s]),
  );
  const vacancies = new Map(
    facts.workspaceVacancies.map((v) => [v.workspaceId, v]),
  );

  const rows: Array<AttentionRow> = [];

  for (const fact of facts.unfulfillableEvents) {
    const target = workOwnerOf.get(fact.consumerWorkId);
    if (target === undefined) {
      continue;
    }
    rows.push({
      source: "DependencyUnfulfillable",
      severity: "Attention",
      targetWorkspaceId: target,
      dedupKey: unfulfillableDedupKey(fact),
      summary: `dependency ${fact.dependencyId} marked unfulfillable (revision ${fact.dependencyRevision})`,
      occurredAt: fact.occurredAt,
    });
  }

  const activeWorkIds = new Set(facts.activeWorkEpisodeIds ?? []);
  for (const blocker of facts.workBlockers ?? []) {
    if (blocker.state !== "Open") continue;
    const reasonCodes = extractBlockerReasonCodes(blocker);
    const failureCode = reasonCodes[0];
    const diagnosticSummary = formatBlockerDiagnostic(blocker, reasonCodes);
    const occurredAt = resolveBlockerOccurredAt(
      blocker,
      settlements,
      facts.workBlockerOccurredAt,
    );
    rows.push({
      source: "WorkEpisodeBlocked",
      severity: activeWorkIds.has(blocker.workId)
        ? "Attention"
        : "ActionRequired",
      targetWorkspaceId: blocker.workspaceId,
      dedupKey: blocker.blockerId,
      summary: "Work is blocked by a terminal no-effect action denial.",
      occurredAt,
      workId: blocker.workId,
      targetWorkRevision: blocker.targetWorkRevision,
      blockerId: blocker.blockerId,
      ...(failureCode === undefined ? {} : { failureCode }),
      ...(diagnosticSummary === undefined ? {} : { diagnosticSummary }),
      availableActions: ["DismissBlocker"] as const,
    });
  }

  for (const fact of facts.deadlockEvents) {
    for (const workId of fact.cycleWorkIds) {
      const target = workOwnerOf.get(workId);
      if (target === undefined) {
        continue;
      }
      rows.push({
        source: "Deadlock",
        // Emitted only under the No.42 project-idle gate: every emitted
        // deadlock fact is already Action Required — no conditional
        // branch exists (P7 `05` §2; P10 `02` §1).
        severity: "ActionRequired",
        targetWorkspaceId: target,
        dedupKey: deadlockDedupKey(fact, target),
        summary: `deadlock cycle ${deadlockCycleFingerprint(fact.cycleWorkIds, fact.dependencyIds)} awaits governance (withdraw / mark-unfulfillable / steer)`,
        occurredAt: fact.detectedAt,
      });
    }
  }

  for (const fact of facts.safetyStopSettlements) {
    rows.push({
      source: "RuntimeSafetyEnvelope",
      severity: "Attention",
      targetWorkspaceId: fact.workspaceId,
      dedupKey: safetyStopDedupKey(fact),
      summary: `execution ${fact.executionId} interrupted by runtime safety envelope (RuntimeSafetyStop)`,
      occurredAt: fact.settledAt,
      executionId: fact.executionId,
    });
  }

  for (const fact of facts.reconciliationEscalatedEvents) {
    const refs = fact.invocationRefs ?? [];
    rows.push({
      source: "ReconciliationEscalated",
      severity: "ActionRequired",
      targetWorkspaceId: fact.workspaceId,
      dedupKey: escalationDedupKey(fact),
      summary: `unreconcilable side effect: execution ${fact.executionId} escalated (${fact.invocationRefsFingerprint})`,
      occurredAt: fact.occurredAt,
      executionId: fact.executionId,
      ...(refs.length > 0
        ? {
            outcomeUnknown: {
              executionId: fact.executionId,
              actionId: refs[0] ?? fact.invocationRefsFingerprint,
              invocationRefs: refs,
              canUseCanonicalCommand: false,
            },
          }
        : {}),
    });
  }

  for (const fact of facts.assignWorkBindingFailureEvents ?? []) {
    rows.push({
      source: "AssignWorkTargetBindingFailure",
      severity: "ActionRequired",
      targetWorkspaceId: fact.targetWorkspaceId,
      dedupKey: fact.attentionFactId,
      summary: `A committed AssignWork could not be proven to match its exact target; recovery is paused. (${fact.failureCode})`,
      occurredAt: fact.occurredAt,
      executionId: fact.executionId,
    });
  }

  for (const fact of facts.submittedDecisionBindingFailureEvents ?? []) {
    rows.push({
      source: "SubmittedDecisionBindingFailure",
      severity: "ActionRequired",
      targetWorkspaceId: fact.workspaceId,
      dedupKey: fact.attentionFactId,
      summary:
        "A Scheduler decision action could not be safely recovered; review is required.",
      occurredAt: fact.firstDetectedAt,
      executionId: fact.executionId,
    });
  }

  for (const fact of facts.legacyAdoptionEvidenceFailureEvents ?? []) {
    rows.push({
      source: "LegacyAdoptionEvidenceInsufficient",
      severity: "ActionRequired",
      targetWorkspaceId: fact.targetWorkspaceId,
      dedupKey: fact.attentionFactId,
      summary:
        "Legacy action outcome cannot be proven; operator review is required.",
      occurredAt: fact.firstDetectedAt,
      failureCode: fact.failureCode,
      executionId: fact.executionId,
    });
  }

  for (const verification of facts.openVerifications) {
    if (!isVerifierOrphan(verification, settlements)) {
      continue;
    }
    let becameOrphanAt: string | null = null;
    for (const executionId of verification.executionIds) {
      const settledAt = settlements.get(executionId)?.settledAt ?? null;
      if (
        settledAt !== null &&
        (becameOrphanAt === null || settledAt > becameOrphanAt)
      ) {
        becameOrphanAt = settledAt;
      }
    }
    rows.push({
      source: "VerifierOrphan",
      severity: "Attention",
      targetWorkspaceId: verification.ownerWorkspaceId,
      dedupKey: verifierOrphanDedupKey(verification.verificationId),
      summary: `open verification ${verification.verificationId} has no active verifier execution (settle-without-conclude)`,
      occurredAt: becameOrphanAt,
      workId: verification.workId,
      verificationId: verification.verificationId,
      targetWorkRevision: verification.targetWorkRevision,
    });
  }

  for (const candidate of facts.vacantProducerCandidates) {
    if (!isVacantProducer(candidate, vacancies)) {
      continue;
    }
    const target = workOwnerOf.get(candidate.consumerWorkId);
    if (target === undefined) {
      continue;
    }
    rows.push({
      source: "WaitingOnVacantProducer",
      severity: "Attention",
      targetWorkspaceId: target,
      dedupKey: vacantProducerDedupKey(candidate.dependencyId),
      summary: `dependency ${candidate.dependencyId} waits on vacant producer workspace ${candidate.producerWorkspaceId} (no Open Work, not retired)`,
      occurredAt: null,
    });
  }

  for (const candidate of facts.anyProducerSettledWaits ?? []) {
    rows.push({
      source: "WaitingOnVacantProducer",
      severity: "Attention",
      targetWorkspaceId: candidate.consumerWorkspaceId,
      dedupKey: vacantProducerDedupKey(candidate.dependencyId),
      summary:
        "An AnyProducer dependency is waiting with no eligible producer route.",
      occurredAt: null,
    });
  }

  // Dedup on read (P10 `02` §2): first occurrence wins — inputs arrive in
  // journal/canonical order.
  const seen = new Set<string>();
  const deduplicated: Array<AttentionRow> = [];
  for (const row of rows) {
    if (seen.has(row.dedupKey)) {
      continue;
    }
    seen.add(row.dedupKey);
    deduplicated.push(row);
  }
  return deduplicated;
};

// --- bubbling (P10 `02` §2; SD §12.3) ---

export interface SubtreeAttentionSummary {
  readonly attention: number;
  readonly actionRequired: number;
}

export const ZERO_SUBTREE_ATTENTION: SubtreeAttentionSummary = {
  attention: 0,
  actionRequired: 0,
};

/** Subtree bubbling: a workspace's summary = aggregated severity counts
 * over itself + descendants. Context is never copied upward — the summary
 * carries counts only (structurally enforced); drilling in resolves
 * detail. Aggregates deduplicated rows, not raw events. */
export const subtreeAttentionAggregate = (
  rows: ReadonlyArray<AttentionRow>,
  parentOf: (workspaceId: WorkspaceId) => WorkspaceId | null,
): ReadonlyMap<WorkspaceId, SubtreeAttentionSummary> => {
  const summaries = new Map<WorkspaceId, SubtreeAttentionSummary>();
  const bump = (workspaceId: WorkspaceId, severity: AttentionSeverity) => {
    const current = summaries.get(workspaceId) ?? ZERO_SUBTREE_ATTENTION;
    summaries.set(workspaceId, {
      attention: current.attention + (severity === "Attention" ? 1 : 0),
      actionRequired:
        current.actionRequired + (severity === "ActionRequired" ? 1 : 0),
    });
  };
  for (const row of rows) {
    const visited = new Set<WorkspaceId>();
    let cursor: WorkspaceId | null = row.targetWorkspaceId;
    while (cursor !== null && !visited.has(cursor)) {
      visited.add(cursor);
      bump(cursor, row.severity);
      cursor = parentOf(cursor);
    }
  }
  return summaries;
};

/** Own-row count per workspace — the attention overlay input for status
 * derivation (`attentionFacts`). */
export const attentionCountsByWorkspace = (
  rows: ReadonlyArray<AttentionRow>,
): ReadonlyMap<WorkspaceId, number> => {
  const counts = new Map<WorkspaceId, number>();
  for (const row of rows) {
    counts.set(
      row.targetWorkspaceId,
      (counts.get(row.targetWorkspaceId) ?? 0) + 1,
    );
  }
  return counts;
};
