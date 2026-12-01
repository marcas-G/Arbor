import type { ProjectId } from "@arbor/domain";
import type { VerificationSignalReconciliationRow } from "@arbor/ports";
import { sha256Hex } from "@arbor/ports";
import { Effect, Option } from "effect";
import { handleProvenSource } from "./verification-signal-reconciliation/reconcile-source.js";
import {
  probeBoundary,
  recordAttentionBeforeCommit,
  stableJson,
  type VerificationSignalReconciliationDependencies,
  type VerificationSignalReconciliationSweepResult,
} from "./verification-signal-reconciliation/types.js";
import { validateCandidate } from "./verification-signal-reconciliation/validate.js";

export type {
  VerificationSignalReconciliationDependencies,
  VerificationSignalReconciliationQualificationBoundary,
  VerificationSignalReconciliationQualificationProbe,
  VerificationSignalReconciliationSweepResult,
} from "./verification-signal-reconciliation/types.js";

export const runVerificationSignalReconciliationSweep = (
  projectId: ProjectId,
  deps: VerificationSignalReconciliationDependencies,
  config: {
    readonly leaseOwner: string;
    readonly leaseTtlMs: number;
    readonly batchSize: number;
  },
): Effect.Effect<VerificationSignalReconciliationSweepResult, unknown> =>
  Effect.gen(function* () {
    if (
      config.leaseOwner.length === 0 ||
      !Number.isSafeInteger(config.leaseTtlMs) ||
      config.leaseTtlMs <= 0 ||
      !Number.isSafeInteger(config.batchSize) ||
      config.batchSize <= 0
    ) {
      return yield* Effect.fail({
        _tag: "PersistenceCorruption" as const,
        repository: "VerificationSignalReconciliationStore" as const,
        operation: "sweep-policy",
        reason: "invalid F18 reconciliation lease or batch policy",
      });
    }
    const candidates = yield* deps.tx.transact(
      Effect.gen(function* () {
        const now = yield* deps.clock.now();
        return yield* deps.store.listDeadLetterCandidates({
          projectId,
          limit: config.batchSize,
          now,
        });
      }),
    );
    if (candidates.length === 0) {
      return { scanned: 0, completed: 0, attention: 0, deferred: 0 };
    }
    const projectResult = yield* deps.tx.transact(
      deps.projects.findById(projectId),
    );
    if (Option.isNone(projectResult)) {
      return yield* Effect.fail({
        _tag: "PersistenceCorruption" as const,
        repository: "VerificationSignalReconciliationStore" as const,
        operation: "project-root",
        reason: "F18 reconciliation Project cannot be proven",
      });
    }
    const rootResult = yield* deps.tx.transact(
      deps.workspaces.findById(projectResult.value.rootWorkspaceId),
    );
    if (
      Option.isNone(rootResult) ||
      rootResult.value.projectId !== projectId ||
      rootResult.value.parentWorkspaceId !== null
    ) {
      return yield* Effect.fail({
        _tag: "PersistenceCorruption" as const,
        repository: "VerificationSignalReconciliationStore" as const,
        operation: "project-root",
        reason: "F18 reconciliation Project root Workspace cannot be proven",
      });
    }
    let completed = 0;
    let attention = 0;
    let deferred = 0;
    for (const candidate of candidates) {
      const sequence = candidate.sequenceRaw;
      if (
        typeof sequence !== "number" ||
        !Number.isSafeInteger(sequence) ||
        sequence <= 0
      ) {
        return yield* Effect.fail({
          _tag: "PersistenceCorruption" as const,
          repository: "VerificationSignalReconciliationStore" as const,
          operation: "dead-letter-identity",
          reason: "workflow dead-letter sequence cannot be proven",
        });
      }
      const proof = yield* deps.tx.transact(
        validateCandidate(candidate, projectId, deps),
      );
      if (proof._tag === "Rejected") {
        const prior = yield* deps.tx.transact(
          deps.store.find({
            consumerId: "workflow-signals",
            projectId,
            eventSequence: sequence,
          }),
        );
        if (prior?.phase === "Attention") {
          attention += 1;
          continue;
        }
        const now = yield* deps.clock.now();
        const sourceIdentity = `workflow-signals:${projectId}:${sequence}`;
        const evidenceDigest = sha256Hex(
          stableJson({ candidate, rawPayload: candidate.payloadJsonRaw }),
        );
        const attentionFactId = sha256Hex(
          `f18-v2-reconciliation-attention-v1\0${sourceIdentity}`,
        );
        yield* recordAttentionBeforeCommit(deps, {
          identity: {
            consumerId: "workflow-signals",
            projectId,
            eventSequence: sequence,
          },
          eventId: prior?.eventId ?? null,
          failureCode: proof.failureCode,
          evidenceDigest,
          targetWorkspaceId: projectResult.value.rootWorkspaceId,
          firstDetectedAt: now,
          sourceIdentity,
          attentionFactId,
        });
        const attentionRow = yield* deps.tx.transact(
          deps.store.find({
            consumerId: "workflow-signals",
            projectId,
            eventSequence: sequence,
          }),
        );
        if (attentionRow !== null) {
          yield* probeBoundary(deps, "AfterAttentionCommit", attentionRow);
        }
        attention += 1;
        continue;
      }
      yield* probeBoundary(deps, "AfterSourceValidationBeforeClaim", {
        projectId,
        eventSequence: sequence,
        leaseGeneration: 0,
      } as VerificationSignalReconciliationRow);
      const previous = yield* deps.tx.transact(
        deps.store.find(proof.source.identity),
      );
      if (previous?.phase === "Attention") {
        attention += 1;
        continue;
      }
      const outcome = yield* handleProvenSource(proof, deps, config);
      if (outcome === "Completed") completed += 1;
      else if (
        outcome === "Attention:InboxConflict" ||
        outcome === "Attention:StateCorruption"
      ) {
        const now = yield* deps.clock.now();
        const sourceIdentity = `workflow-signals:${projectId}:${sequence}`;
        yield* recordAttentionBeforeCommit(deps, {
          identity: proof.source.identity,
          eventId: proof.source.eventId,
          failureCode:
            outcome === "Attention:InboxConflict"
              ? "InboxConflict"
              : "StateCorruption",
          evidenceDigest: proof.source.sourceDigest,
          targetWorkspaceId: projectResult.value.rootWorkspaceId,
          firstDetectedAt: now,
          sourceIdentity,
          attentionFactId: sha256Hex(
            `f18-v2-reconciliation-attention-v1\0${sourceIdentity}`,
          ),
        });
        const attentionRow = yield* deps.tx.transact(
          deps.store.find(proof.source.identity),
        );
        if (attentionRow !== null) {
          yield* probeBoundary(deps, "AfterAttentionCommit", attentionRow);
        }
        attention += 1;
      } else deferred += 1;
    }
    return {
      scanned: candidates.length,
      completed,
      attention,
      deferred,
    };
  });
