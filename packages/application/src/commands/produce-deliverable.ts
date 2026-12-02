import {
  type ArtifactId,
  type ArtifactRole,
  type ChangesetDeliverable,
  DEFAULT_RESPONSIBILITY_SCOPE,
  type DeliverableId,
  type DeliverableKind,
  normalizeWorkspaceRelativePath,
  outOfScopeChangedPaths,
  type VerificationId,
  type WorkId,
  type WorkRevision,
} from "@arbor/domain";
import type {
  DeliverableRepositoryError,
  DeliverableRepositoryService,
  PendingDomainEvent,
  VerificationRepositoryService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";

/** P7 `01` §3 (G2 orthogonality). ProduceDeliverable records the formal
 * result fact bound to a source Work revision (No.49). A Completed source
 * Work is NOT rejected — a Deliverable is a result fact, not a verified
 * result; only Cancelled is terminal here. No Verification / CompletionClaim
 * precondition exists (the quality chain is P8). Deliverables are immutable:
 * a same-deliverableId replay is absorbed by content comparison, never by
 * an update path (§10). */
export interface ProduceDeliverablePayload {
  readonly deliverableId: DeliverableId;
  readonly sourceWorkId: WorkId;
  readonly observedSourceWorkRevision: WorkRevision;
  readonly kind: DeliverableKind;
  readonly artifacts: ReadonlyArray<{
    readonly role: ArtifactRole;
    readonly artifactId: ArtifactId;
  }>;
}

export interface ProduceDeliverableResult {
  readonly deliverableId: DeliverableId;
  readonly sourceWorkId: WorkId;
  readonly sourceWorkRevision: WorkRevision;
  readonly kind: DeliverableKind;
  readonly artifactRoles: ReadonlyArray<ArtifactRole>;
}

export interface ProduceDeliverableDependencies {
  readonly works: Pick<WorkRepositoryService, "findById">;
  readonly deliverables: Pick<
    DeliverableRepositoryService,
    "insert" | "findById" | "listArtifactRoles"
  >;
}

const insertDeliverableOrCaptureFailure = (
  deliverables: Pick<DeliverableRepositoryService, "insert">,
  record: Parameters<DeliverableRepositoryService["insert"]>[0],
  artifactBindings: Parameters<DeliverableRepositoryService["insert"]>[1],
  projectId: Parameters<DeliverableRepositoryService["insert"]>[2],
) =>
  deliverables.insert(record, artifactBindings, projectId).pipe(
    Effect.flip,
    Effect.map(
      (error): Option.Option<DeliverableRepositoryError> => Option.some(error),
    ),
    Effect.catch(() =>
      Effect.succeed(Option.none<DeliverableRepositoryError>()),
    ),
  );

export const makeProduceDeliverableHandler = (
  dependencies: ProduceDeliverableDependencies,
): CommandHandler<ProduceDeliverablePayload, ProduceDeliverableResult> => ({
  commandType: "ProduceDeliverable",
  schemaVersion: "1",
  authority: {
    tag: "ProduceDeliverableAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "ProduceDeliverableAuthority" &&
      authority.sourceWorkId === payload.sourceWorkId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const existing = yield* dependencies.works.findById(payload.sourceWorkId);
      if (Option.isNone(existing)) {
        return commandErr({
          _tag: "WorkNotFound",
          workId: payload.sourceWorkId,
        });
      }
      const work = existing.value;
      if (work.projectId !== envelope.projectId) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "source work belongs to another project",
        });
      }
      if (work.lifecycle === "Cancelled") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Work",
          lifecycle: work.lifecycle,
        });
      }
      if (work.revision !== payload.observedSourceWorkRevision) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.observedSourceWorkRevision,
          actual: work.revision,
        });
      }
      if (payload.kind.length === 0) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "deliverable kind required",
        });
      }

      const result: ProduceDeliverableResult = {
        deliverableId: payload.deliverableId,
        sourceWorkId: payload.sourceWorkId,
        sourceWorkRevision: work.revision,
        kind: payload.kind,
        artifactRoles: payload.artifacts.map((artifact) => artifact.role),
      };
      const artifactBindings = payload.artifacts.map((artifact) => ({
        role: artifact.role,
        artifactId: artifact.artifactId,
      }));

      // Immutable insert-only store (§10): the only insert failure is the
      // deliverableId PK — flip, then decide by content comparison.
      const insertFailure = yield* insertDeliverableOrCaptureFailure(
        dependencies.deliverables,
        {
          deliverableId: payload.deliverableId,
          sourceWorkId: payload.sourceWorkId,
          sourceWorkRevision: work.revision,
          kind: payload.kind,
        },
        artifactBindings,
        envelope.projectId,
      );

      if (Option.isSome(insertFailure)) {
        const storedOption = yield* dependencies.deliverables.findById(
          payload.deliverableId,
        );
        if (Option.isNone(storedOption)) {
          return yield* Effect.fail(insertFailure.value);
        }
        const stored = storedOption.value;
        const storedRoles = yield* dependencies.deliverables.listArtifactRoles(
          payload.deliverableId,
        );
        // The store returns roles in index (not insertion) order — compare as
        // sorted multisets; the fact content is order-free.
        const sortedStored = [...storedRoles].sort();
        const sortedPayload = [
          ...payload.artifacts.map((artifact) => artifact.role),
        ].sort();
        const sameContent =
          stored.sourceWorkId === payload.sourceWorkId &&
          stored.sourceWorkRevision === work.revision &&
          stored.kind === payload.kind &&
          sortedStored.length === sortedPayload.length &&
          sortedStored.every((role, index) => role === sortedPayload[index]);
        if (!sameContent) {
          return commandErr({
            _tag: "IdempotencyConflict",
            commandId: envelope.commandId,
          });
        }
        return commandOk({ result, events: [] });
      }

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "DeliverableProduced",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.deliverableId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            deliverableId: payload.deliverableId,
            sourceWorkId: payload.sourceWorkId,
            sourceWorkRevision: work.revision,
            kind: payload.kind,
            artifactRoles: payload.artifacts.map((artifact) => artifact.role),
          },
        },
      ];

      return commandOk({ result, events });
    }),
});

// --- ProduceChangesetDeliverable (v2.0 domains/01 §3.1) ---------------------

export interface ProduceChangesetDeliverablePayload {
  readonly deliverableId: DeliverableId;
  readonly sourceWorkId: WorkId;
  readonly observedSourceWorkRevision: WorkRevision;
  readonly verificationId?: VerificationId;
  readonly baseSnapshotRef: string;
  readonly headSnapshotRef: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly diffBlobRef: string;
  readonly artifacts?: ReadonlyArray<{
    readonly role: ArtifactRole;
    readonly artifactId: ArtifactId;
  }>;
}

export interface ProduceChangesetDeliverableResult {
  readonly deliverableId: DeliverableId;
  readonly sourceWorkId: WorkId;
  readonly sourceWorkRevision: WorkRevision;
  readonly changeset: ChangesetDeliverable;
}

export interface ProduceChangesetDeliverableDependencies {
  readonly works: Pick<WorkRepositoryService, "findById">;
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly deliverables: Pick<
    DeliverableRepositoryService,
    "insert" | "findById" | "listArtifactRoles"
  >;
  readonly verifications?: Pick<VerificationRepositoryService, "findById">;
}

export const makeProduceChangesetDeliverableHandler = (
  dependencies: ProduceChangesetDeliverableDependencies,
): CommandHandler<
  ProduceChangesetDeliverablePayload,
  ProduceChangesetDeliverableResult
> => ({
  commandType: "ProduceChangesetDeliverable",
  schemaVersion: "1",
  authority: {
    tag: "ProduceDeliverableAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "ProduceDeliverableAuthority" &&
      authority.sourceWorkId === payload.sourceWorkId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const existing = yield* dependencies.works.findById(payload.sourceWorkId);
      if (Option.isNone(existing)) {
        return commandErr({
          _tag: "WorkNotFound",
          workId: payload.sourceWorkId,
        });
      }
      const work = existing.value;
      if (work.projectId !== envelope.projectId) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "source work belongs to another project",
        });
      }
      if (work.lifecycle === "Cancelled") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Work",
          lifecycle: work.lifecycle,
        });
      }
      if (work.revision !== payload.observedSourceWorkRevision) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.observedSourceWorkRevision,
          actual: work.revision,
        });
      }
      if (
        payload.verificationId !== undefined &&
        dependencies.verifications !== undefined
      ) {
        const verification = yield* dependencies.verifications.findById(
          payload.verificationId,
        );
        if (
          Option.isNone(verification) ||
          verification.value.workId !== work.workId ||
          verification.value.targetWorkRevision !== work.revision ||
          verification.value.state.status !== "Concluded" ||
          verification.value.state.verdict !== "Pass"
        ) {
          return commandErr({
            _tag: "VerificationAcceptanceMismatch",
            workId: work.workId,
          });
        }
      }
      const normalizedPaths: string[] = [];
      for (const rawPath of payload.changedPaths) {
        const normalized = normalizeWorkspaceRelativePath(rawPath);
        if (normalized === null) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: `invalid changeset path: ${rawPath}`,
          });
        }
        normalizedPaths.push(normalized);
      }
      const workspaceOption = yield* dependencies.workspaces.findById(
        work.workspaceId,
      );
      const scope =
        Option.isSome(workspaceOption) &&
        workspaceOption.value.responsibilityScope !== undefined
          ? workspaceOption.value.responsibilityScope
          : DEFAULT_RESPONSIBILITY_SCOPE;
      const outOfScopePaths = outOfScopeChangedPaths(normalizedPaths, scope);
      const withinResponsibilityScope = outOfScopePaths.length === 0;
      const changeset: ChangesetDeliverable = {
        baseSnapshotRef: payload.baseSnapshotRef,
        headSnapshotRef: payload.headSnapshotRef,
        changedPaths: normalizedPaths,
        diffBlobRef: payload.diffBlobRef,
        withinResponsibilityScope,
        outOfScopePaths,
      };
      const artifactBindings = (payload.artifacts ?? []).map((artifact) => ({
        role: artifact.role,
        artifactId: artifact.artifactId,
      }));
      const kind = "ChangesetDeliverable" as DeliverableKind;
      const insertFailure = yield* insertDeliverableOrCaptureFailure(
        dependencies.deliverables,
        {
          deliverableId: payload.deliverableId,
          sourceWorkId: payload.sourceWorkId,
          sourceWorkRevision: work.revision,
          kind,
        },
        artifactBindings,
        envelope.projectId,
      );
      const result: ProduceChangesetDeliverableResult = {
        deliverableId: payload.deliverableId,
        sourceWorkId: payload.sourceWorkId,
        sourceWorkRevision: work.revision,
        changeset,
      };
      if (Option.isSome(insertFailure)) {
        const storedOption = yield* dependencies.deliverables.findById(
          payload.deliverableId,
        );
        if (Option.isNone(storedOption)) {
          return yield* Effect.fail(insertFailure.value);
        }
        const stored = storedOption.value;
        if (
          stored.sourceWorkId !== payload.sourceWorkId ||
          stored.sourceWorkRevision !== work.revision ||
          stored.kind !== kind
        ) {
          return commandErr({
            _tag: "IdempotencyConflict",
            commandId: envelope.commandId,
          });
        }
        return commandOk({ result, events: [] });
      }
      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "DeliverableProduced",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.deliverableId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            deliverableId: payload.deliverableId,
            sourceWorkId: payload.sourceWorkId,
            sourceWorkRevision: work.revision,
            baseSnapshotRef: changeset.baseSnapshotRef,
            headSnapshotRef: changeset.headSnapshotRef,
            changedPaths: changeset.changedPaths,
            diffBlobRef: changeset.diffBlobRef,
            withinResponsibilityScope: changeset.withinResponsibilityScope,
            outOfScopePaths: changeset.outOfScopePaths,
          },
        },
      ];
      return commandOk({ result, events });
    }),
});
