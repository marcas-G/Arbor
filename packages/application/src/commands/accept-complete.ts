import {
  type AcceptanceId,
  type ChangesetDeliverable,
  completeWork,
  incrementOrdinal,
  isWithinResponsibilityScope,
  isWorkCurrent,
  Revision,
  type VerificationId,
  type WorkId,
  type WorkRevision,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  AcceptanceRepositoryService,
  PendingDomainEvent,
  TransactionScope,
  VerificationRepositoryService,
  WorkRepositoryService,
  WorkspaceRepositoryError,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { TransactionPort } from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import { type CommandHandler, withPostCommitEffect } from "../gateway.js";
import {
  emitHumanIntervention,
  isHumanOriginatedPrincipal,
} from "../human-intervention.js";

/**
 * P8 `01` §4/§5: the acceptance and completion command faces.
 * `AcceptWorkOutcome` is the Parent semantic decision (double-uniqueness
 * idempotency); `CompleteWork` is the mechanical closure re-validating the
 * full seven-fold precondition via the P0 `completeWork` transition (DID
 * §3.6 frozen form — no submitter is exempt, G3). Verification and acceptance
 * repository failures remain typed through the command gateway.
 */

// --- AcceptWorkOutcome (v2.0 atomic single-transaction closure) --------------

export interface ChangesetMergePort {
  readonly applyChangeset: (input: {
    readonly childWorkspaceId: WorkspaceId;
    readonly parentWorkspaceId: WorkspaceId;
    readonly changeset: ChangesetDeliverable;
  }) => Effect.Effect<
    | { readonly _tag: "Merged" }
    | {
        readonly _tag: "Conflict";
        readonly conflictedPaths: ReadonlyArray<string>;
        readonly reason: string;
      },
    never,
    TransactionScope
  >;
}

export interface AcceptWorkOutcomePayload {
  readonly acceptanceId: AcceptanceId;
  readonly workId: WorkId;
  readonly targetWorkRevision: WorkRevision;
  readonly verificationId: VerificationId;
  readonly changeset?: ChangesetDeliverable;
  readonly allowOutOfScopeIntegration?: boolean;
}

export interface AcceptWorkOutcomeResult {
  readonly acceptanceId: AcceptanceId;
  readonly workId: WorkId;
  readonly targetWorkRevision: WorkRevision;
  readonly verificationId: VerificationId;
  readonly lifecycle: "Completed";
  readonly clearedCurrentWork: boolean;
  readonly changesetMerged?: boolean;
}

export interface AcceptWorkOutcomeDependencies {
  readonly works: Pick<WorkRepositoryService, "findById"> &
    Partial<Pick<WorkRepositoryService, "completeIfRevision">>;
  readonly workspaces?: Pick<
    WorkspaceRepositoryService,
    "findById" | "clearCurrentWorkIfRevision"
  >;
  readonly verifications: Pick<VerificationRepositoryService, "findById">;
  readonly acceptances: Pick<
    AcceptanceRepositoryService,
    "insert" | "findByWorkRevision"
  >;
  readonly changesetMerge?: ChangesetMergePort;
  readonly buildChildChangeset?: (input: {
    readonly childWorkspaceId: WorkspaceId;
    readonly parentWorkspaceId: WorkspaceId;
  }) => Effect.Effect<
    ChangesetDeliverable | undefined,
    WorkspaceRepositoryError,
    TransactionScope
  >;
  readonly onWorkspaceFrontierAdvance?: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<void, unknown>;
}

interface PreparedChildChangeset {
  readonly _tag: "PreparedChildChangeset";
  readonly changeset: ChangesetDeliverable | undefined;
}

export const makeAcceptWorkOutcomeHandler = (
  dependencies: AcceptWorkOutcomeDependencies,
): CommandHandler<AcceptWorkOutcomePayload, AcceptWorkOutcomeResult> => ({
  commandType: "AcceptWorkOutcome",
  schemaVersion: "1",
  authority: {
    tag: "AcceptanceAuthority",
    // `targetWorkspaceId` is the Parent Workspace of the Work's owner,
    // bound at fact projection (SD §9.7 governance chain; Root milestone =
    // explicit human). The payload match binds the exact decision target:
    // workId + verificationId.
    targetMatches: (authority, payload) =>
      authority._tag === "AcceptanceAuthority" &&
      authority.workId === payload.workId &&
      authority.verificationId === payload.verificationId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  prepare: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      if (
        payload.changeset !== undefined ||
        dependencies.buildChildChangeset === undefined ||
        dependencies.workspaces === undefined
      ) {
        return undefined;
      }
      const txOpt = yield* Effect.serviceOption(TransactionPort);
      if (Option.isNone(txOpt)) {
        return undefined;
      }
      const childWorkspaceRepo = dependencies.workspaces;
      const buildChildChangeset = dependencies.buildChildChangeset;
      const targetPair = yield* txOpt.value.transact(
        Effect.gen(function* () {
          const existing = yield* dependencies.works.findById(payload.workId);
          if (Option.isNone(existing) || existing.value.lifecycle !== "Open") {
            return undefined;
          }
          const work = existing.value;
          const verificationOption = yield* dependencies.verifications.findById(
            payload.verificationId,
          );
          if (Option.isNone(verificationOption)) {
            return undefined;
          }
          const verification = verificationOption.value;
          if (
            verification.workId !== payload.workId ||
            verification.targetWorkRevision !== payload.targetWorkRevision ||
            payload.targetWorkRevision !== work.revision ||
            verification.state.status !== "Concluded" ||
            verification.state.verdict !== "Pass"
          ) {
            return undefined;
          }
          const prior = yield* dependencies.acceptances.findByWorkRevision(
            payload.workId,
            payload.targetWorkRevision,
          );
          if (Option.isSome(prior)) {
            return undefined;
          }
          const workspaceOption = yield* childWorkspaceRepo.findById(
            work.workspaceId,
          );
          if (
            Option.isNone(workspaceOption) ||
            workspaceOption.value.parentWorkspaceId === null
          ) {
            return undefined;
          }
          const completed = completeWork(work, verification, {
            acceptanceId: payload.acceptanceId,
            workId: payload.workId,
            targetWorkRevision: payload.targetWorkRevision,
            verificationId: payload.verificationId,
            actor: envelope.actor,
            acceptedAt: envelope.issuedAt,
          });
          if (!completed.ok) {
            return undefined;
          }
          return {
            childWorkspaceId: workspaceOption.value.workspaceId,
            parentWorkspaceId: workspaceOption.value.parentWorkspaceId,
          };
        }),
      );
      if (targetPair === undefined) {
        return undefined;
      }
      const changeset = yield* txOpt.value.transact(
        buildChildChangeset(targetPair),
      );
      return {
        _tag: "PreparedChildChangeset",
        changeset,
      } satisfies PreparedChildChangeset;
    }),
  execute: (envelope, context, prepared) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const existing = yield* dependencies.works.findById(payload.workId);
      if (Option.isNone(existing)) {
        return commandErr({ _tag: "WorkNotFound", workId: payload.workId });
      }
      const work = existing.value;
      if (work.lifecycle !== "Open") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Work",
          lifecycle: work.lifecycle,
        });
      }
      const verificationOption = yield* dependencies.verifications.findById(
        payload.verificationId,
      );
      if (Option.isNone(verificationOption)) {
        return commandErr({
          _tag: "VerificationNotFound",
          verificationId: payload.verificationId,
        });
      }
      const verification = verificationOption.value;
      // DID §3.6 frozen triple binding: the (workId, targetWorkRevision,
      // verificationId) triple must match the verification record exactly
      // at the Work's current revision, and the conclusion must be Pass.
      // PASS is never re-judged (SD §9.7); "insufficient" is expressed by
      // not submitting, never by a Reject command.
      const tripleBinds =
        verification.workId === payload.workId &&
        verification.targetWorkRevision === payload.targetWorkRevision &&
        payload.targetWorkRevision === work.revision &&
        verification.state.status === "Concluded" &&
        verification.state.verdict === "Pass";
      if (!tripleBinds) {
        return commandErr({
          _tag: "VerificationAcceptanceMismatch",
          workId: payload.workId,
        });
      }
      // Double uniqueness (round-1): same-acceptanceId replays above the
      // gateway are receipt dedup; anything reaching the handler with a
      // (workId, revision) row already present is the typed rejection.
      // The repository unique index backstops concurrent inserts.
      const prior = yield* dependencies.acceptances.findByWorkRevision(
        payload.workId,
        payload.targetWorkRevision,
      );
      if (Option.isSome(prior)) {
        return commandErr({
          _tag: "AcceptanceAlreadyExists",
          workId: payload.workId,
        });
      }

      const workspaceOption =
        dependencies.workspaces === undefined
          ? Option.none()
          : yield* dependencies.workspaces.findById(work.workspaceId);

      // v2.0 domains/02 §5: Root Workspace Work acceptance is strictly Human-only.
      if (
        Option.isSome(workspaceOption) &&
        workspaceOption.value.parentWorkspaceId === null &&
        !isHumanOriginatedPrincipal(context.principal)
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "Root Workspace Work acceptance requires an authenticated Human principal",
        });
      }

      const acceptanceRecord = {
        acceptanceId: payload.acceptanceId,
        workId: payload.workId,
        targetWorkRevision: payload.targetWorkRevision,
        verificationId: payload.verificationId,
        actor: envelope.actor,
        acceptedAt: envelope.issuedAt,
      };
      const completed = completeWork(work, verification, acceptanceRecord);
      if (!completed.ok) {
        return commandErr(completed.error);
      }

      // v2.0 domains/01 §3.2: Child Workspace changeset scope guard + atomic merge
      // runs ONLY after completeWork invariants succeed so rejected acceptances
      // never mutate the parent workspace on disk.
      let changesetMerged: boolean | undefined;
      if (
        Option.isSome(workspaceOption) &&
        workspaceOption.value.parentWorkspaceId !== null
      ) {
        const workspace = workspaceOption.value;
        const parentWorkspaceId = workspace.parentWorkspaceId;
        if (parentWorkspaceId === null) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: "Root Workspace cannot merge a child changeset",
          });
        }
        const preparedChangeset = prepared as
          | PreparedChildChangeset
          | undefined;
        const effectiveChangeset =
          payload.changeset ??
          (preparedChangeset?._tag === "PreparedChildChangeset"
            ? preparedChangeset.changeset
            : dependencies.buildChildChangeset !== undefined
              ? yield* dependencies.buildChildChangeset({
                  childWorkspaceId: workspace.workspaceId,
                  parentWorkspaceId,
                })
              : undefined);
        if (
          effectiveChangeset === undefined &&
          workspace.isolationRoot !== undefined &&
          (dependencies.buildChildChangeset !== undefined ||
            dependencies.changesetMerge !== undefined)
        ) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason:
              "Isolated Child Workspace acceptance requires a resolvable changeset",
          });
        }
        if (effectiveChangeset !== undefined) {
          const scopeMatches =
            effectiveChangeset.withinResponsibilityScope &&
            (workspace.responsibilityScope === undefined ||
              isWithinResponsibilityScope(
                effectiveChangeset.changedPaths,
                workspace.responsibilityScope,
              ));
          if (!scopeMatches && payload.allowOutOfScopeIntegration !== true) {
            return commandErr({
              _tag: "AuthorityDenied",
              reason:
                "Child changeset modifies paths outside ResponsibilityScope; explicit allowOutOfScopeIntegration: true governance confirmation required",
            });
          }
          if (
            !scopeMatches &&
            payload.allowOutOfScopeIntegration === true &&
            dependencies.workspaces !== undefined
          ) {
            const parentOption =
              yield* dependencies.workspaces.findById(parentWorkspaceId);
            if (
              Option.isSome(parentOption) &&
              parentOption.value.responsibilityScope !== undefined &&
              !isWithinResponsibilityScope(
                effectiveChangeset.changedPaths,
                parentOption.value.responsibilityScope,
              )
            ) {
              return commandErr({
                _tag: "AuthorityDenied",
                reason:
                  "Parent Workspace cannot approve out-of-scope Child changes exceeding Parent's own ResponsibilityScope ceiling",
              });
            }
          }
          if (dependencies.changesetMerge !== undefined) {
            const mergeOutcome =
              yield* dependencies.changesetMerge.applyChangeset({
                childWorkspaceId: workspace.workspaceId,
                parentWorkspaceId,
                changeset: effectiveChangeset,
              });
            if (mergeOutcome._tag === "Conflict") {
              return commandErr({
                _tag: "AuthorityDenied",
                reason: `ChangesetMergeConflict: ${mergeOutcome.reason} (${mergeOutcome.conflictedPaths.join(", ")})`,
              });
            }
            changesetMerged = true;
          }
        }
      }

      yield* dependencies.acceptances.insert(
        acceptanceRecord,
        envelope.projectId,
      );

      // v2.0 atomic single-transaction closure: complete Work and clear
      // Workspace.currentWorkId in the same SQLite transaction (no Accepted-but-Open state).
      if (dependencies.works.completeIfRevision !== undefined) {
        yield* dependencies.works.completeIfRevision(
          payload.workId,
          work.revision,
        );
      }
      let clearedCurrentWork = false;
      if (
        dependencies.workspaces !== undefined &&
        Option.isSome(workspaceOption) &&
        isWorkCurrent(work, workspaceOption.value.currentWorkId)
      ) {
        const workspace = workspaceOption.value;
        yield* dependencies.workspaces.clearCurrentWorkIfRevision(
          workspace.workspaceId,
          workspace.revision,
          incrementOrdinal(Revision)(workspace.revision),
        );
        clearedCurrentWork = true;
      }

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "WorkOutcomeAccepted",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.workId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            acceptanceId: payload.acceptanceId,
            workId: payload.workId,
            targetWorkRevision: payload.targetWorkRevision,
            verificationId: payload.verificationId,
            actor: envelope.actor,
          },
        },
        {
          projectId: envelope.projectId,
          eventType: "WorkCompleted",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.workId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            workId: payload.workId,
            workspaceId: work.workspaceId,
            revision: work.revision,
            clearedCurrentWork,
            ...(changesetMerged === undefined ? {} : { changesetMerged }),
          },
        },
      ];

      // P10 `06` §2: AcceptWorkOutcome is one of the four human-originated
      // mutating governance commands — the fact is emitted ONLY for a
      // human-originated submitting principal (provenance
      // AuthenticatedHuman, DID §8.4A); agent submissions emit nothing.
      // Same semantic transaction as WorkOutcomeAccepted + WorkCompleted.
      if (isHumanOriginatedPrincipal(context.principal)) {
        events.push(
          emitHumanIntervention({
            projectId: envelope.projectId,
            commandId: envelope.commandId,
            actor: envelope.actor,
            targetWorkspaceId: work.workspaceId,
            summaryRef: `work outcome accepted: ${payload.workId} at revision ${payload.targetWorkRevision}`,
            occurredAt: envelope.issuedAt,
            kind: "GovernanceDecision",
          }),
        );
      }

      const outcome = {
        result: {
          acceptanceId: payload.acceptanceId,
          workId: payload.workId,
          targetWorkRevision: payload.targetWorkRevision,
          verificationId: payload.verificationId,
          lifecycle: "Completed" as const,
          clearedCurrentWork,
          ...(changesetMerged === undefined ? {} : { changesetMerged }),
        },
        events,
      };
      if (dependencies.onWorkspaceFrontierAdvance !== undefined) {
        withPostCommitEffect(
          outcome,
          dependencies
            .onWorkspaceFrontierAdvance(work.workspaceId)
            .pipe(Effect.ignore),
        );
      }
      return commandOk(outcome);
    }),
});

// --- CompleteWork (P8 `01` §5) ----------------------------------------------

export interface CompleteWorkPayload {
  readonly workId: WorkId;
  readonly expectedWorkRevision: WorkRevision;
}

export interface CompleteWorkResult {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly lifecycle: "Completed";
  readonly revision: WorkRevision;
  readonly clearedCurrentWork: boolean;
}

export interface CompleteWorkDependencies {
  readonly works: Pick<
    WorkRepositoryService,
    "findById" | "completeIfRevision"
  >;
  readonly workspaces: Pick<
    WorkspaceRepositoryService,
    "findById" | "clearCurrentWorkIfRevision"
  >;
  readonly verifications: Pick<VerificationRepositoryService, "findById">;
  readonly acceptances: Pick<AcceptanceRepositoryService, "findByWorkRevision">;
}

export const makeCompleteWorkHandler = (
  dependencies: CompleteWorkDependencies,
): CommandHandler<CompleteWorkPayload, CompleteWorkResult> => ({
  commandType: "CompleteWork",
  schemaVersion: "1",
  authority: {
    tag: "CompleteWorkAuthority",
    // Deterministic consumer (System origin, causationRef = the
    // WorkOutcomeAccepted event) or explicit submitter; `targetWorkspaceId`
    // is the Work's owning Workspace, bound at fact projection.
    targetMatches: (authority, payload) =>
      authority._tag === "CompleteWorkAuthority" &&
      authority.workId === payload.workId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const existing = yield* dependencies.works.findById(payload.workId);
      if (Option.isNone(existing)) {
        return commandErr({ _tag: "WorkNotFound", workId: payload.workId });
      }
      const work = existing.value;
      if (work.lifecycle !== "Open") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Work",
          lifecycle: work.lifecycle,
        });
      }
      // Binding resolution (§5): the payload names no verificationId —
      // the acceptance at (workId, expectedWorkRevision) carries it. Any
      // miss on the way to the triple is the seven-fold Mismatch.
      const acceptanceOption =
        yield* dependencies.acceptances.findByWorkRevision(
          payload.workId,
          payload.expectedWorkRevision,
        );
      if (Option.isNone(acceptanceOption)) {
        return commandErr({
          _tag: "VerificationAcceptanceMismatch",
          workId: payload.workId,
        });
      }
      const acceptance = acceptanceOption.value;
      const verificationOption = yield* dependencies.verifications.findById(
        acceptance.verificationId,
      );
      if (Option.isNone(verificationOption)) {
        return commandErr({
          _tag: "VerificationAcceptanceMismatch",
          workId: payload.workId,
        });
      }
      // P0 frozen seven-fold transition: work Open; current-revision Pass
      // verification; current-revision acceptance whose verificationId
      // matches; expectedWorkRevision matches — clause by clause.
      const completed = completeWork(
        work,
        verificationOption.value,
        acceptance,
      );
      if (!completed.ok) {
        return commandErr(completed.error);
      }
      yield* dependencies.works.completeIfRevision(
        payload.workId,
        work.revision,
      );
      // If the completed Work is the Workspace's currentWork, clear it
      // atomically in this same transaction (DID §12.11 Work row); the
      // clear CAS-bumps the Workspace revision like every mutation.
      const workspaceOption = yield* dependencies.workspaces.findById(
        work.workspaceId,
      );
      let clearedCurrentWork = false;
      if (
        Option.isSome(workspaceOption) &&
        isWorkCurrent(work, workspaceOption.value.currentWorkId)
      ) {
        const workspace = workspaceOption.value;
        yield* dependencies.workspaces.clearCurrentWorkIfRevision(
          workspace.workspaceId,
          workspace.revision,
          incrementOrdinal(Revision)(workspace.revision),
        );
        clearedCurrentWork = true;
      }

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "WorkCompleted",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.workId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            workId: payload.workId,
            workspaceId: work.workspaceId,
            revision: work.revision,
            clearedCurrentWork,
          },
        },
      ];

      return commandOk({
        result: {
          workId: payload.workId,
          workspaceId: work.workspaceId,
          lifecycle: "Completed",
          revision: work.revision,
          clearedCurrentWork,
        },
        events,
      });
    }),
});
