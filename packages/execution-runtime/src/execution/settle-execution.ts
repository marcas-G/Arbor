import {
  type CommandGatewayService,
  type CommandRejection,
  semanticRequestFingerprint,
  type VerifiedRuntimeCommandAuthority,
} from "@arbor/application";
import type {
  CommandSubmissionContext,
  Execution,
  ExecutionId,
  ExecutionSettlement,
  LeaseGeneration,
  Principal,
} from "@arbor/domain";
import type {
  ClockService,
  LeaseServiceService,
  TransactionPortService,
} from "@arbor/ports";
import { Effect } from "effect";

/** Test-only process-local seam. Production composition leaves it absent. */
export type ExecutionSettlementQualificationProbe = (
  event:
    | {
        readonly boundary:
          | "AH12BeforeSettleGatewaySubmission"
          | "AH12AfterSettleCommandCommit";
        readonly executionId: ExecutionId;
        readonly fencingGeneration: LeaseGeneration;
        readonly commandId: string;
      }
    | {
        readonly boundary:
          | "AH10BeforeSubmittedDecisionBindingFactCommit"
          | "AH10AfterSubmittedDecisionBindingFactCommit";
        readonly executionId: ExecutionId;
        readonly fencingGeneration: LeaseGeneration;
        readonly providerTurnId: string;
        readonly logicalActionId: string;
        readonly failureCode: string;
      },
) => Promise<void>;

export interface SettleExecutionAndReleaseLeaseInput {
  readonly execution: Execution;
  readonly executionId: ExecutionId;
  readonly lease: {
    readonly workerId: string;
    readonly workerIncarnationId: string;
    readonly generation: LeaseGeneration;
  };
  readonly principal: Principal;
  readonly settlement: ExecutionSettlement;
  readonly gateway: CommandGatewayService;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
  readonly leases: LeaseServiceService;
  readonly qualificationProbe?: ExecutionSettlementQualificationProbe;
}

export const settleExecutionAndReleaseLease = ({
  execution,
  executionId,
  lease,
  principal,
  settlement,
  gateway,
  clock,
  tx,
  leases,
  qualificationProbe,
}: SettleExecutionAndReleaseLeaseInput) =>
  Effect.gen(function* () {
    const settledAt = yield* clock.now();
    const payload = {
      executionId,
      settlement,
      expectedFencingGeneration: lease.generation as LeaseGeneration,
    };
    const commandId = `cmd_settle_${executionId}_${lease.generation}` as never;
    const authority: VerifiedRuntimeCommandAuthority = {
      _tag: "SettleExecutionAuthority",
      submissionOrigin: "ExecutionOrigin",
      principal,
      commandId,
      semanticRequestFingerprint: semanticRequestFingerprint({
        commandType: "SettleExecution",
        projectId: execution.projectId,
        actor: principal as never,
        schemaVersion: "1",
        payload,
      }),
      projectId: execution.projectId,
      commandKind: "SettleExecution",
      executionId,
      fencingGeneration: lease.generation,
    };
    const context: CommandSubmissionContext = {
      _tag: "ExecutionOrigin",
      principal,
      executionId,
      fencingGeneration: lease.generation,
      workerId: lease.workerId,
      workerIncarnationId: lease.workerIncarnationId,
    };
    if (qualificationProbe !== undefined) {
      yield* Effect.promise(() =>
        qualificationProbe({
          boundary: "AH12BeforeSettleGatewaySubmission",
          executionId,
          fencingGeneration: lease.generation,
          commandId,
        }),
      );
    }
    const receipt = yield* gateway.execute(
      {
        commandType: "SettleExecution",
        commandId,
        projectId: execution.projectId,
        actor: principal as never,
        issuedAt: settledAt,
        payload,
      },
      context,
      authority,
    );
    if (qualificationProbe !== undefined) {
      yield* Effect.promise(() =>
        qualificationProbe({
          boundary: "AH12AfterSettleCommandCommit",
          executionId,
          fencingGeneration: lease.generation,
          commandId,
        }),
      );
    }
    if (receipt.resolution._tag === "TerminalRejected") {
      const rejection: CommandRejection = receipt.resolution.error;
      return yield* Effect.fail(rejection);
    }
    // P9 `03` §1 soft release: worker-initiated CAS deleting the live lease
    // row's liveness. Release never settles the Execution and never changes
    // Work lifecycle (DID §6A.6); lazy invalidation remains the only
    // lease-expiry authority — a failed release is a lost optimization, not
    // a correctness failure.
    yield* tx
      .transact(
        leases.release(
          executionId,
          lease.workerId,
          lease.workerIncarnationId,
          lease.generation,
        ),
      )
      .pipe(Effect.ignore);
    return settlement;
  });
