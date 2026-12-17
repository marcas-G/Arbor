import {
  type CommandGatewayService,
  type ConcludeVerificationPayload,
  type ConcludeVerificationResult,
  ensureVerifierSpawned,
  newUuid7,
  type RecordVerificationEvidencePayload,
  type RecordVerificationEvidenceResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import type {
  Actor,
  CommandId,
  EvidenceId,
  ExecutionId,
  Principal,
  ProjectId,
  Verification,
  WorkspaceId,
} from "@arbor/domain";
import type {
  BlobStorePortService,
  ClockService,
  ExecutionRepositoryService,
  TransactionPortService,
  VerificationRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { VerificationPreflightSummary } from "../sandbox/verification-preflight.js";

export type ProductionPreflightOutcome =
  | { readonly _tag: "Skipped" }
  | { readonly _tag: "Passed"; readonly formattedEvidence: string }
  | { readonly _tag: "PassedAndConcluded"; readonly formattedEvidence: string }
  | { readonly _tag: "FailedAndConcluded"; readonly formattedEvidence: string };

export interface ProductionPreflightExecutor {
  readonly executePreflight: (input: {
    readonly projectId: ProjectId;
    readonly ownerWorkspaceId: WorkspaceId;
    readonly verificationId: Verification["verificationId"];
    readonly commands: ReadonlyArray<string>;
  }) => Effect.Effect<VerificationPreflightSummary | null>;
}

export interface ProductionPreflightDeps extends ProductionPreflightExecutor {
  readonly gateway: CommandGatewayService;
  readonly verifications: VerificationRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly blobs?: Pick<BlobStorePortService, "put">;
  readonly tx: TransactionPortService;
  readonly clock: ClockService;
  readonly principal: Principal;
}

/**
 * Production Phase 0 deterministic verification pre-flight runner.
 *
 * - Runs only when `missionSnapshot.preflightCommands` is non-empty and the
 *   verifier execution has not yet been admitted (idempotent across sweeps).
 * - On failure: admits the verifier execution, acquires a fenced lease,
 *   records `ReproductionLog` evidence for every criterion, concludes
 *   `Verification` with `verdict: "Fail"` via `CommandGateway`, and settles
 *   the execution with 0 LLM tokens.
 * - On pass: returns `formattedEvidence` so the caller seeds Phase 1 Verifier.
 */
export const runProductionVerificationPreflight = (
  input: {
    readonly verification: Verification;
    readonly projectId: ProjectId;
    readonly ownerWorkspaceId: WorkspaceId;
    readonly verifierExecutionId: ExecutionId;
  },
  deps: ProductionPreflightDeps,
): Effect.Effect<ProductionPreflightOutcome, unknown> =>
  Effect.gen(function* () {
    const mission = input.verification.missionSnapshot;
    const commands = mission.preflightCommands;
    if (commands === undefined || commands.length === 0) {
      return { _tag: "Skipped" as const };
    }

    const existingExec = yield* deps.tx.transact(
      deps.executions.findById(input.verifierExecutionId),
    );
    if (Option.isSome(existingExec)) {
      return { _tag: "Skipped" as const };
    }

    const preflight = yield* deps.executePreflight({
      projectId: input.projectId,
      ownerWorkspaceId: input.ownerWorkspaceId,
      verificationId: input.verification.verificationId,
      commands,
    });
    if (preflight === null) {
      return { _tag: "Skipped" as const };
    }

    const concludeFromPreflight =
      !preflight.allPassed || input.verification.verificationTier === "Fast";
    if (!concludeFromPreflight) {
      return {
        _tag: "Passed" as const,
        formattedEvidence: preflight.formattedEvidence,
      };
    }

    const finalVerdict: "Pass" | "Fail" = preflight.allPassed ? "Pass" : "Fail";

    const required = mission.criteria.filter((c) => c.required).length;
    yield* ensureVerifierSpawned(
      {
        verification: input.verification,
        projectId: input.projectId,
        ownerWorkspaceId: input.ownerWorkspaceId,
        verifierExecutionId: input.verifierExecutionId,
        missionDigest: `${mission.goal} [criteria=${mission.criteria.length} required=${required}]`,
      },
      {
        gateway: deps.gateway,
        verifications: deps.verifications,
        executions: deps.executions,
        tx: deps.tx,
        clock: deps.clock,
        principal: deps.principal,
      },
    );

    const now = yield* deps.clock.now();
    const workerId = "arbor-preflight";
    const workerIncarnationId = `arbor-preflight-${input.verification.verificationId}`;
    const expiresAt = new Date(Date.parse(now) + 60_000).toISOString();
    const lease = yield* deps.tx.transact(
      deps.executions.tryAcquireLease(
        input.verifierExecutionId,
        workerId,
        workerIncarnationId,
        expiresAt,
      ),
    );
    if (Option.isNone(lease)) {
      return { _tag: "Skipped" as const };
    }

    const actor = deps.principal as unknown as Actor;
    const submissionContext = {
      _tag: "ExecutionOrigin" as const,
      principal: deps.principal,
      executionId: input.verifierExecutionId,
      fencingGeneration: lease.value.generation,
      workerId,
      workerIncarnationId,
    };

    const criteria =
      mission.criteria.length > 0
        ? mission.criteria
        : [
            {
              criterionId: "preflight",
              requirement: "Deterministic verification pre-flight",
              required: true,
            },
          ];

    const recordedPairs: Array<{
      readonly criterion: (typeof criteria)[number];
      readonly evidenceId: EvidenceId;
    }> = [];

    for (const criterion of criteria) {
      const seed = `${input.verification.verificationId}:${criterion.criterionId}`;
      const evidenceId = `evd_${newUuid7("preflight-evd", seed)}` as EvidenceId;
      const commandId =
        `cmd_${newUuid7("preflight-evd-cmd", seed)}` as CommandId;
      const payload: RecordVerificationEvidencePayload = {
        verificationId: input.verification.verificationId,
        evidence: {
          evidenceId,
          criterionId: criterion.criterionId,
          kind: "ReproductionLog",
          recordedAt: now,
        },
      };
      const receipt = yield* deps.gateway.execute<
        RecordVerificationEvidencePayload,
        RecordVerificationEvidenceResult
      >(
        {
          commandType: "RecordVerificationEvidence",
          commandId,
          projectId: input.projectId,
          actor,
          issuedAt: now,
          payload,
        },
        submissionContext,
        {
          _tag: "VerifierExecutionAuthority",
          principal: deps.principal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "RecordVerificationEvidence",
            projectId: input.projectId,
            actor,
            schemaVersion: "1",
            payload,
          }),
          projectId: input.projectId,
          verificationId: input.verification.verificationId,
          executionId: input.verifierExecutionId,
        },
      );
      if (receipt.resolution._tag !== "Committed") {
        return { _tag: "Skipped" as const };
      }
      recordedPairs.push({ criterion, evidenceId });
    }

    let summaryRef = `preflight://${finalVerdict.toLowerCase()}/${input.verification.verificationId}?len=${preflight.formattedEvidence.length}`;
    if (deps.blobs !== undefined) {
      const storedRef = yield* Effect.match(
        deps.blobs.put(new TextEncoder().encode(preflight.formattedEvidence)),
        {
          onFailure: () => null,
          onSuccess: (ref) => ref,
        },
      );
      if (storedRef !== null) {
        summaryRef = storedRef;
      }
    }

    const concludeCommandId =
      `cmd_${newUuid7("preflight-conclude-cmd", String(input.verification.verificationId))}` as CommandId;
    const concludePayload: ConcludeVerificationPayload = {
      verificationId: input.verification.verificationId,
      verdict: finalVerdict,
      criteriaResults: recordedPairs.map(({ criterion, evidenceId }) => ({
        criterionId: criterion.criterionId,
        requirement: criterion.requirement,
        required: criterion.required,
        verdict: finalVerdict,
        evidenceRefs: [evidenceId],
      })),
      summaryRef,
    };
    const concludeReceipt = yield* deps.gateway.execute<
      ConcludeVerificationPayload,
      ConcludeVerificationResult
    >(
      {
        commandType: "ConcludeVerification",
        commandId: concludeCommandId,
        projectId: input.projectId,
        actor,
        issuedAt: yield* deps.clock.now(),
        payload: concludePayload,
      },
      submissionContext,
      {
        _tag: "VerifierExecutionAuthority",
        principal: deps.principal,
        commandId: concludeCommandId,
        semanticRequestFingerprint: semanticRequestFingerprint({
          commandType: "ConcludeVerification",
          projectId: input.projectId,
          actor,
          schemaVersion: "2",
          payload: concludePayload,
        }),
        projectId: input.projectId,
        verificationId: input.verification.verificationId,
        executionId: input.verifierExecutionId,
      },
    );
    if (concludeReceipt.resolution._tag !== "Committed") {
      return { _tag: "Skipped" as const };
    }

    yield* deps.tx.transact(
      deps.executions.settle(
        input.verifierExecutionId,
        {
          _tag: "Completed",
          result: {
            _tag: "VerificationConcluded",
            verificationId: input.verification.verificationId,
            verdict: finalVerdict,
          },
        },
        yield* deps.clock.now(),
      ),
    );

    return {
      _tag:
        finalVerdict === "Pass"
          ? ("PassedAndConcluded" as const)
          : ("FailedAndConcluded" as const),
      formattedEvidence: preflight.formattedEvidence,
    };
  });
