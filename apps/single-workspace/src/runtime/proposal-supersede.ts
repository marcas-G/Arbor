import {
  deriveFormationIds,
  hasFormationInitialWork,
} from "@arbor/application";
import type { FormationProposalId, WorkspaceId } from "@arbor/domain";
import type {
  FormationFulfillmentStoreError,
  FormationFulfillmentStoreService,
  FormationProposalStoreError,
  FormationProposalStoreService,
  InboxProjectionStoreError,
  InboxProjectionStoreService,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export interface SupersedePendingProposalsInput {
  readonly parentWorkspaceId: WorkspaceId;
  readonly targetIds: ReadonlyArray<string>;
  readonly proposals: Pick<
    FormationProposalStoreService,
    "findById" | "decideIfPendingRevision"
  >;
  readonly fulfillments?: Pick<FormationFulfillmentStoreService, "put">;
  readonly inbox: Partial<Pick<InboxProjectionStoreService, "markConsumed">>;
}

/**
 * Atomically supersede existing Pending formation proposals owned by the
 * proposing workspace when revising, splitting, or merging proposals.
 *
 * Security invariants:
 * - Only transitions rows belonging to `parentWorkspaceId` in state `Pending`.
 * - Never touches `Approved`, already-`Rejected`, or another workspace's rows.
 * - Idempotent across 1-to-N splits where multiple sibling proposals reference
 *   the same superseded `fpr_...` id.
 */
export const supersedePendingProposals = (
  input: SupersedePendingProposalsInput,
): Effect.Effect<
  ReadonlyArray<string>,
  | FormationProposalStoreError
  | FormationFulfillmentStoreError
  | InboxProjectionStoreError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const supersededIds: string[] = [];
    for (const targetId of input.targetIds) {
      const existing = yield* input.proposals.findById(
        targetId as FormationProposalId,
      );
      if (
        Option.isNone(existing) ||
        existing.value.parentWorkspaceId !== input.parentWorkspaceId ||
        existing.value.state !== "Pending"
      ) {
        continue;
      }
      const record = existing.value;
      const applied = yield* input.proposals.decideIfPendingRevision(
        record.proposalId,
        record.revision,
        { ...record, state: "Rejected" },
      );
      if (Option.isNone(applied)) continue;
      if (input.fulfillments !== undefined) {
        const ids = deriveFormationIds(record.proposalId, record.revision);
        yield* input.fulfillments.put({
          proposalId: record.proposalId,
          proposalRevision: record.revision,
          expectedChildWorkspaceId: ids.workspaceId,
          expectedInitialWorkId: hasFormationInitialWork(record.proposal)
            ? ids.workId
            : null,
          state: "Blocked",
          typedBlock: "FormationSuperseded",
          lastAttemptAt: null,
          revision: 1,
        });
      }
      if (typeof input.inbox.markConsumed === "function") {
        yield* input.inbox.markConsumed(
          input.parentWorkspaceId,
          `gov:${record.proposalId}:${record.revision}`,
        );
      }
      supersededIds.push(record.proposalId);
    }
    return supersededIds;
  });

export const formatProposalRecordedObservation = (
  proposalId: string,
  supersededIds: ReadonlyArray<string>,
): string =>
  supersededIds.length > 0
    ? `ProposalRecorded(${proposalId}); superseded=[${supersededIds.join(", ")}]; awaiting a human RecordDecision (Approve/Reject/Modify)`
    : `ProposalRecorded(${proposalId}); awaiting a human RecordDecision (Approve/Reject/Modify)`;
