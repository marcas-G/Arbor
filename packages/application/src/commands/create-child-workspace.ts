import {
  type ContextEpochNumber,
  createSession,
  createWorkspace,
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  type GrantedWorkspaceSandboxAuthorization,
  MAX_WORKSPACE_DEPTH,
  Principal,
  type ProjectId,
  parse,
  type ResourceBoundary,
  type ResourceBoundaryRevision,
  type ResponsibilityBoundAgentBinding,
  type ResponsibilityDefinition,
  type ResponsibilityRevision,
  type ResponsibilityScope,
  type Revision,
  resolveEffectiveWorkspacePermissionMode,
  type SessionId,
  type Workspace,
  type WorkspaceId,
  type WorkspaceIsolationRoot,
  type WorkspacePermissionLineageEntry,
  type WorkspacePermissionMode,
  type WorkspacePolicy,
  workspaceIsolationTreePath,
} from "@arbor/domain";
import type {
  SessionRepositoryService,
  WorkspacePermissionStoreService,
  WorkspaceRepositoryService,
  WorkspaceResourceActivationStoreService,
  WorkspaceSandboxAuthorizationInitializationPortService,
  WorkspaceSandboxAuthorizationStoreService,
} from "@arbor/ports";
import { TransactionPort } from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { FormationDelegationApproval } from "../formation-plan.js";
import { type CommandHandler, withPreparedCompensation } from "../gateway.js";
import { resolveCurrentWorkspaceSandboxAuthorization } from "../workspace-sandbox-authorization.js";
import {
  buildWorkspaceCreatedEvents,
  extractIsolationTreePath,
  findOutOfScopeChildGlobs,
  isResponsibilityScopeWithinCeiling,
  isValidDelegationApproval,
  type PreparedChildIsolation,
  resolveChildResponsibilityScope,
  resolveEffectiveResourceBoundary,
  resolveParentRootPath,
  validateChildIsolationPath,
  type WorkspaceIsolationCleaner,
  type WorkspaceIsolationMaterializationError,
  type WorkspaceIsolationMaterializer,
} from "./create-child-workspace-helpers.js";

export {
  makeRetireChildWorkspaceHandler,
  type RetireChildWorkspaceDependencies,
  type RetireChildWorkspacePayload,
  type RetireChildWorkspaceResult,
} from "./retire-child-workspace.js";
export type {
  WorkspaceIsolationCleaner,
  WorkspaceIsolationMaterializationError,
  WorkspaceIsolationMaterializer,
};
export {
  findOutOfScopeChildGlobs,
  isResponsibilityScopeWithinCeiling,
  resolveChildResponsibilityScope,
};

export interface CreateChildWorkspacePayload {
  readonly parentWorkspaceId: WorkspaceId;
  readonly workspaceId: WorkspaceId;
  readonly primarySession: {
    readonly sessionId: SessionId;
    readonly contextEpoch: ContextEpochNumber;
  };
  readonly name: string;
  readonly responsibilityDefinition: ResponsibilityDefinition;
  readonly responsibilityRevision: ResponsibilityRevision;
  readonly resourceBoundary: ResourceBoundary;
  readonly resourceBoundaryRevision: ResourceBoundaryRevision;
  readonly agentBinding: ResponsibilityBoundAgentBinding;
  readonly workspacePolicy: WorkspacePolicy;
  readonly workspacePolicyRevision: Revision;
  readonly revision: Revision;
  readonly isolationRoot?: WorkspaceIsolationRoot;
  readonly responsibilityScope?: ResponsibilityScope;
  /** @deprecated Legacy S3 ownership carve-out; superseded by isolationRoot + responsibilityScope in v2.0. */
  readonly ownershipDelegationApproval?: FormationDelegationApproval;
}

export interface CreateChildWorkspaceResult {
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId;
  readonly parentWorkspaceId: WorkspaceId;
  readonly primarySessionId: SessionId;
  readonly isolationRoot?: WorkspaceIsolationRoot;
  readonly responsibilityScope?: ResponsibilityScope;
  readonly workspaceAuthorization?: import("@arbor/domain").WorkspaceSandboxAuthorization;
}

export interface CreateChildWorkspaceDependencies {
  readonly workspaces: WorkspaceRepositoryService;
  readonly sessions: SessionRepositoryService;
  readonly activations?: Pick<
    WorkspaceResourceActivationStoreService,
    "insertPending"
  >;
  readonly workspaceAuthorizationInitialization?: WorkspaceSandboxAuthorizationInitializationPortService;
  readonly workspaceAuthorizations?: Pick<
    WorkspaceSandboxAuthorizationStoreService,
    "findCurrent"
  >;
  readonly workspacePermissions?: Pick<
    WorkspacePermissionStoreService,
    "getMode" | "setMode"
  > &
    Partial<Pick<WorkspacePermissionStoreService, "listModesByProject">>;
  readonly clock?: { readonly now: () => Effect.Effect<string> };
  readonly dataDir?: string;
  readonly isolationMaterializer?: WorkspaceIsolationMaterializer;
  readonly isolationCleaner?: WorkspaceIsolationCleaner;
}

const resolveParentAuthorizationForChild = (
  dependencies: CreateChildWorkspaceDependencies,
  projectId: ProjectId,
  parentWorkspaceId: WorkspaceId,
) =>
  Effect.gen(function* () {
    if (dependencies.workspaceAuthorizationInitialization === undefined) {
      return {
        canInitialize: true,
        parentAuthorization: undefined as
          | GrantedWorkspaceSandboxAuthorization
          | undefined,
      };
    }
    if (
      dependencies.workspaceAuthorizations === undefined ||
      dependencies.clock === undefined
    ) {
      return {
        canInitialize: false,
        parentAuthorization: undefined as
          | GrantedWorkspaceSandboxAuthorization
          | undefined,
      };
    }
    const resolved = yield* resolveCurrentWorkspaceSandboxAuthorization(
      {
        workspaces: dependencies.workspaces,
        authorizations: dependencies.workspaceAuthorizations,
      },
      {
        projectId,
        workspaceId: parentWorkspaceId,
        now: yield* dependencies.clock.now(),
      },
    );
    if (resolved._tag === "Authorized") {
      return {
        canInitialize: true,
        parentAuthorization: resolved.authorization,
      };
    }
    return {
      canInitialize: false,
      parentAuthorization: undefined as
        | GrantedWorkspaceSandboxAuthorization
        | undefined,
    };
  });

export const makeCreateChildWorkspaceHandler = (
  dependencies: CreateChildWorkspaceDependencies,
): CommandHandler<CreateChildWorkspacePayload, CreateChildWorkspaceResult> => ({
  commandType: "CreateChildWorkspace",
  schemaVersion: "1",
  authority: {
    tag: "CreateChildWorkspaceAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "CreateChildWorkspaceAuthority" &&
      authority.parentWorkspaceId === payload.parentWorkspaceId,
  },
  stopAdmission: { _tag: "Unclassified" },
  prepare: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      if (
        payload.isolationRoot !== undefined ||
        dependencies.isolationMaterializer === undefined ||
        dependencies.dataDir === undefined
      ) {
        return undefined;
      }
      const txOpt = yield* Effect.serviceOption(TransactionPort);
      if (Option.isNone(txOpt)) {
        return undefined;
      }
      const dataDir = dependencies.dataDir;
      const prepInputs = yield* txOpt.value.transact(
        Effect.gen(function* () {
          if (
            payload.resourceBoundary.basisResponsibilityRevision !==
            payload.responsibilityRevision
          ) {
            return undefined;
          }
          const parent = yield* dependencies.workspaces.findById(
            payload.parentWorkspaceId,
          );
          if (Option.isNone(parent)) {
            return undefined;
          }
          const parentWorkspace = parent.value;
          if (
            parentWorkspace.projectId !== envelope.projectId ||
            parentWorkspace.lifecycle !== "Active" ||
            (parentWorkspace.depth ?? 0) + 1 > MAX_WORKSPACE_DEPTH
          ) {
            return undefined;
          }
          const existingChild = yield* dependencies.workspaces.findById(
            payload.workspaceId,
          );
          if (Option.isSome(existingChild)) {
            return undefined;
          }
          const resolvedScope = resolveChildResponsibilityScope({
            payloadScope: payload.responsibilityScope,
            responsibilityDefinition: payload.responsibilityDefinition,
            parentScope: parentWorkspace.responsibilityScope,
          });
          if (
            parentWorkspace.responsibilityScope !== undefined &&
            !isResponsibilityScopeWithinCeiling(
              resolvedScope,
              parentWorkspace.responsibilityScope,
            )
          ) {
            return undefined;
          }
          if (
            !isValidDelegationApproval(
              payload,
              parentWorkspace,
              dependencies.activations,
            )
          ) {
            return undefined;
          }
          return {
            parentRootPath: resolveParentRootPath(parentWorkspace),
            expectedTreePath: workspaceIsolationTreePath(
              dataDir,
              payload.workspaceId,
            ),
          };
        }),
      );
      if (prepInputs === undefined) {
        return undefined;
      }
      const materializedOutcome = yield* Effect.match(
        dependencies.isolationMaterializer.materialize({
          dataDir,
          workspaceId: payload.workspaceId,
          parentRootPath: prepInputs.parentRootPath,
          expectedTreePath: prepInputs.expectedTreePath,
        }),
        {
          onFailure: (error) => ({ _tag: "Failed" as const, error }),
          onSuccess: (isolationRoot) => ({
            _tag: "Ok" as const,
            isolationRoot,
          }),
        },
      );
      if (materializedOutcome._tag === "Failed") {
        return {
          _tag: "Invalid",
          error: {
            _tag: "ResourceExhausted",
            reason: materializedOutcome.error.reason,
          },
        } satisfies PreparedChildIsolation;
      }
      const materialized = materializedOutcome.isolationRoot;
      const cleanupEffect =
        dependencies.isolationCleaner === undefined
          ? Effect.void
          : dependencies.isolationCleaner.cleanup({
              dataDir,
              workspaceId: payload.workspaceId,
              isolationRoot: materialized,
            });
      const pathRejection = validateChildIsolationPath(
        materialized,
        prepInputs.expectedTreePath,
      );
      if (pathRejection !== undefined) {
        yield* cleanupEffect;
        return {
          _tag: "Invalid",
          error: pathRejection,
        } satisfies PreparedChildIsolation;
      }
      const prepared: PreparedChildIsolation = {
        _tag: "Materialized",
        isolationRoot: materialized,
      };
      return withPreparedCompensation(prepared, cleanupEffect);
    }),
  execute: (envelope, _context, prepared) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      if (
        payload.resourceBoundary.basisResponsibilityRevision !==
        payload.responsibilityRevision
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "resource boundary basis revision mismatch",
        });
      }

      const parent = yield* dependencies.workspaces.findById(
        payload.parentWorkspaceId,
      );
      if (Option.isNone(parent)) {
        return commandErr({
          _tag: "WorkspaceNotFound",
          workspaceId: payload.parentWorkspaceId,
        });
      }
      const parentWorkspace = parent.value;
      if (parentWorkspace.projectId !== envelope.projectId) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "parent workspace belongs to another project",
        });
      }
      if (parentWorkspace.lifecycle !== "Active") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Workspace",
          lifecycle: parentWorkspace.lifecycle,
        });
      }
      const nextDepth = (parentWorkspace.depth ?? 0) + 1;
      if (nextDepth > MAX_WORKSPACE_DEPTH) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: `child workspace exceeds maximum recursion depth (${MAX_WORKSPACE_DEPTH})`,
        });
      }

      const resolvedScope = resolveChildResponsibilityScope({
        payloadScope: payload.responsibilityScope,
        responsibilityDefinition: payload.responsibilityDefinition,
        parentScope: parentWorkspace.responsibilityScope,
      });
      if (
        parentWorkspace.responsibilityScope !== undefined &&
        !isResponsibilityScopeWithinCeiling(
          resolvedScope,
          parentWorkspace.responsibilityScope,
        )
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "child workspace responsibilityScope exceeds parent workspace ceiling",
        });
      }

      const delegation = payload.ownershipDelegationApproval;
      if (
        !isValidDelegationApproval(
          payload,
          parentWorkspace,
          dependencies.activations,
        )
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "formation ownership delegation approval binding is invalid or stale",
        });
      }

      const preparedIsolation = prepared as PreparedChildIsolation | undefined;
      if (preparedIsolation?._tag === "Invalid") {
        return commandErr(preparedIsolation.error);
      }

      let resolvedIsolationRoot = payload.isolationRoot;
      let materializedInExecute = false;
      if (resolvedIsolationRoot === undefined) {
        if (preparedIsolation?._tag === "Materialized") {
          resolvedIsolationRoot = preparedIsolation.isolationRoot;
        } else if (
          dependencies.isolationMaterializer !== undefined &&
          dependencies.dataDir !== undefined
        ) {
          const expectedTreePath = workspaceIsolationTreePath(
            dependencies.dataDir,
            payload.workspaceId,
          );
          const materializedOutcome = yield* Effect.match(
            dependencies.isolationMaterializer.materialize({
              dataDir: dependencies.dataDir,
              workspaceId: payload.workspaceId,
              parentRootPath: resolveParentRootPath(parentWorkspace),
              expectedTreePath,
            }),
            {
              onFailure: (error) => ({ _tag: "Failed" as const, error }),
              onSuccess: (isolationRoot) => ({
                _tag: "Ok" as const,
                isolationRoot,
              }),
            },
          );
          if (materializedOutcome._tag === "Failed") {
            return commandErr({
              _tag: "ResourceExhausted",
              reason: materializedOutcome.error.reason,
            });
          }
          resolvedIsolationRoot = materializedOutcome.isolationRoot;
          materializedInExecute = true;
        }
      }

      const cleanupDirectMaterialized =
        materializedInExecute &&
        dependencies.isolationCleaner !== undefined &&
        dependencies.dataDir !== undefined
          ? dependencies.isolationCleaner.cleanup({
              dataDir: dependencies.dataDir,
              workspaceId: payload.workspaceId,
              ...(resolvedIsolationRoot === undefined
                ? {}
                : { isolationRoot: resolvedIsolationRoot }),
            })
          : Effect.void;

      if (resolvedIsolationRoot !== undefined) {
        const expectedTreePath =
          dependencies.dataDir === undefined
            ? undefined
            : workspaceIsolationTreePath(
                dependencies.dataDir,
                payload.workspaceId,
              );
        const pathRejection = validateChildIsolationPath(
          resolvedIsolationRoot,
          expectedTreePath,
        );
        if (pathRejection !== undefined) {
          yield* cleanupDirectMaterialized;
          return commandErr(pathRejection);
        }
      }

      const { canInitialize, parentAuthorization } =
        yield* resolveParentAuthorizationForChild(
          dependencies,
          envelope.projectId,
          payload.parentWorkspaceId,
        );

      const isolationTreePath = extractIsolationTreePath(resolvedIsolationRoot);
      const effectiveResourceBoundary = resolveEffectiveResourceBoundary({
        resourceBoundary: payload.resourceBoundary,
        hasDelegation: delegation !== undefined,
        hasPayloadIsolationRoot: payload.isolationRoot !== undefined,
        isolationTreePath,
      });

      yield* Effect.gen(function* () {
        yield* dependencies.workspaces.create(
          createWorkspace({
            workspaceId: payload.workspaceId,
            projectId: envelope.projectId,
            parentWorkspaceId: payload.parentWorkspaceId,
            name: payload.name,
            responsibilityDefinition: payload.responsibilityDefinition,
            responsibilityRevision: payload.responsibilityRevision,
            resourceBoundary: effectiveResourceBoundary,
            resourceBoundaryRevision: payload.resourceBoundaryRevision,
            agentBinding: payload.agentBinding,
            primarySessionId: payload.primarySession.sessionId,
            workspacePolicy: payload.workspacePolicy,
            workspacePolicyRevision: payload.workspacePolicyRevision,
            revision: payload.revision,
            depth: nextDepth,
            responsibilityScope: resolvedScope,
            ...(resolvedIsolationRoot === undefined
              ? {}
              : { isolationRoot: resolvedIsolationRoot }),
          }),
        );
        yield* dependencies.sessions.create(
          createSession({
            sessionId: payload.primarySession.sessionId,
            binding: {
              _tag: "WorkspacePrimary",
              workspaceId: payload.workspaceId,
            },
            contextEpoch: payload.primarySession.contextEpoch,
          }),
        );
        if (dependencies.workspacePermissions !== undefined) {
          const perms = dependencies.workspacePermissions;
          let inheritedMode: WorkspacePermissionMode =
            DEFAULT_WORKSPACE_PERMISSION_MODE;
          if (perms.listModesByProject !== undefined) {
            const projectModes = yield* perms.listModesByProject(
              envelope.projectId,
            );
            const modeMap = new Map(
              projectModes.map((record) => [record.workspaceId, record.mode]),
            );
            const lineage: WorkspacePermissionLineageEntry[] = [];
            const visited = new Set<WorkspaceId>();
            let cursor: WorkspaceId | null = parentWorkspace.workspaceId;
            let cachedWs: Workspace | undefined = parentWorkspace;
            while (cursor !== null && !visited.has(cursor)) {
              visited.add(cursor);
              let wsEntry: Workspace;
              if (cachedWs !== undefined) {
                wsEntry = cachedWs;
                cachedWs = undefined;
              } else {
                const found: Option.Option<Workspace> =
                  yield* dependencies.workspaces.findById(cursor);
                if (Option.isNone(found)) break;
                wsEntry = found.value;
              }
              lineage.push({
                workspaceId: wsEntry.workspaceId,
                parentWorkspaceId: wsEntry.parentWorkspaceId,
                mode:
                  modeMap.get(wsEntry.workspaceId) ??
                  DEFAULT_WORKSPACE_PERMISSION_MODE,
              });
              cursor = wsEntry.parentWorkspaceId;
            }
            if (lineage.length > 0) {
              inheritedMode = resolveEffectiveWorkspacePermissionMode({
                projectId: envelope.projectId,
                workspaceId: parentWorkspace.workspaceId,
                lineage,
              }).effectiveMode;
            }
          } else {
            const parentModeOpt = yield* perms.getMode(
              parentWorkspace.workspaceId,
            );
            inheritedMode = Option.isSome(parentModeOpt)
              ? parentModeOpt.value.mode
              : DEFAULT_WORKSPACE_PERMISSION_MODE;
          }
          yield* perms.setMode({
            record: {
              workspaceId: payload.workspaceId,
              projectId: envelope.projectId,
              mode: inheritedMode,
              humanLocked: false,
              revision: 0,
              updatedAt: envelope.issuedAt,
              updatedBy: parse(Principal)(String(envelope.actor)),
              reason: "inherited from parent workspace",
            },
            expectedRevision: 0,
          });
        }
      }).pipe(Effect.onError(() => cleanupDirectMaterialized));

      const initialization =
        dependencies.workspaceAuthorizationInitialization === undefined ||
        !canInitialize
          ? undefined
          : yield* dependencies.workspaceAuthorizationInitialization
              .initialize({
                projectId: envelope.projectId,
                workspaceId: payload.workspaceId,
                commandId: envelope.commandId,
                actorPrincipal: parse(Principal)(String(envelope.actor)),
                resourceBoundaryRevision: payload.resourceBoundaryRevision,
                workspacePolicyRevision: payload.workspacePolicyRevision,
                recordedAt: envelope.issuedAt,
                providerId: "linux-bwrap",
                networkPolicy: {
                  version: 1,
                  mode: "Restricted",
                  destinations: [],
                },
                ...(parentAuthorization === undefined
                  ? {}
                  : { parentAuthorization }),
              })
              .pipe(Effect.onError(() => cleanupDirectMaterialized));

      if (delegation !== undefined) {
        const activationStore = dependencies.activations;
        if (activationStore === undefined) {
          yield* cleanupDirectMaterialized;
          return yield* Effect.die(
            new Error("S3 formation requires the activation intent store"),
          );
        }
        yield* activationStore
          .insertPending({
            projectId: envelope.projectId,
            workspaceId: payload.workspaceId,
            resourceBoundaryRevision: payload.resourceBoundaryRevision,
            status: "Pending",
            createdAt: envelope.issuedAt,
            updatedAt: envelope.issuedAt,
            activatedAt: null,
            delegation: { ...delegation },
          })
          .pipe(Effect.onError(() => cleanupDirectMaterialized));
      } else if (
        isolationTreePath !== undefined &&
        dependencies.activations !== undefined
      ) {
        yield* dependencies.activations
          .insertPending({
            projectId: envelope.projectId,
            workspaceId: payload.workspaceId,
            resourceBoundaryRevision: payload.resourceBoundaryRevision,
            status: "Pending",
            createdAt: envelope.issuedAt,
            updatedAt: envelope.issuedAt,
            activatedAt: null,
          })
          .pipe(Effect.onError(() => cleanupDirectMaterialized));
      }

      const initializedAuthorization =
        initialization?._tag === "Initialized"
          ? initialization.authorization
          : undefined;
      const events = buildWorkspaceCreatedEvents({
        projectId: envelope.projectId,
        workspaceId: payload.workspaceId,
        parentWorkspaceId: payload.parentWorkspaceId,
        name: payload.name,
        responsibilityScope: resolvedScope,
        ...(resolvedIsolationRoot === undefined
          ? {}
          : { isolationRoot: resolvedIsolationRoot }),
        actor: envelope.actor,
        commandId: envelope.commandId,
        occurredAt: envelope.issuedAt,
        initializedAuthorization,
      });

      return commandOk({
        result: {
          workspaceId: payload.workspaceId,
          projectId: envelope.projectId,
          parentWorkspaceId: payload.parentWorkspaceId,
          primarySessionId: payload.primarySession.sessionId,
          ...(payload.responsibilityScope === undefined
            ? {}
            : { responsibilityScope: resolvedScope }),
          ...(resolvedIsolationRoot === undefined
            ? {}
            : { isolationRoot: resolvedIsolationRoot }),
          ...(initializedAuthorization === undefined
            ? {}
            : { workspaceAuthorization: initializedAuthorization }),
        },
        events,
      });
    }),
});
