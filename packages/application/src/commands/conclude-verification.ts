import {
  type ArtifactId,
  type ConclusionReason,
  concludeVerification,
  type EvidenceId,
  type ExecutionId,
  recordVerificationEvidence,
  type VerificationCriterionResult,
  type VerificationId,
  type VerificationMission,
  type VerificationVerdict,
  type WakeReason,
  type WorkId,
  type WorkRevision,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  DomainEventJournalService,
  EvidenceRecordRow,
  EvidenceRepositoryService,
  PendingDomainEvent,
  VerificationRepositoryService,
  WorkRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";
import {
  validateConcludeCriteriaResults,
  validateConcludeVerificationReplay,
} from "./conclude-verification-helpers.js";

/** P8 `01` §2/§3 + `04` §1/§2: the two verifier-only command faces.
 * RecordVerificationEvidence appends runtime-record evidence (no domain
 * event — DID §3.7); ConcludeVerification records the verdict conclusion
 * snapshot with the required-qualified deterministic aggregation (v1.11
 * G1) and the Orphaned governance path (G5). Verdict is immutable after
 * conclude; the one-Open CAS in the store is the concurrency backstop. */

// --- RecordVerificationEvidence (P8 `01` §2, verifier-only) ---

export interface EvidenceSubmission {
  readonly evidenceId: EvidenceId;
  readonly criterionId: string;
  readonly kind:
    | "ToolObservation"
    | "ArtifactRef"
    | "ReasoningTrace"
    | "ReproductionLog";
  readonly artifactRef?: ArtifactId;
  readonly observedEnvironmentRevision?: string;
  readonly toolInvocationId?: import("@arbor/domain").ToolInvocationId;
  readonly observationRef?: string;
  readonly callRef?: string;
  readonly recordedAt: string;
}

export interface RecordVerificationEvidencePayload {
  readonly verificationId: VerificationId;
  readonly evidence: EvidenceSubmission;
}

export interface RecordVerificationEvidenceResult {
  readonly verificationId: VerificationId;
  readonly evidenceId: EvidenceId;
  readonly state: "Recorded";
}

export interface RecordVerificationEvidenceDependencies {
  readonly verifications: Pick<VerificationRepositoryService, "findById">;
  readonly evidence: Pick<
    EvidenceRepositoryService,
    "append" | "listByVerification"
  >;
  /** Optional B-1 seam (SatisfyDependency G6 precedent): verify the
   * authority's executionId is one of this Verification's bound Verifier
   * Executions. Submission-time fact projection guarantees the binding;
   * the callback lets later wiring enforce it without changing the face. */
  readonly verifyVerifierExecution?: (
    verificationId: VerificationId,
    executionId: ExecutionId,
  ) => boolean;
}

export const makeRecordVerificationEvidenceHandler = (
  dependencies: RecordVerificationEvidenceDependencies,
): CommandHandler<
  RecordVerificationEvidencePayload,
  RecordVerificationEvidenceResult
> => ({
  commandType: "RecordVerificationEvidence",
  schemaVersion: "1",
  authority: {
    tag: "VerifierExecutionAuthority",
    // Exact-bound (B-1): the fact carries (verificationId, executionId);
    // the payload match binds verificationId, `executionId` is bound at
    // fact projection to one of the Verification's Verifier Executions.
    targetMatches: (authority, payload) => {
      if (authority._tag !== "VerifierExecutionAuthority") {
        return false;
      }
      if (
        dependencies.verifyVerifierExecution !== undefined &&
        !dependencies.verifyVerifierExecution(
          authority.verificationId,
          authority.executionId,
        )
      ) {
        return false;
      }
      return authority.verificationId === payload.verificationId;
    },
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  validateReceiptReplay: (receipt, payload, _envelope, context) =>
    Effect.gen(function* () {
      if (receipt.resolution._tag !== "Committed") return;
      if (receipt.schemaVersion !== "1" || context._tag !== "ExecutionOrigin") {
        return yield* Effect.fail({
          _tag: "PersistenceCorruption" as const,
          repository: "CommandStore" as const,
          operation: "record-verification-evidence-replay-binding",
          reason: "evidence receipt has no exact verifier execution binding",
        });
      }
      const verification = yield* dependencies.verifications.findById(
        payload.verificationId,
      );
      if (Option.isNone(verification)) {
        return yield* Effect.fail({
          _tag: "PersistenceCorruption" as const,
          repository: "CommandStore" as const,
          operation: "record-verification-evidence-replay-binding",
          reason: "evidence receipt verification row is missing",
        });
      }
      const rows = yield* dependencies.evidence.listByVerification(
        payload.verificationId,
      );
      const stored = rows.find(
        (row) => row.evidenceId === payload.evidence.evidenceId,
      );
      const source = payload.evidence;
      if (
        stored === undefined ||
        !verification.value.verificationExecutionIds.includes(
          context.executionId,
        ) ||
        stored.verificationId !== payload.verificationId ||
        stored.criterionId !== source.criterionId ||
        stored.kind !== source.kind ||
        stored.artifactRef !== (source.artifactRef ?? null) ||
        stored.observedEnvironmentRevision !==
          (source.observedEnvironmentRevision ?? null) ||
        stored.recordedByExecutionId !== context.executionId ||
        stored.recordedAt !== source.recordedAt ||
        (stored.toolInvocationId ?? null) !==
          (source.toolInvocationId ?? null) ||
        (stored.observationRef ?? null) !== (source.observationRef ?? null) ||
        (stored.callRef ?? null) !== (source.callRef ?? null)
      ) {
        return yield* Effect.fail({
          _tag: "PersistenceCorruption" as const,
          repository: "CommandStore" as const,
          operation: "record-verification-evidence-replay-binding",
          reason: "evidence receipt does not match the canonical evidence row",
        });
      }
    }),
  execute: (envelope, context) =>
    Effect.gen(function* () {
      const payload = envelope.payload;

      // Rejection order (§2): not found → terminal → authority. The P8
      // Repository failures remain typed through the gateway.
      const existing = yield* dependencies.verifications.findById(
        payload.verificationId,
      );
      if (Option.isNone(existing)) {
        return commandErr({
          _tag: "VerificationNotFound",
          verificationId: payload.verificationId,
        });
      }

      // The P0-frozen transition is the Open-state authority; its value
      // (the aggregate's evidenceRefs list) is derived at read — the
      // append-only evidence table is the runtime-record truth (`04` §1),
      // so the transition value is not persisted here.
      const transition = recordVerificationEvidence(
        existing.value,
        payload.evidence.evidenceId,
      );
      if (!transition.ok) {
        return commandErr(transition.error);
      }

      // `recordedByExecutionId` comes from the VerifierExecutionAuthority
      // fact (`04` §1); the gateway-validated fact and the submission
      // context agree, and the context is the carrier visible at the
      // handler face — only the bound Verifier Execution's own origin can
      // record (verifier-only, §2).
      if (context._tag !== "ExecutionOrigin") {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "evidence recording requires the bound Verifier Execution submission origin (P8 01 §2)",
        });
      }
      if (
        !existing.value.verificationExecutionIds.includes(context.executionId)
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "evidence recording execution is not bound to this Verification",
        });
      }
      if (
        payload.evidence.kind === "ToolObservation" &&
        (payload.evidence.toolInvocationId === undefined ||
          payload.evidence.observationRef === undefined ||
          payload.evidence.callRef === undefined)
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "ToolObservation requires Runtime-bound toolInvocationId, observationRef, and callRef",
        });
      }
      const record: EvidenceRecordRow = {
        evidenceId: payload.evidence.evidenceId,
        verificationId: payload.verificationId,
        criterionId: payload.evidence.criterionId,
        kind: payload.evidence.kind,
        artifactRef: payload.evidence.artifactRef ?? null,
        observedEnvironmentRevision:
          payload.evidence.observedEnvironmentRevision ?? null,
        recordedByExecutionId: context.executionId,
        recordedAt: payload.evidence.recordedAt,
        toolInvocationId: payload.evidence.toolInvocationId ?? null,
        observationRef: payload.evidence.observationRef ?? null,
        callRef: payload.evidence.callRef ?? null,
      };

      const result: RecordVerificationEvidenceResult = {
        verificationId: payload.verificationId,
        evidenceId: payload.evidence.evidenceId,
        state: "Recorded",
      };

      // Append-only insert: a PK duplicate raises PersistenceConstraintViolation;
      // decide idempotency by existence + content comparison while preserving
      // transient storage errors (e.g. SQLITE_BUSY / PersistenceUnavailable).
      const insertOutcome = yield* dependencies.evidence.append(record).pipe(
        Effect.map(() => ({ kind: "inserted" as const })),
        Effect.catchTag("PersistenceConstraintViolation", (error) =>
          Effect.succeed({ kind: "constraint" as const, error }),
        ),
      );
      if (insertOutcome.kind === "inserted") {
        return commandOk({ result, events: [] });
      }
      const storedRows = yield* dependencies.evidence.listByVerification(
        payload.verificationId,
      );
      const stored = storedRows.find(
        (row) => row.evidenceId === record.evidenceId,
      );
      if (stored === undefined) {
        return yield* Effect.fail(insertOutcome.error);
      }
      const sameContent =
        stored.criterionId === record.criterionId &&
        stored.kind === record.kind &&
        stored.artifactRef === record.artifactRef &&
        stored.observedEnvironmentRevision ===
          record.observedEnvironmentRevision &&
        stored.recordedByExecutionId === record.recordedByExecutionId;
      const sameSourceIdentity =
        (stored.toolInvocationId ?? null) ===
          (record.toolInvocationId ?? null) &&
        (stored.observationRef ?? null) === (record.observationRef ?? null) &&
        (stored.callRef ?? null) === (record.callRef ?? null);
      if (!sameContent || !sameSourceIdentity) {
        return commandErr({
          _tag: "IdempotencyConflict",
          commandId: envelope.commandId,
        });
      }
      // Same-evidenceId replay: no-op success, no second row, no event.
      return commandOk({ result, events: [] });
    }),
});

// --- ConcludeVerification (P8 `01` §3, verifier-only + G5 Orphaned) ---

/** v1.11 G1 (GQ2): the conclusion snapshot's criterion-level value
 * object — `requirement`/`required` snapshot the mission criterion
 * verbatim (`04` §2). */
export type CriterionResultInput = VerificationCriterionResult;

export interface ConcludeVerificationPayload {
  readonly verificationId: VerificationId;
  readonly verdict: VerificationVerdict;
  readonly criteriaResults: ReadonlyArray<CriterionResultInput>;
  readonly summaryRef: string;
  readonly conclusionReason?: ConclusionReason;
}

/** P8 `03` §3 channel 2: producer-side reevaluate entry — Fail/Unknown
 * only; Pass never wakes this channel (Acceptance is the Parent's
 * cognition, not a wake event). */
export interface ConcludeVerificationWakeSignal {
  readonly workspaceId: WorkspaceId;
  readonly reason: WakeReason;
  readonly detail: {
    readonly verificationId: VerificationId;
    readonly workId: WorkId;
    readonly workRevision: WorkRevision;
    readonly verdict: VerificationVerdict;
  };
}

/** P8 `03` §3 channel 1: any verdict (Pass included) is the fact change a
 * VerificationChanged wait expresses; scan/release consumption is
 * P8-009, this Result only carries the release data. */
export interface Channel1Release {
  readonly workId: WorkId;
  readonly targetWorkRevision: WorkRevision;
}

export interface ConcludeVerificationResult {
  readonly verificationId: VerificationId;
  readonly state: "Concluded";
  readonly verdict: VerificationVerdict;
  readonly summaryRef: string;
  readonly missionSnapshot: VerificationMission;
  readonly criteriaResults: ReadonlyArray<CriterionResultInput>;
  readonly snapshotStatus: "Available" | "NotApplicableOrphaned";
  readonly conclusionReason: ConclusionReason | null;
  readonly wakeSignals: ReadonlyArray<ConcludeVerificationWakeSignal>;
  readonly channel1Release: Channel1Release | null;
}

export interface ConcludeVerificationDependencies {
  readonly verifications: Pick<
    VerificationRepositoryService,
    "findById" | "concludeIfOpen"
  >;
  readonly evidence: Pick<EvidenceRepositoryService, "listByVerification">;
  readonly works: Pick<WorkRepositoryService, "findById">;
  readonly journal?: Pick<
    DomainEventJournalService,
    "lastSequence" | "readAfter"
  >;
}

export const makeConcludeVerificationHandler = (
  dependencies: ConcludeVerificationDependencies,
): CommandHandler<ConcludeVerificationPayload, ConcludeVerificationResult> => ({
  commandType: "ConcludeVerification",
  schemaVersion: "2",
  priorReceiptSchemaVersions: ["1"],
  authority: {
    tag: "VerifierExecutionAuthority",
    // Dual-face (§3 + G5): the verifier face concludes normal verdicts
    // (never Orphaned); the Orphaned conclusion is a Parent governance
    // chain action submitted under OrphanConclusionAuthority (§3 — explicitly
    // not verifier-only). The conclusionReason pairing keeps the two
    // authority kinds mechanically disjoint at the face.
    alsoTags: ["OrphanConclusionAuthority"],
    targetMatches: (authority, payload) => {
      if (authority._tag === "VerifierExecutionAuthority") {
        return (
          authority.verificationId === payload.verificationId &&
          payload.conclusionReason !== "Orphaned"
        );
      }
      if (authority._tag === "OrphanConclusionAuthority") {
        return (
          authority.verificationId === payload.verificationId &&
          payload.conclusionReason === "Orphaned"
        );
      }
      return false;
    },
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  validateReceiptReplay: (receipt, payload, envelope, _context) =>
    validateConcludeVerificationReplay(
      dependencies,
      receipt as never,
      payload,
      envelope,
    ),
  execute: (envelope, context) =>
    Effect.gen(function* () {
      const payload = envelope.payload;

      const existing = yield* dependencies.verifications.findById(
        payload.verificationId,
      );
      if (Option.isNone(existing)) {
        return commandErr({
          _tag: "VerificationNotFound",
          verificationId: payload.verificationId,
        });
      }
      const verification = existing.value;

      if (
        payload.conclusionReason !== "Orphaned" &&
        (context._tag !== "ExecutionOrigin" ||
          !verification.verificationExecutionIds.includes(context.executionId))
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "verification conclusion execution is not bound to this Verification",
        });
      }

      // P0-frozen transition: Open-state + Orphaned↔Unknown pairing (G5).
      const transition = concludeVerification(
        verification,
        payload.verdict,
        payload.summaryRef,
        payload.conclusionReason,
        payload.criteriaResults,
      );
      if (!transition.ok) {
        return commandErr(transition.error);
      }

      const criteriaCheck = yield* validateConcludeCriteriaResults(
        dependencies,
        verification,
        payload,
      );
      if (!criteriaCheck.ok) {
        return criteriaCheck.error;
      }
      const evidenceRefs: EvidenceId[] = criteriaCheck.evidenceRefs;

      // Conclude CAS: only an Open row transitions; a lost race re-reads
      // and classifies (dependency-transitions precedent). After this
      // commit the verdict is immutable — no path rewrites a Concluded row.
      const criteriaSnapshot =
        payload.conclusionReason === "Orphaned" ? [] : payload.criteriaResults;
      const applied = yield* dependencies.verifications.concludeIfOpen(
        payload.verificationId,
        payload.verdict,
        payload.summaryRef,
        payload.conclusionReason,
        criteriaSnapshot,
      );
      if (Option.isNone(applied)) {
        const reread = yield* dependencies.verifications.findById(
          payload.verificationId,
        );
        const current = Option.isNone(reread) ? verification : reread.value;
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Verification",
          lifecycle: current.state.status,
        });
      }

      // Wake production (`03` §3, same commit boundary — wiring in
      // P8-009): channel 2 routes Fail/Unknown to the Workspace owning
      // the target Work; channel 1 releases the (workId,
      // targetWorkRevision) VerificationChanged wait for any verdict.
      // Workspace-level verifications (`workId === null`, DeliveryGate /
      // HumanManual) emit no Work wake signals or channel1Release.
      let wakeSignals: ReadonlyArray<ConcludeVerificationWakeSignal> = [];
      let channel1Release: Channel1Release | null = null;
      if (verification.workId !== null) {
        const ownerWork = yield* dependencies.works.findById(
          verification.workId,
        );
        if (Option.isNone(ownerWork)) {
          return yield* Effect.die(
            new Error(
              `verification ${payload.verificationId} has no target work row (${verification.workId})`,
            ),
          );
        }
        wakeSignals =
          payload.verdict === "Pass"
            ? []
            : [
                {
                  workspaceId: ownerWork.value.workspaceId,
                  reason: { _tag: "VerificationReturned" },
                  detail: {
                    verificationId: payload.verificationId,
                    workId: verification.workId,
                    workRevision: verification.targetWorkRevision,
                    verdict: payload.verdict,
                  },
                },
              ];
        channel1Release = {
          workId: verification.workId,
          targetWorkRevision: verification.targetWorkRevision,
        };
      }

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "VerificationConcluded",
          eventVersion: 2,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.verificationId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            verificationId: payload.verificationId,
            workId: verification.workId,
            targetWorkRevision: verification.targetWorkRevision,
            verdict: payload.verdict,
            conclusionReason: payload.conclusionReason ?? null,
            evidenceRefs,
            summaryRef: payload.summaryRef,
            missionSnapshot: verification.missionSnapshot,
            criteriaResults: criteriaSnapshot,
            snapshotStatus:
              payload.conclusionReason === "Orphaned"
                ? "NotApplicableOrphaned"
                : "Available",
          },
        },
      ];

      return commandOk({
        result: {
          verificationId: payload.verificationId,
          state: "Concluded",
          verdict: payload.verdict,
          summaryRef: payload.summaryRef,
          missionSnapshot: verification.missionSnapshot,
          criteriaResults: criteriaSnapshot,
          snapshotStatus:
            payload.conclusionReason === "Orphaned"
              ? "NotApplicableOrphaned"
              : "Available",
          conclusionReason: payload.conclusionReason ?? null,
          wakeSignals,
          channel1Release,
        },
        events,
      });
    }),
});
