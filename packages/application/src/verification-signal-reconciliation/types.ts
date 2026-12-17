import type {
  ProjectId,
  Verification,
  VerificationId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import type {
  CommandStoreService,
  DomainEventJournalService,
  ExecutionSchedulerService,
  InboxProjectionStoreService,
  ProjectRepositoryService,
  RetryVerificationOriginRepositoryService,
  TransactionPortService,
  VerificationRepositoryService,
  VerificationSignalReconciliationFailureCode,
  VerificationSignalReconciliationRow,
  VerificationSignalReconciliationSource,
  VerificationSignalReconciliationStoreService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
  WorkWaitStoreService,
} from "@arbor/ports";
import { Effect } from "effect";
import type { ConcludeVerificationResult } from "../commands/conclude-verification.js";
import { deriveVerificationConclusionEffectPlan } from "../verification-signal-plan.js";

export interface VerificationSignalReconciliationDependencies {
  readonly tx: Pick<TransactionPortService, "transact">;
  readonly store: Pick<
    VerificationSignalReconciliationStoreService,
    | "listDeadLetterCandidates"
    | "activationHighwater"
    | "find"
    | "insertPending"
    | "claim"
    | "advance"
    | "recordAttention"
  >;
  readonly journal: Pick<DomainEventJournalService, "decodeRaw">;
  readonly commands: Pick<CommandStoreService, "findResolution">;
  readonly retryOrigins: Pick<
    RetryVerificationOriginRepositoryService,
    "findOrigin"
  >;
  readonly verifications: Pick<VerificationRepositoryService, "findById">;
  readonly works: Pick<WorkRepositoryService, "findById" | "listByWorkspace">;
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly projects: Pick<ProjectRepositoryService, "findById">;
  readonly waits: Pick<
    WorkWaitStoreService,
    "listActive" | "findByWork" | "clear"
  >;
  readonly scheduler: Pick<ExecutionSchedulerService, "reevaluate">;
  readonly inbox: Pick<
    InboxProjectionStoreService,
    "admitUpsert" | "findStoredByKey"
  >;
  readonly clock: { readonly now: () => Effect.Effect<string, unknown> };
  readonly qualificationProbe?: VerificationSignalReconciliationQualificationProbe;
}

export interface VerificationSignalReconciliationSweepResult {
  readonly scanned: number;
  readonly completed: number;
  readonly attention: number;
  readonly deferred: number;
}

export type VerificationSignalReconciliationQualificationBoundary =
  | "AfterSourceValidationBeforeClaim"
  | "AfterReconciliationLeaseClaimCommit"
  | "AfterVerificationWakeEffectBeforeDisposition"
  | "AfterVerificationWakeDispositionCommit"
  | "BeforeParentInboxDispositionCommit"
  | "AfterParentInboxDispositionCommit"
  | "AfterParentWakeEffectBeforeDisposition"
  | "AfterParentWakeDispositionCommit"
  | "BeforeCompletedDispositionCommit"
  | "AfterCompletedDispositionCommit"
  | "BeforeAttentionCommit"
  | "AfterAttentionCommit";

export type VerificationSignalReconciliationQualificationProbe = (event: {
  readonly boundary: VerificationSignalReconciliationQualificationBoundary;
  readonly projectId: ProjectId;
  readonly eventSequence: number;
  readonly leaseGeneration: number;
}) => Promise<void>;

export type Proof =
  | {
      readonly _tag: "Proven";
      readonly source: VerificationSignalReconciliationSource;
      readonly occurredAt: string;
      readonly legacyAbsentReason: boolean;
    }
  | {
      readonly _tag: "Rejected";
      readonly failureCode: VerificationSignalReconciliationFailureCode;
    };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (!isRecord(value)) return JSON.stringify(value);
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
    .join(",")}}`;
};

export const canonicalUtc = (value: unknown): value is string =>
  typeof value === "string" &&
  Number.isFinite(Date.parse(value)) &&
  new Date(Date.parse(value)).toISOString() === value;

export const expectedWakeSignals = (
  verification: Verification,
  ownerWorkspaceId: WorkspaceId,
): ConcludeVerificationResult["wakeSignals"] => {
  if (verification.state.status !== "Concluded" || verification.workId === null)
    return [];
  const plan = deriveVerificationConclusionEffectPlan(
    verification.state.verdict,
    null,
  );
  return plan.reevaluateOwner
    ? [
        {
          workspaceId: ownerWorkspaceId,
          reason: { _tag: "VerificationReturned" as const },
          detail: {
            verificationId: verification.verificationId,
            workId: verification.workId,
            workRevision: verification.targetWorkRevision,
            verdict: verification.state.verdict,
          },
        },
      ]
    : [];
};

export const receiptErrorIsCorruption = (failure: unknown): boolean =>
  isRecord(failure) && failure._tag === "PersistenceCorruption";

export const probeBoundary = (
  deps: VerificationSignalReconciliationDependencies,
  boundary: VerificationSignalReconciliationQualificationBoundary,
  row: VerificationSignalReconciliationRow,
) =>
  deps.qualificationProbe === undefined
    ? Effect.void
    : Effect.promise(
        () =>
          deps.qualificationProbe?.({
            boundary,
            projectId: row.projectId,
            eventSequence: row.eventSequence,
            leaseGeneration: row.leaseGeneration,
          }) ?? Promise.resolve(),
      );

export const advanceReconciliationPhase = (
  deps: VerificationSignalReconciliationDependencies,
  row: VerificationSignalReconciliationRow,
  expectedPhase:
    | "Pending"
    | "VerificationWakeDelivered"
    | "ParentInboxCommitted"
    | "ParentWakeDelivered",
  nextPhase:
    | "VerificationWakeDelivered"
    | "ParentInboxCommitted"
    | "ParentWakeDelivered"
    | "Completed",
  now: string,
) =>
  deps.tx.transact(
    deps.store.advance({
      identity: row,
      expectedPhase,
      nextPhase,
      leaseOwner: row.leaseOwner ?? "",
      leaseGeneration: row.leaseGeneration,
      now,
    }),
  );

export const recordAttentionBeforeCommit = (
  deps: VerificationSignalReconciliationDependencies,
  input: Parameters<
    VerificationSignalReconciliationStoreService["recordAttention"]
  >[0],
) =>
  deps.tx.transact(
    Effect.gen(function* () {
      yield* deps.store.recordAttention(input);
      const row = yield* deps.store.find(input.identity);
      if (row !== null) {
        yield* probeBoundary(deps, "BeforeAttentionCommit", row);
      }
    }),
  );

export type { VerificationId, WorkId };
