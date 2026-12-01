import {
  type Actor,
  createReplacementWork,
  type DomainError,
  incrementOrdinal,
  isWorkSealed,
  parse,
  Revision,
  type SealedRecordReasonCode,
  sealWorkReadOnly,
  type WorkId,
  WorkRevision,
  type WorkSealing,
  type WorkspaceId,
} from "@arbor/domain";
import {
  type ClockService,
  type DomainEventJournalError,
  type DomainEventJournalService,
  IdGenerator,
  type IdGeneratorService,
  type TransactionOperationalFailure,
  type TransactionPortService,
  type WorkContractRevisionRepositoryService,
  type WorkRepositoryError,
  type WorkRepositoryService,
  type WorkSealingStoreError,
  type WorkSealingStoreService,
  type WorkspaceRepositoryError,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export type Wave5WorkCommandFailure =
  | DomainError
  | { readonly _tag: "WorkNotFound"; readonly workId: WorkId }
  | { readonly _tag: "WorkspaceNotFound"; readonly workspaceId: WorkspaceId }
  | {
      readonly _tag: "SealedWorkAlreadyReplaced";
      readonly sealedWorkId: WorkId;
      readonly replacedByWorkId: WorkId;
    };

export type Wave5WorkCommandOutcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: Wave5WorkCommandFailure };

const okOutcome = <A>(value: A): Wave5WorkCommandOutcome<A> => ({
  ok: true,
  value,
});

const errOutcome = <A>(
  error: Wave5WorkCommandFailure,
): Wave5WorkCommandOutcome<A> => ({
  ok: false,
  error,
});

export type Wave5WorkInfraError =
  | WorkRepositoryError
  | WorkSealingStoreError
  | WorkspaceRepositoryError
  | DomainEventJournalError
  | TransactionOperationalFailure;

export interface SealWorkReadOnlyDependencies {
  readonly tx: TransactionPortService;
  readonly works: Pick<WorkRepositoryService, "findById">;
  readonly workspaces: Pick<
    WorkspaceRepositoryService,
    "findById" | "clearCurrentWorkIfRevision"
  >;
  readonly sealingStore: Pick<WorkSealingStoreService, "sealWork">;
  readonly clock?: Pick<ClockService, "now">;
}

export interface SealWorkReadOnlyCommandInput {
  readonly workId: WorkId;
  readonly reasonCode: SealedRecordReasonCode;
  readonly auditSummary: string;
  readonly authorized: boolean;
  readonly sealedAt?: string;
}

export interface SealWorkReadOnlyResult {
  readonly workId: WorkId;
  readonly sealing: WorkSealing;
}

export const executeSealWorkReadOnly = (
  deps: SealWorkReadOnlyDependencies,
  input: SealWorkReadOnlyCommandInput,
): Effect.Effect<
  Wave5WorkCommandOutcome<SealWorkReadOnlyResult>,
  Wave5WorkInfraError
> =>
  deps.tx.transact(
    Effect.gen(function* () {
      const found = yield* deps.works.findById(input.workId);
      if (Option.isNone(found)) {
        return errOutcome({ _tag: "WorkNotFound", workId: input.workId });
      }
      const sealedAt =
        input.sealedAt ??
        (deps.clock !== undefined
          ? yield* deps.clock.now()
          : new Date().toISOString());
      const sealed = sealWorkReadOnly(found.value, {
        authorized: input.authorized,
        reasonCode: input.reasonCode,
        sealedAt,
        auditSummary: input.auditSummary,
      });
      if (!sealed.ok) {
        return errOutcome(sealed.error);
      }
      const sealing = sealed.value.sealing;
      if (sealing === undefined) {
        return errOutcome({
          _tag: "AuthorityDenied",
          reason: "SealWorkReadOnly produced empty sealing metadata",
        });
      }
      yield* deps.sealingStore.sealWork({
        workId: input.workId,
        sealing,
      });
      const workspace = yield* deps.workspaces.findById(
        found.value.workspaceId,
      );
      if (
        Option.isSome(workspace) &&
        workspace.value.currentWorkId === input.workId
      ) {
        yield* deps.workspaces.clearCurrentWorkIfRevision(
          workspace.value.workspaceId,
          workspace.value.revision,
          incrementOrdinal(Revision)(workspace.value.revision),
        );
      }
      return okOutcome({ workId: input.workId, sealing });
    }),
  );

export interface CreateReplacementWorkDependencies {
  readonly tx: TransactionPortService;
  readonly works: Pick<WorkRepositoryService, "findById" | "create">;
  readonly workspaces: Pick<
    WorkspaceRepositoryService,
    "findById" | "selectCurrentWorkIfRevision"
  >;
  readonly sealingStore: Pick<
    WorkSealingStoreService,
    "findByWorkId" | "markReplacedByWork"
  >;
  readonly revisions?: Pick<WorkContractRevisionRepositoryService, "append">;
  readonly journal?: Pick<DomainEventJournalService, "append">;
  readonly idGen?: IdGeneratorService;
  readonly clock?: Pick<ClockService, "now">;
}

export interface CreateReplacementWorkCommandInput {
  readonly sealedWorkId: WorkId;
  readonly newWorkId: WorkId;
  readonly objective?: string;
  readonly confirmFromSealed: boolean;
  readonly authorized: boolean;
  readonly actor: Actor;
  readonly reason?: string;
  readonly selectAsCurrentWork?: boolean;
  readonly issuedAt?: string;
}

export interface CreateReplacementWorkCommandResult {
  readonly workId: WorkId;
  readonly replacedSealedWorkId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: import("@arbor/domain").ProjectId;
  readonly lifecycle: "Open";
  readonly revision: WorkRevision;
}

export const executeCreateReplacementWork = (
  deps: CreateReplacementWorkDependencies,
  input: CreateReplacementWorkCommandInput,
): Effect.Effect<
  Wave5WorkCommandOutcome<CreateReplacementWorkCommandResult>,
  Wave5WorkInfraError
> =>
  deps.tx.transact(
    Effect.gen(function* () {
      const foundWork = yield* deps.works.findById(input.sealedWorkId);
      if (Option.isNone(foundWork)) {
        return errOutcome({ _tag: "WorkNotFound", workId: input.sealedWorkId });
      }
      const foundSealing = yield* deps.sealingStore.findByWorkId(
        input.sealedWorkId,
      );
      const effectiveSealing = Option.isSome(foundSealing)
        ? foundSealing.value
        : foundWork.value.sealing;
      const hydratedWork =
        effectiveSealing === undefined
          ? foundWork.value
          : { ...foundWork.value, sealing: effectiveSealing };

      if (
        isWorkSealed(hydratedWork) &&
        hydratedWork.sealing?.replacedByWorkId != null
      ) {
        return errOutcome({
          _tag: "SealedWorkAlreadyReplaced",
          sealedWorkId: input.sealedWorkId,
          replacedByWorkId: hydratedWork.sealing.replacedByWorkId,
        });
      }

      const foundWorkspace = yield* deps.workspaces.findById(
        hydratedWork.workspaceId,
      );
      if (Option.isNone(foundWorkspace)) {
        return errOutcome({
          _tag: "WorkspaceNotFound",
          workspaceId: hydratedWork.workspaceId,
        });
      }

      const replacement = createReplacementWork(hydratedWork, {
        newWorkId: input.newWorkId,
        ...(input.objective !== undefined
          ? { objective: input.objective }
          : {}),
        revision: parse(WorkRevision)(0),
        authorized: input.authorized,
        workspaceAcceptsWork: foundWorkspace.value.lifecycle === "Active",
        confirmFromSealed: input.confirmFromSealed,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
      if (!replacement.ok) {
        return errOutcome(replacement.error);
      }

      const now =
        input.issuedAt ??
        (deps.clock !== undefined
          ? yield* deps.clock.now()
          : new Date().toISOString());

      yield* deps.works.create(replacement.value);
      if (deps.revisions !== undefined) {
        yield* deps.revisions.append({
          workId: replacement.value.workId,
          workRevision: replacement.value.revision,
          contract: {
            objective: replacement.value.objective,
            why: replacement.value.why,
            constraints: replacement.value.constraints,
            completionExpectation: replacement.value.completionExpectation,
            verificationMission: replacement.value.verificationMission,
          },
          kind: "Initial",
          sourceCommandId: null,
          actor: input.actor,
          provenance: replacement.value.provenance,
          recordedAt: now,
        });
      }

      yield* deps.sealingStore.markReplacedByWork({
        sealedWorkId: input.sealedWorkId,
        replacementWorkId: replacement.value.workId,
      });

      if (input.selectAsCurrentWork === true) {
        yield* deps.workspaces.selectCurrentWorkIfRevision(
          foundWorkspace.value.workspaceId,
          foundWorkspace.value.revision,
          replacement.value.workId,
          incrementOrdinal(Revision)(foundWorkspace.value.revision),
        );
      }

      if (deps.journal !== undefined && deps.idGen !== undefined) {
        yield* deps.journal
          .append([
            {
              projectId: replacement.value.projectId,
              eventType: "WorkAssigned",
              eventVersion: 1,
              occurredAt: now,
              aggregateRef: replacement.value.workspaceId,
              actor: input.actor,
              payload: {
                workId: replacement.value.workId,
                workspaceId: replacement.value.workspaceId,
                projectId: replacement.value.projectId,
                objective: replacement.value.objective,
              },
            },
          ])
          .pipe(Effect.provideService(IdGenerator, deps.idGen));
      }

      return okOutcome({
        workId: replacement.value.workId,
        replacedSealedWorkId: input.sealedWorkId,
        workspaceId: replacement.value.workspaceId,
        projectId: replacement.value.projectId,
        lifecycle: "Open" as const,
        revision: replacement.value.revision,
      });
    }),
  );
