import {
  amendWorkContract,
  directionGuideWork,
  type WorkContractSnapshot,
  type WorkId,
  type WorkRevision,
  type Workspace,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  ExecutionRepositoryService,
  InboxProjectionStoreService,
  PendingDomainEvent,
  ReasoningEffortLevel,
  WorkBlockerStoreService,
  WorkContractRevisionRepositoryService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import { type CommandHandler, withPostCommitEffect } from "../gateway.js";
import {
  emitHumanIntervention,
  isHumanOriginatedPrincipal,
} from "../human-intervention.js";
import { invalidVerificationMissionReason } from "../verification-mission-validation.js";
import type { ChildWorkspaceBaselineSynchronizer } from "./assign-work.js";
import { authorizeParentWorkspaceOrigin } from "./assign-work-helpers.js";

/** P6 `04` §2. Human steer payload; the guidance ContentRef enters the
 * target Workspace Inbox (bounded view), never a Session write. The base
 * handler applies the declared severity to WorkSteered; production wraps it
 * with the Gateway-owned Critical Steer/StopExecution composite. */
export type SteerProvenance =
  | { readonly source: "HumanInput" }
  | {
      readonly source: "ParentWorkspace";
      readonly parentWorkspaceId: WorkspaceId;
    };

const VALID_REASONING_EFFORTS: ReadonlySet<string> =
  new Set<ReasoningEffortLevel>(["none", "low", "medium", "high", "xhigh"]);

const resolveWorkspaceIsolationTreePath = (ws: Workspace): string | null => {
  if (ws.isolationRoot?._tag === "ProjectRootDirect") {
    return ws.isolationRoot.hostRealPath;
  }
  if (ws.isolationRoot?._tag === "IsolatedGitWorktree") {
    return ws.isolationRoot.worktreePath;
  }
  if (ws.isolationRoot?._tag === "IsolatedSnapshotCopy") {
    return ws.isolationRoot.copyPath;
  }
  const addresses = Array.isArray(ws.resourceBoundary?.addresses)
    ? ws.resourceBoundary.addresses
    : [];
  const addr = addresses.find(
    (entry) => entry._tag === "FileTree" || entry._tag === "GitWorktree",
  );
  return addr?.path ?? null;
};

export interface SteerWorkPayload {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly steer:
    | {
        /** Legacy schema-v1: guidance only, including scope=Constraint. */
        readonly severity: "Normal" | "Critical";
        readonly urgency?: "Normal" | "Critical";
        readonly guidance: string;
        readonly scope?: "Direction" | "Constraint";
      }
    | {
        readonly severity: "Normal" | "Critical";
        readonly urgency?: "Normal" | "Critical";
        readonly operation: SteerOperation;
      };
  readonly expectedWorkRevision: WorkRevision;
  readonly provenance: SteerProvenance;
  readonly reasoningEffort?: ReasoningEffortLevel;
}

export type SteerOperation =
  | { readonly kind: "DirectionGuidance"; readonly guidance: string }
  | {
      readonly kind: "ContractAmendment";
      readonly amendment: WorkContractSnapshot;
    };

export interface SteerWorkResult {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly lifecycle: "Open";
  readonly fromRevision: WorkRevision;
  readonly toRevision: WorkRevision;
  readonly severity: "Normal" | "Critical";
}

export interface SteerWorkDependencies {
  readonly works: Pick<
    WorkRepositoryService,
    "findById" | "refineIfRevision" | "replaceContractIfRevision"
  >;
  /** Optional WorkspaceRepository used to verify ParentWorkspace steer authority. */
  readonly workspaces?: Pick<WorkspaceRepositoryService, "findById">;
  readonly executions?: Pick<ExecutionRepositoryService, "findById">;
  /** Omitted only by legacy P6 test fixtures; production composition wires the P52-backed store. */
  readonly revisions?: Pick<WorkContractRevisionRepositoryService, "append">;
  readonly inbox: Pick<InboxProjectionStoreService, "admitUpsert"> &
    Partial<Pick<InboxProjectionStoreService, "admitUpsertSequenced">>;
  readonly blockers?: Pick<
    WorkBlockerStoreService,
    "listByWorkRevision" | "supersede"
  >;
  readonly isolationSynchronizer?: ChildWorkspaceBaselineSynchronizer;
}

export const makeSteerWorkHandler = (
  dependencies: SteerWorkDependencies,
): CommandHandler<SteerWorkPayload, SteerWorkResult> => ({
  commandType: "SteerWork",
  schemaVersion: "2",
  priorReceiptSchemaVersions: ["1"],
  authority: {
    tag: "SteerWorkAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "SteerWorkAuthority" &&
      authority.targetWorkspaceId === payload.workspaceId &&
      authority.workId === payload.workId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope, context) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      if (
        payload.reasoningEffort !== undefined &&
        !VALID_REASONING_EFFORTS.has(payload.reasoningEffort)
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "SteerWork reasoningEffort invalid",
        });
      }
      const existing = yield* dependencies.works.findById(payload.workId);
      if (Option.isNone(existing)) {
        return commandErr({ _tag: "WorkNotFound", workId: payload.workId });
      }
      const work = existing.value;
      if (work.workspaceId !== payload.workspaceId) {
        return commandErr({ _tag: "WorkNotFound", workId: payload.workId });
      }
      if (work.lifecycle !== "Open") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Work",
          lifecycle: work.lifecycle,
        });
      }
      const isHumanPrincipal = isHumanOriginatedPrincipal(context.principal);
      if (payload.provenance.source === "ParentWorkspace") {
        const authErr = yield* authorizeParentWorkspaceOrigin({
          commandLabel: "SteerWork",
          projectId: envelope.projectId,
          targetWorkspaceId: payload.workspaceId,
          parentId: payload.provenance.parentWorkspaceId,
          context,
          ...(dependencies.workspaces === undefined
            ? {}
            : { workspaces: dependencies.workspaces }),
          ...(dependencies.executions === undefined
            ? {}
            : { executions: dependencies.executions }),
        });
        if (authErr !== null) return authErr;
      } else if (!isHumanPrincipal) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "SteerWork is human steer only: principal must use the user: prefix",
        });
      }
      if (work.revision !== payload.expectedWorkRevision) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.expectedWorkRevision,
          actual: work.revision,
        });
      }

      const isLegacyV1Guidance = !("operation" in payload.steer);
      const effectiveSeverity = payload.steer.urgency ?? payload.steer.severity;
      const operation =
        "operation" in payload.steer
          ? payload.steer.operation
          : {
              kind: "DirectionGuidance" as const,
              guidance: payload.steer.guidance,
            };
      if (operation.kind === "ContractAmendment") {
        const invalidMission = invalidVerificationMissionReason(
          operation.amendment.verificationMission,
        );
        if (invalidMission !== null) {
          return commandErr({
            _tag: "InvalidVerificationMission",
            reason: invalidMission,
          });
        }
      }
      if (
        operation.kind === "ContractAmendment" &&
        dependencies.revisions === undefined
      ) {
        return yield* Effect.die(
          new Error("WorkContractRevisionRepositoryUnavailable"),
        );
      }
      const steered =
        operation.kind === "DirectionGuidance"
          ? directionGuideWork(work, {
              authorized: true,
              advanceRevision: isLegacyV1Guidance,
            })
          : amendWorkContract(work, {
              authorized: true,
              contract: operation.amendment,
            });
      if (!steered.ok) {
        return commandErr(steered.error);
      }
      const next = steered.value;
      const revisionAdvanced = next.revision !== work.revision;
      const nextContract: WorkContractSnapshot = {
        objective: next.objective,
        why: next.why,
        constraints: next.constraints,
        completionExpectation: next.completionExpectation,
        verificationMission: next.verificationMission,
      };
      if (revisionAdvanced) {
        if (dependencies.revisions === undefined) {
          // Historical P6 harnesses use pre-P52 schemas and exercise only the
          // existing legacy DirectionGuidance route. Production composition
          // always supplies the history repository.
          yield* dependencies.works.refineIfRevision(
            payload.workId,
            work.revision,
            {
              objective: next.objective,
              completionExpectation: next.completionExpectation,
              verificationMission: next.verificationMission,
            },
            next.revision,
          );
        } else {
          yield* dependencies.works.replaceContractIfRevision(
            payload.workId,
            work.revision,
            nextContract,
            next.revision,
          );
          yield* dependencies.revisions.append({
            workId: payload.workId,
            workRevision: next.revision,
            contract: nextContract,
            kind: operation.kind,
            sourceCommandId: envelope.commandId,
            actor: envelope.actor,
            provenance: payload.provenance,
            recordedAt: envelope.issuedAt,
          });
        }
      }

      const interventionSummary =
        operation.kind === "DirectionGuidance"
          ? operation.guidance
          : operation.amendment.why;
      const workEvent: PendingDomainEvent =
        operation.kind === "DirectionGuidance"
          ? {
              projectId: envelope.projectId,
              eventType: "WorkSteered",
              eventVersion: 1,
              occurredAt: envelope.issuedAt,
              aggregateRef: payload.workId,
              actor: envelope.actor,
              causedByCommandId: envelope.commandId,
              payload: {
                workId: payload.workId,
                fromRevision: work.revision,
                toRevision: next.revision,
                severity: effectiveSeverity,
                ...(payload.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: payload.reasoningEffort }),
              },
            }
          : {
              projectId: envelope.projectId,
              eventType: "WorkAmended",
              eventVersion: 1,
              occurredAt: envelope.issuedAt,
              aggregateRef: payload.workId,
              actor: envelope.actor,
              causedByCommandId: envelope.commandId,
              payload: {
                workId: payload.workId,
                fromRevision: work.revision,
                toRevision: next.revision,
                severity: effectiveSeverity,
                ...(payload.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: payload.reasoningEffort }),
              },
            };

      const events: PendingDomainEvent[] = [workEvent];
      if (isHumanPrincipal) {
        // P10 `06` §2 (inherited evolution — P6 not reopened): the same
        // semantic transaction pairs the WorkSteered event (frozen P6
        // `04` §2 payload above) with HumanInterventionApplied, kind by
        // severity. Both ride the single gateway transaction.
        events.push(
          emitHumanIntervention({
            projectId: envelope.projectId,
            commandId: envelope.commandId,
            actor: envelope.actor,
            targetWorkspaceId: payload.workspaceId,
            summaryRef: interventionSummary,
            occurredAt: envelope.issuedAt,
            kind: effectiveSeverity === "Critical" ? "CriticalSteer" : "Steer",
          }),
        );
      }

      // BE-P1-04: Non-invalidating Human DirectionGuidance preserves WorkRevision
      // and does not supersede open blockers. Revision-advancing steers and
      // direct ParentWorkspace guidance resolve/supersede open child blockers.
      if (
        dependencies.blockers !== undefined &&
        (revisionAdvanced || payload.provenance.source === "ParentWorkspace")
      ) {
        const currentBlockers = yield* dependencies.blockers.listByWorkRevision(
          payload.workId,
          work.revision,
        );
        yield* dependencies.blockers.supersede(payload.workId, work.revision);
        for (const blocker of currentBlockers) {
          if (blocker.state !== "Open") continue;
          events.push({
            projectId: envelope.projectId,
            eventType: "WorkBlockerSuperseded",
            eventVersion: 1,
            occurredAt: envelope.issuedAt,
            aggregateRef: payload.workId,
            actor: envelope.actor,
            causedByCommandId: envelope.commandId,
            payload: {
              blockerId: blocker.blockerId,
              workId: payload.workId,
              previousWorkRevision: work.revision,
              currentWorkRevision: next.revision,
              supersededAt: envelope.issuedAt,
            },
          });
        }
      }

      let pendingBaselineSync:
        | {
            readonly workspaceId: WorkspaceId;
            readonly parentRootPath: string;
            readonly childTreePath: string;
          }
        | undefined;
      if (
        dependencies.workspaces !== undefined &&
        dependencies.isolationSynchronizer !== undefined
      ) {
        const targetWorkspace = yield* dependencies.workspaces.findById(
          payload.workspaceId,
        );
        if (
          Option.isSome(targetWorkspace) &&
          targetWorkspace.value.parentWorkspaceId !== null
        ) {
          const parentOpt = yield* dependencies.workspaces.findById(
            targetWorkspace.value.parentWorkspaceId,
          );
          if (Option.isSome(parentOpt)) {
            const parentRootPath = resolveWorkspaceIsolationTreePath(
              parentOpt.value,
            );
            const childTreePath = resolveWorkspaceIsolationTreePath(
              targetWorkspace.value,
            );
            if (parentRootPath !== null && childTreePath !== null) {
              pendingBaselineSync = {
                workspaceId: targetWorkspace.value.workspaceId,
                parentRootPath,
                childTreePath,
              };
            }
          }
        }
      }

      // P6 `04` §3: admission goes to the target Workspace Inbox only —
      // never a Session write. Promotion semantics belong to the next task.
      const inboxEntry = {
        recipientWorkspaceId: payload.workspaceId,
        entryKey: revisionAdvanced
          ? `steer:${payload.workId}:${next.revision}`
          : `steer:${payload.workId}:${next.revision}:${envelope.commandId}`,
        kind:
          payload.provenance.source === "ParentWorkspace"
            ? ("Message" as const)
            : ("HumanInput" as const),
        ...(payload.provenance.source === "ParentWorkspace"
          ? {
              envelopeKind:
                operation.kind === "ContractAmendment"
                  ? ("Review" as const)
                  : ("Guide" as const),
            }
          : {}),
        summary:
          operation.kind === "DirectionGuidance"
            ? `${effectiveSeverity} steer: ${operation.guidance}`
            : payload.provenance.source === "ParentWorkspace" &&
                operation.amendment.constraints.length > 0
              ? `${effectiveSeverity} parent rework: ${operation.amendment.constraints[operation.amendment.constraints.length - 1]}`
              : `${effectiveSeverity} contract amendment: ${operation.amendment.objective}`,
        admittedAt: envelope.issuedAt,
      };
      if (dependencies.inbox.admitUpsertSequenced !== undefined) {
        yield* dependencies.inbox.admitUpsertSequenced(inboxEntry);
      } else {
        yield* dependencies.inbox.admitUpsert(inboxEntry);
      }

      const outcome = {
        result: {
          workId: payload.workId,
          workspaceId: payload.workspaceId,
          lifecycle: "Open" as const,
          fromRevision: work.revision,
          toRevision: next.revision,
          severity: effectiveSeverity,
        },
        events,
      };
      if (
        pendingBaselineSync !== undefined &&
        dependencies.isolationSynchronizer !== undefined
      ) {
        const synchronizer = dependencies.isolationSynchronizer;
        const syncInput = pendingBaselineSync;
        withPostCommitEffect(outcome, synchronizer.syncFromParent(syncInput));
      }
      return commandOk(outcome);
    }),
});
