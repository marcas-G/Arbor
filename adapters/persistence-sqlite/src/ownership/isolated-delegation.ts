import {
  ownershipRegionsOverlap,
  type ProjectId,
  type ResourceAddress,
  type ResourceBoundaryRevision,
  type WorkspaceId,
  type WorkspaceIsolationRoot,
} from "@arbor/domain";
import {
  type EnvironmentError,
  IdGenerator,
  type PendingDomainEvent,
  type ResourceOwnershipClaimRecord,
  type ResourceOwnershipRepositoryError,
  type ResourceResolutionStale,
  resourceRegionComparator,
  type WorkspaceResourceActivationIntent,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { OwnershipContext } from "./context.js";

export const isolatedChildTreePath = (
  isolationRoot: WorkspaceIsolationRoot | undefined,
): string | undefined => {
  if (isolationRoot?._tag === "IsolatedGitWorktree") {
    return isolationRoot.worktreePath;
  }
  if (isolationRoot?._tag === "IsolatedSnapshotCopy") {
    return isolationRoot.copyPath;
  }
  return undefined;
};

export const makeIsolatedDelegationHelpers = (context: OwnershipContext) => {
  const {
    environmentResolver,
    tx,
    repository,
    revisions,
    clock,
    workspaces,
    activationIntents,
    journal,
    ids,
    activationActor,
  } = context;

  const replayIsolatedDelegation = (
    parentWorkspaceId: WorkspaceId,
    childWorkspaceId: WorkspaceId,
    delegationSourceId: string,
    isolatedTreePath: string,
  ) =>
    Effect.gen(function* () {
      const childClaims =
        yield* repository.listActiveByWorkspace(childWorkspaceId);
      const parentClaims =
        yield* repository.listActiveByWorkspace(parentWorkspaceId);
      const childMatches = childClaims.filter(
        (claim) => claim.delegationSourceId === delegationSourceId,
      );
      if (childMatches.length !== 1) {
        return yield* Effect.fail({
          _tag: "PersistenceCorruption" as const,
          repository: "ResourceOwnershipRepository" as const,
          operation: "replay-delegated-ownership",
          reason:
            "active delegation intent does not have exactly one matching Child claim",
        });
      }
      const childClaim = childMatches[0];
      const expectedAddress: ResourceAddress = {
        _tag: "FileTree",
        path: isolatedTreePath,
      };
      if (
        childClaim === undefined ||
        childClaim.delegatingWorkspaceId !== parentWorkspaceId ||
        JSON.stringify(childClaim.sourceAddressSnapshot) !==
          JSON.stringify(expectedAddress)
      ) {
        return yield* Effect.fail({
          _tag: "PersistenceCorruption" as const,
          repository: "ResourceOwnershipRepository" as const,
          operation: "replay-delegated-ownership",
          reason:
            "the persisted Child claim does not match the isolated delegation provenance",
        });
      }
      const parentClaim = parentClaims[0];
      if (parentClaim === undefined) {
        return yield* Effect.fail({
          _tag: "PersistenceCorruption" as const,
          repository: "ResourceOwnershipRepository" as const,
          operation: "replay-delegated-ownership",
          reason: "active Parent claim is missing during isolated replay",
        });
      }
      return {
        _tag: "AlreadyActive" as const,
        parentClaim,
        childClaim,
      };
    });

  const activateIsolatedDelegation = (params: {
    readonly projectId: ProjectId;
    readonly childWorkspaceId: WorkspaceId;
    readonly childResourceBoundaryRevision: ResourceBoundaryRevision;
    readonly delegationSourceId: string;
    readonly isolatedTreePath: string;
    readonly intent: WorkspaceResourceActivationIntent;
    readonly delegation: NonNullable<
      WorkspaceResourceActivationIntent["delegation"]
    >;
    readonly parent: {
      readonly projectId: ProjectId;
      readonly lifecycle: string;
    };
    readonly child: {
      readonly projectId: ProjectId;
      readonly parentWorkspaceId: WorkspaceId | null;
      readonly lifecycle: string;
      readonly revision: number;
      readonly resourceBoundaryRevision: ResourceBoundaryRevision;
    };
  }) =>
    Effect.gen(function* () {
      const {
        projectId,
        childWorkspaceId,
        childResourceBoundaryRevision,
        delegationSourceId,
        isolatedTreePath,
        intent,
        delegation,
        parent,
        child,
      } = params;
      if (
        delegation.addresses.length < 1 ||
        delegation.addresses.length > 16 ||
        intent.projectId !== projectId ||
        intent.workspaceId !== childWorkspaceId ||
        intent.resourceBoundaryRevision !== childResourceBoundaryRevision ||
        parent.projectId !== projectId ||
        child.projectId !== projectId ||
        child.parentWorkspaceId !== delegation.parentWorkspaceId ||
        parent.lifecycle !== "Active" ||
        child.lifecycle !== "Active" ||
        child.revision !== delegation.expectedChildWorkspaceRevision ||
        child.resourceBoundaryRevision !== childResourceBoundaryRevision ||
        delegation.expectedChildOwnershipRevision !== 0
      ) {
        return yield* Effect.fail({
          _tag: "WorkspaceRepositoryRevisionConflict" as const,
        });
      }
      if (Option.isNone(environmentResolver)) {
        return yield* Effect.fail<EnvironmentError>({
          _tag: "EnvironmentError",
          cause: "the delegated canonical scope cannot be resolved",
        });
      }
      const isolatedAddress: ResourceAddress = {
        _tag: "FileTree",
        path: isolatedTreePath,
      };
      const observation = yield* environmentResolver.value
        .observe(projectId, [isolatedAddress])
        .pipe(
          Effect.mapError(
            (error): EnvironmentError => ({
              _tag: "EnvironmentError",
              cause: { _tag: error._tag },
            }),
          ),
        );
      const matchingEntries = observation.entries.filter(
        (entry) =>
          JSON.stringify(entry.address) === JSON.stringify(isolatedAddress),
      );
      const isolatedEntry = matchingEntries[0];
      if (
        matchingEntries.length !== 1 ||
        isolatedEntry === undefined ||
        isolatedEntry.probe.exists !== true
      ) {
        return yield* Effect.fail<EnvironmentError>({
          _tag: "EnvironmentError",
          cause: "the isolated child working tree resource is unavailable",
        });
      }
      const region = isolatedEntry.resolved;
      const childClaimId = yield* ids.generate<string>(
        "ResourceOwnershipClaim",
      );
      const activatedAt = yield* clock.now();
      const childClaim: ResourceOwnershipClaimRecord = {
        claimId: childClaimId,
        workspaceId: childWorkspaceId,
        region,
        sourceAddressSnapshot: isolatedAddress,
        resourceBoundaryRevision: childResourceBoundaryRevision,
        resolvedAtEnvironmentRevision: observation.observedRevision,
        createdAt: activatedAt,
        releasedAt: null,
        exclusions: [],
        delegatingWorkspaceId: delegation.parentWorkspaceId,
        delegationSourceId,
        claimRevision: 1,
      };

      return yield* tx.transact(
        Effect.gen(function* () {
          const currentIntent = yield* activationIntents.find(
            projectId,
            childWorkspaceId,
            childResourceBoundaryRevision,
          );
          if (Option.isNone(currentIntent)) {
            return yield* Effect.fail({
              _tag: "PersistenceCorruption" as const,
              repository: "WorkspaceResourceActivationStore" as const,
              operation: "activate-delegated-ownership",
              reason: "the durable activation intent disappeared",
            });
          }
          const currentDelegation = currentIntent.value.delegation;
          if (
            currentDelegation === undefined ||
            currentDelegation === null ||
            JSON.stringify(currentDelegation) !== JSON.stringify(delegation)
          ) {
            return yield* Effect.fail({
              _tag: "PersistenceCorruption" as const,
              repository: "WorkspaceResourceActivationStore" as const,
              operation: "activate-delegated-ownership",
              reason: "the durable delegation identity changed before commit",
            });
          }
          if (currentIntent.value.status === "Active") {
            return yield* replayIsolatedDelegation(
              delegation.parentWorkspaceId,
              childWorkspaceId,
              delegationSourceId,
              isolatedTreePath,
            );
          }
          const parentWorkspace = yield* workspaces.findById(
            delegation.parentWorkspaceId,
          );
          const childWorkspace = yield* workspaces.findById(childWorkspaceId);
          if (
            Option.isNone(parentWorkspace) ||
            Option.isNone(childWorkspace) ||
            parentWorkspace.value.projectId !== projectId ||
            childWorkspace.value.projectId !== projectId ||
            childWorkspace.value.parentWorkspaceId !==
              delegation.parentWorkspaceId ||
            parentWorkspace.value.lifecycle !== "Active" ||
            childWorkspace.value.lifecycle !== "Active" ||
            childWorkspace.value.revision !==
              delegation.expectedChildWorkspaceRevision ||
            childWorkspace.value.resourceBoundaryRevision !==
              childResourceBoundaryRevision ||
            isolatedChildTreePath(childWorkspace.value.isolationRoot) !==
              isolatedTreePath
          ) {
            return yield* Effect.fail({
              _tag: "WorkspaceRepositoryRevisionConflict" as const,
            });
          }
          const currentEnvironment = yield* revisions.current(projectId);
          if (
            Option.isSome(currentEnvironment) &&
            currentEnvironment.value !== observation.observedRevision
          ) {
            return yield* Effect.fail<ResourceResolutionStale>({
              _tag: "ResourceResolutionStale",
              observed: observation.observedRevision,
              current: currentEnvironment.value,
            });
          }
          const parentClaims = yield* repository.listActiveByWorkspace(
            delegation.parentWorkspaceId,
          );
          const childClaims =
            yield* repository.listActiveByWorkspace(childWorkspaceId);
          const parentClaim = parentClaims[0];
          if (
            parentClaims.length < 1 ||
            parentClaim === undefined ||
            childClaims.length !== 0
          ) {
            return yield* Effect.fail<ResourceOwnershipRepositoryError>({
              _tag: "PersistenceConstraintViolation",
              repository: "ResourceOwnershipRepository",
              operation: "activate-delegated-ownership",
              constraintKind: "Constraint",
              constraint: "delegation-ownership-revision-shape",
            });
          }
          const activeConflicts = yield* repository.loadActiveConflicts(
            region.resourceSpaceId,
          );
          for (const existing of activeConflicts) {
            if (
              ownershipRegionsOverlap(
                {
                  allow: existing.region,
                  exclusions: existing.exclusions ?? [],
                },
                { allow: childClaim.region, exclusions: [] },
                resourceRegionComparator,
              )
            ) {
              return yield* Effect.fail<ResourceOwnershipRepositoryError>({
                _tag: "PersistenceConstraintViolation",
                repository: "ResourceOwnershipRepository",
                operation: "activate-delegated-ownership",
                constraintKind: "Constraint",
                constraint: "effective-resource-ownership-overlap",
              });
            }
          }
          yield* repository.insertClaim(childClaim);
          yield* revisions.record(projectId, observation.observedRevision);
          const committedAt = yield* clock.now();
          const activated = yield* activationIntents.compareAndSetActive(
            projectId,
            childWorkspaceId,
            childResourceBoundaryRevision,
            committedAt,
            committedAt,
            delegationSourceId,
          );
          if (!activated) {
            return yield* Effect.fail({
              _tag: "PersistenceCorruption" as const,
              repository: "WorkspaceResourceActivationStore" as const,
              operation: "activate-delegated-ownership",
              reason: "the exact Pending delegation intent CAS failed",
            });
          }
          const ownershipEvent: PendingDomainEvent = {
            projectId,
            eventType: "ResourceOwnershipChanged",
            eventVersion: 2,
            occurredAt: committedAt,
            aggregateRef: delegation.parentWorkspaceId,
            actor: delegation.approvedBy,
            causedByCommandId: delegation.causedByCommandId,
            payload: {
              _tag: "ResourceOwnershipChanged",
              operation: "Delegated",
              delegation: {
                delegationSourceId,
                formationProposalId: delegation.formationProposalId,
                formationProposalRevision: delegation.formationProposalRevision,
                parentWorkspaceId: delegation.parentWorkspaceId,
                childWorkspaceId,
                approvedBy: delegation.approvedBy,
                causedByCommandId: delegation.causedByCommandId,
              },
              parentClaim,
              childClaim,
            },
          };
          const activationEvent: PendingDomainEvent = {
            projectId,
            eventType: "WorkspaceResourceActivationChanged",
            eventVersion: 1,
            occurredAt: committedAt,
            aggregateRef: childWorkspaceId,
            actor: activationActor,
            payload: {
              _tag: "WorkspaceResourceActivationChanged",
              workspaceId: childWorkspaceId,
              resourceBoundaryRevision: childResourceBoundaryRevision,
              status: "Active",
            },
          };
          yield* journal
            .append([ownershipEvent, activationEvent])
            .pipe(Effect.provideService(IdGenerator, ids));
          return {
            _tag: "Activated" as const,
            parentClaim,
            childClaim,
          };
        }),
      );
    });

  return { replayIsolatedDelegation, activateIsolatedDelegation };
};
