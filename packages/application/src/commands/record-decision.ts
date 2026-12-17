import {
  admitFormationProposal,
  type ChildWorkspaceProposal,
  decideFormationProposal,
  type FormationProposalDecisionOutcome,
  type FormationProposalId,
  type FormationProposalRecord,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  FormationFulfillmentStoreService,
  FormationProposalStoreService,
  InboxProjectionStoreService,
  PendingDomainEvent,
  ResourceOwnershipRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import {
  deriveFormationIds,
  hasFormationInitialWork,
} from "../formation-plan.js";
import type { CommandHandler } from "../gateway.js";
import {
  emitHumanIntervention,
  isHumanOriginatedPrincipal,
} from "../human-intervention.js";

/** P6 `01` §4.2 (D1). RecordDecision binds the exact formation proposal
 * revision; approve/reject produce ONLY the `DecisionRecorded` governance
 * fact — no Workspace mutation happens here. The Application consumer
 * (P6-004) executes CreateChildWorkspace afterwards via the gateway. */
export interface RecordDecisionPayload {
  readonly proposalId: FormationProposalId;
  readonly expectedProposalRevision: number;
  readonly outcome: FormationProposalDecisionOutcome;
}

export interface RecordDecisionResult {
  readonly proposalId: FormationProposalId;
  readonly proposalRevision: number;
  readonly decision: "Approve" | "Reject" | "Modify";
  readonly state: FormationProposalRecord["state"];
}

export interface RecordDecisionDependencies {
  readonly proposals: Pick<FormationProposalStoreService, "findById"> &
    Pick<FormationProposalStoreService, "decideIfPendingRevision">;
  readonly inbox: Pick<
    InboxProjectionStoreService,
    "admitUpsert" | "markConsumed"
  >;
  readonly fulfillments?: Pick<FormationFulfillmentStoreService, "put">;
  readonly workspaces?: Pick<WorkspaceRepositoryService, "findById">;
  readonly resourceOwnership?: Pick<
    ResourceOwnershipRepositoryService,
    "listActiveByWorkspace"
  >;
  readonly originatingWorkspaceOf: (
    record: FormationProposalRecord,
  ) => WorkspaceId;
}

export const makeRecordDecisionHandler = (
  dependencies: RecordDecisionDependencies,
): CommandHandler<RecordDecisionPayload, RecordDecisionResult> => ({
  commandType: "RecordDecision",
  schemaVersion: "1",
  authority: {
    tag: "RecordDecisionAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "RecordDecisionAuthority" &&
      authority.proposalId === payload.proposalId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope, context) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const existing = yield* dependencies.proposals.findById(
        payload.proposalId,
      );
      if (Option.isNone(existing)) {
        return commandErr({
          _tag: "FormationProposalNotFound",
          proposalId: payload.proposalId,
        });
      }
      const record = existing.value;
      let delegationApproval: Record<string, unknown> | undefined;
      if (
        payload.outcome._tag === "Approve" &&
        record.proposal.resourceOwnershipDelegation !== undefined
      ) {
        if (
          dependencies.workspaces === undefined ||
          dependencies.resourceOwnership === undefined
        ) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason:
              "ownership delegation approval requires current Parent ownership evidence",
          });
        }
        const parent = yield* dependencies.workspaces.findById(
          record.parentWorkspaceId,
        );
        if (Option.isNone(parent) || parent.value.lifecycle !== "Active") {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: "ownership delegation requires an active Parent Workspace",
          });
        }
        const claims =
          yield* dependencies.resourceOwnership.listActiveByWorkspace(
            record.parentWorkspaceId,
          );
        const parentClaim = claims[0];
        const parentClaimRevision = parentClaim?.claimRevision;
        if (
          claims.length !== 1 ||
          parentClaim === undefined ||
          typeof parentClaimRevision !== "number" ||
          !Number.isSafeInteger(parentClaimRevision) ||
          parentClaimRevision < 0
        ) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason:
              "ownership delegation requires exactly one active Parent claim with a known revision",
          });
        }
        delegationApproval = {
          delegationSourceId: `formation:${record.proposalId}:${record.revision}`,
          formationProposalId: record.proposalId,
          formationProposalRevision: record.revision,
          addresses: record.proposal.resourceOwnershipDelegation.addresses,
          approvedBy: envelope.actor,
          causedByCommandId: envelope.commandId,
          parentWorkspaceId: record.parentWorkspaceId,
          expectedParentWorkspaceRevision: parent.value.revision,
          expectedChildWorkspaceRevision: 0,
          expectedParentBoundaryRevision: parent.value.resourceBoundaryRevision,
          expectedParentOwnershipRevision: parentClaimRevision,
          expectedChildOwnershipRevision: 0,
        };
      }
      const decided = decideFormationProposal(record, {
        expectedProposalRevision: payload.expectedProposalRevision,
        outcome: payload.outcome,
      });
      if (!decided.ok) {
        return commandErr(decided.error);
      }
      const applied = yield* dependencies.proposals.decideIfPendingRevision(
        payload.proposalId,
        payload.expectedProposalRevision,
        decided.value.record,
      );
      if (Option.isNone(applied)) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.expectedProposalRevision,
          actual: record.revision,
        });
      }

      const fact = decided.value.fact;
      if (dependencies.fulfillments !== undefined) {
        const ids = deriveFormationIds(
          decided.value.record.proposalId,
          decided.value.record.revision,
        );
        const nextState =
          fact.decision === "Approve"
            ? ("PendingApplication" as const)
            : fact.decision === "Reject"
              ? ("Blocked" as const)
              : ("AwaitingDecision" as const);
        yield* dependencies.fulfillments.put({
          proposalId: decided.value.record.proposalId,
          proposalRevision: decided.value.record.revision,
          expectedChildWorkspaceId: ids.workspaceId,
          expectedInitialWorkId: hasFormationInitialWork(
            decided.value.record.proposal,
          )
            ? ids.workId
            : null,
          state: nextState,
          typedBlock: fact.decision === "Reject" ? "FormationRejected" : null,
          lastAttemptAt: null,
          revision: 1,
        });
      }
      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "DecisionRecorded",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.proposalId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            proposalId: payload.proposalId,
            proposalRevision: fact.proposalRevision,
            decision: fact.decision,
            decidedBy: envelope.actor,
            ...(delegationApproval === undefined ? {} : { delegationApproval }),
          },
        },
      ];

      // P10 `06` §2: RecordDecision (formation approval) is one of the
      // four human-originated mutating governance commands — the fact is
      // emitted ONLY for a human-originated submitting principal
      // (provenance AuthenticatedHuman, DID §8.4A); agent submissions
      // emit nothing. Same semantic transaction as DecisionRecorded.
      if (isHumanOriginatedPrincipal(context.principal)) {
        events.push(
          emitHumanIntervention({
            projectId: envelope.projectId,
            commandId: envelope.commandId,
            actor: envelope.actor,
            targetWorkspaceId: dependencies.originatingWorkspaceOf(record),
            summaryRef: `formation proposal ${payload.proposalId} ${
              fact.decision === "Approve"
                ? "approved"
                : fact.decision === "Reject"
                  ? "rejected"
                  : "modified"
            } at revision ${fact.proposalRevision}`,
            occurredAt: envelope.issuedAt,
            kind: "GovernanceDecision",
          }),
        );
      }

      // The decision outcome returns to the originating Workspace Inbox as a
      // governance observation (P6 `01` §4.2) — Inbox admission only, never a
      // Session write.
      yield* dependencies.inbox.markConsumed(
        dependencies.originatingWorkspaceOf(record),
        `gov:${payload.proposalId}:${payload.expectedProposalRevision}`,
      );
      yield* dependencies.inbox.admitUpsert({
        recipientWorkspaceId: dependencies.originatingWorkspaceOf(record),
        entryKey: `dec:${payload.proposalId}:${fact.proposalRevision}:${fact.decision}`,
        kind: "Governance",
        summary: `formation proposal ${fact.decision === "Modify" ? "modified" : fact.decision === "Approve" ? "approved" : "rejected"} at revision ${fact.proposalRevision}`,
        admittedAt: envelope.issuedAt,
      });
      if (fact.decision === "Modify") {
        yield* dependencies.inbox.admitUpsert({
          recipientWorkspaceId: dependencies.originatingWorkspaceOf(record),
          entryKey: `gov:${payload.proposalId}:${decided.value.record.revision}`,
          kind: "Governance",
          summary: `formation proposal "${decided.value.record.proposal.name}" revision ${decided.value.record.revision} awaiting human decision`,
          admittedAt: envelope.issuedAt,
        });
      }

      return commandOk({
        result: {
          proposalId: fact.proposalId,
          proposalRevision: fact.proposalRevision,
          decision: fact.decision,
          state: decided.value.record.state,
        },
        events,
      });
    }),
});

/** Convenience for the governance admission path (P6-003 tests + P6-010
 * routing): build the initial Pending record for a proposal. */
export const initialProposalRecord = admitFormationProposal;

export type { ChildWorkspaceProposal };
