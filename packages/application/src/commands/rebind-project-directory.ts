import {
  type Actor,
  type CommandId,
  type DomainError,
  decodeWorkspaceSandboxAuthorization,
  type GrantedWorkspaceSandboxAuthorization,
  type NewProjectResourceSource,
  type Principal,
  type ProjectId,
  type ResourceBoundaryRevision,
  type Revision,
  rebindProjectDirectory,
  updateResourceBoundary,
} from "@arbor/domain";
import {
  type ClockService,
  type DomainEventJournalError,
  type DomainEventJournalService,
  IdGenerator,
  type IdGeneratorService,
  type ProjectRepositoryError,
  type ProjectRepositoryService,
  type TransactionOperationalFailure,
  type TransactionPortService,
  type WorkspaceRepositoryError,
  type WorkspaceRepositoryService,
  type WorkspaceResourceActivationStoreError,
  type WorkspaceResourceActivationStoreService,
  type WorkspaceSandboxAuthorizationStoreError,
  type WorkspaceSandboxAuthorizationStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export interface PreparedProjectDirectory {
  readonly path: string;
  readonly resourceSource: NewProjectResourceSource;
}

export type RebindProjectDirectoryFailure =
  | DomainError
  | { readonly _tag: "ProjectNotFound"; readonly projectId: ProjectId }
  | {
      readonly _tag: "WorkspaceNotFound";
      readonly workspaceId: import("@arbor/domain").WorkspaceId;
    }
  | {
      readonly _tag: "DirectoryPreparationFailed";
      readonly reason: string;
    }
  | {
      readonly _tag: "PersistencePortUnavailable";
      readonly reason: string;
    };

export type RebindProjectDirectoryOutcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: RebindProjectDirectoryFailure };

const okOutcome = <A>(value: A): RebindProjectDirectoryOutcome<A> => ({
  ok: true,
  value,
});

const errOutcome = <A>(
  error: RebindProjectDirectoryFailure,
): RebindProjectDirectoryOutcome<A> => ({
  ok: false,
  error,
});

export type RebindProjectDirectoryInfraError =
  | ProjectRepositoryError
  | WorkspaceRepositoryError
  | WorkspaceSandboxAuthorizationStoreError
  | WorkspaceResourceActivationStoreError
  | DomainEventJournalError
  | TransactionOperationalFailure;

export interface RebindProjectDirectoryDependencies {
  readonly tx: TransactionPortService;
  readonly projects: Pick<
    ProjectRepositoryService,
    "findById" | "rebindResourceSourceIfRevision"
  >;
  readonly workspaces: Pick<
    WorkspaceRepositoryService,
    "findById" | "updateResourceBoundaryIfRevision"
  >;
  readonly prepareProjectDirectory: (
    directoryPath: string,
  ) => Effect.Effect<PreparedProjectDirectory, { readonly reason: string }>;
  readonly sandboxAuthorizations?: Pick<
    WorkspaceSandboxAuthorizationStoreService,
    "findCurrent" | "appendCommitted"
  >;
  readonly activationIntents?: Pick<
    WorkspaceResourceActivationStoreService,
    "insertPending"
  >;
  readonly journal?: Pick<DomainEventJournalService, "append">;
  readonly idGen?: IdGeneratorService;
  readonly clock?: Pick<ClockService, "now">;
}

export interface RebindProjectDirectoryCommandInput {
  readonly projectId: ProjectId;
  readonly directoryPath: string;
  readonly expectedRevision: Revision;
  readonly confirmRebind: boolean;
  readonly authorized: boolean;
  readonly actor: Actor;
  readonly principal?: Principal;
  readonly commandId?: CommandId;
  readonly auditSummary?: string;
  readonly issuedAt?: string;
}

export interface RebindProjectDirectoryCommandResult {
  readonly projectId: ProjectId;
  readonly revision: Revision;
  readonly directoryPath: string;
  readonly resourceSource: NewProjectResourceSource;
  readonly resourceBoundaryRevision: ResourceBoundaryRevision;
}

export const executeRebindProjectDirectory = (
  deps: RebindProjectDirectoryDependencies,
  input: RebindProjectDirectoryCommandInput,
): Effect.Effect<
  RebindProjectDirectoryOutcome<RebindProjectDirectoryCommandResult>,
  RebindProjectDirectoryInfraError
> =>
  Effect.gen(function* () {
    if (deps.projects.rebindResourceSourceIfRevision === undefined) {
      return errOutcome<RebindProjectDirectoryCommandResult>({
        _tag: "PersistencePortUnavailable",
        reason: "ProjectRepository.rebindResourceSourceIfRevision is absent",
      });
    }

    // BE-P1-01: Perform host directory validation / realpath FS I/O strictly
    // outside the SQLite write transaction so the DB writer lock is never held
    // across filesystem calls.
    const preparedResult = yield* deps
      .prepareProjectDirectory(input.directoryPath)
      .pipe(
        Effect.matchEffect({
          onFailure: (cause) =>
            Effect.succeed({
              _tag: "Failure" as const,
              reason: cause.reason,
            }),
          onSuccess: (value) =>
            Effect.succeed({ _tag: "Success" as const, value }),
        }),
      );
    if (preparedResult._tag === "Failure") {
      return errOutcome<RebindProjectDirectoryCommandResult>({
        _tag: "DirectoryPreparationFailed",
        reason: preparedResult.reason,
      });
    }
    const prepared = preparedResult.value;
    const rebindResourceSourceIfRevision =
      deps.projects.rebindResourceSourceIfRevision;

    return yield* deps.tx.transact<
      RebindProjectDirectoryOutcome<RebindProjectDirectoryCommandResult>,
      RebindProjectDirectoryInfraError,
      never
    >(
      Effect.gen(function* () {
        const foundProject = yield* deps.projects.findById(input.projectId);
        if (Option.isNone(foundProject)) {
          return errOutcome({
            _tag: "ProjectNotFound",
            projectId: input.projectId,
          });
        }
        const project = foundProject.value;

        const reboundAt =
          input.issuedAt ??
          (deps.clock !== undefined
            ? yield* deps.clock.now()
            : new Date().toISOString());

        const transitioned = rebindProjectDirectory(project, {
          authorized: input.authorized,
          confirmRebind: input.confirmRebind,
          expectedRevision: input.expectedRevision,
          resourceSource: prepared.resourceSource,
          directoryPath: prepared.path,
          reboundAt,
          ...(input.auditSummary !== undefined
            ? { auditSummary: input.auditSummary }
            : {}),
        });
        if (!transitioned.ok) {
          return errOutcome(transitioned.error);
        }

        const audit = transitioned.value.directoryRebind;
        if (audit === undefined) {
          return errOutcome({
            _tag: "PersistencePortUnavailable",
            reason: "rebindProjectDirectory omitted audit metadata",
          });
        }

        const foundWorkspace = yield* deps.workspaces.findById(
          project.rootWorkspaceId,
        );
        if (Option.isNone(foundWorkspace)) {
          return errOutcome({
            _tag: "WorkspaceNotFound",
            workspaceId: project.rootWorkspaceId,
          });
        }

        const workspace = foundWorkspace.value;
        const boundaryTransition = updateResourceBoundary(workspace, {
          authorized: true,
          expectedRevision: workspace.revision,
          resourceBoundary: {
            basisResponsibilityRevision: workspace.responsibilityRevision,
            addresses: [{ _tag: "FileTree", path: prepared.path }],
          },
          ownershipOverlapDetected: false,
        });
        if (!boundaryTransition.ok) {
          return errOutcome(boundaryTransition.error);
        }

        yield* rebindResourceSourceIfRevision(
          project.projectId,
          project.revision,
          prepared.resourceSource,
          transitioned.value.revision,
          audit,
        );

        yield* deps.workspaces.updateResourceBoundaryIfRevision(
          workspace.workspaceId,
          workspace.revision,
          boundaryTransition.value.resourceBoundary,
          boundaryTransition.value.resourceBoundaryRevision,
          boundaryTransition.value.revision,
        );

        if (deps.activationIntents !== undefined) {
          yield* deps.activationIntents.insertPending({
            projectId: project.projectId,
            workspaceId: workspace.workspaceId,
            resourceBoundaryRevision:
              boundaryTransition.value.resourceBoundaryRevision,
            status: "Pending",
            createdAt: reboundAt,
            updatedAt: reboundAt,
            activatedAt: null,
          });
        }

        if (deps.sandboxAuthorizations !== undefined) {
          const currentAuth = yield* deps.sandboxAuthorizations.findCurrent(
            project.projectId,
            workspace.workspaceId,
          );
          if (
            Option.isSome(currentAuth) &&
            currentAuth.value.state === "Granted"
          ) {
            const previous = currentAuth.value;
            const notExpired =
              previous.expiresAt === null ||
              Date.parse(previous.expiresAt) > Date.parse(reboundAt);
            if (notExpired) {
              const commandId: CommandId =
                input.commandId ??
                (deps.idGen !== undefined
                  ? yield* deps.idGen.generate<CommandId>("CommandId")
                  : previous.commandId);
              const humanPrincipal =
                input.principal?.startsWith("user:") &&
                input.principal.length > 5
                  ? input.principal
                  : undefined;
              const actorPrincipal = humanPrincipal ?? previous.actorPrincipal;
              const origin: GrantedWorkspaceSandboxAuthorization["origin"] =
                humanPrincipal !== undefined
                  ? { kind: "Human", principal: humanPrincipal }
                  : previous.origin;
              const candidate: GrantedWorkspaceSandboxAuthorization = {
                ...previous,
                authorizationRevision: previous.authorizationRevision + 1,
                commandId,
                actorPrincipal,
                recordedAt: reboundAt,
                origin,
                resourceBoundaryRevision:
                  boundaryTransition.value.resourceBoundaryRevision,
                workspacePolicyRevision:
                  boundaryTransition.value.workspacePolicyRevision,
              };
              const validated = decodeWorkspaceSandboxAuthorization(candidate);
              if (validated !== undefined) {
                yield* deps.sandboxAuthorizations.appendCommitted(validated);
              }
            }
          }
        }

        if (deps.journal !== undefined && deps.idGen !== undefined) {
          yield* deps.journal
            .append([
              {
                projectId: project.projectId,
                eventType: "ResourceBoundaryChanged",
                eventVersion: 1,
                occurredAt: reboundAt,
                aggregateRef: workspace.workspaceId,
                actor: input.actor,
                payload: {
                  workspaceId: workspace.workspaceId,
                  resourceBoundary: boundaryTransition.value.resourceBoundary,
                  resourceBoundaryRevision:
                    boundaryTransition.value.resourceBoundaryRevision,
                  revision: boundaryTransition.value.revision,
                },
              },
            ])
            .pipe(Effect.provideService(IdGenerator, deps.idGen));
        }

        return okOutcome({
          projectId: project.projectId,
          revision: transitioned.value.revision,
          directoryPath: prepared.path,
          resourceSource: prepared.resourceSource,
          resourceBoundaryRevision:
            boundaryTransition.value.resourceBoundaryRevision,
        });
      }),
    );
  });
