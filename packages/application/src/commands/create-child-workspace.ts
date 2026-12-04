import {
  type ContextEpochNumber,
  createSession,
  createWorkspace,
  DEFAULT_RESPONSIBILITY_SCOPE,
  type GrantedWorkspaceSandboxAuthorization,
  incrementOrdinal,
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
  Revision,
  retireWorkspace,
  type SessionId,
  validateWorkspaceIsolationRoot,
  type WorkspaceId,
  type WorkspaceIsolationRoot,
  type WorkspacePolicy,
  workspaceIsolationTreePath,
} from "@arbor/domain";
import type {
  ExecutionRepositoryService,
  PendingDomainEvent,
  SessionRepositoryService,
  WorkspaceRepositoryService,
  WorkspaceResourceActivationStoreService,
  WorkspaceSandboxAuthorizationInitializationPortService,
  WorkspaceSandboxAuthorizationStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { FormationDelegationApproval } from "../formation-plan.js";
import type { CommandHandler } from "../gateway.js";
import { resolveCurrentWorkspaceSandboxAuthorization } from "../workspace-sandbox-authorization.js";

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

export interface WorkspaceIsolationMaterializer {
  readonly materialize: (input: {
    readonly dataDir: string;
    readonly workspaceId: WorkspaceId;
    readonly parentRootPath: string;
    readonly expectedTreePath: string;
  }) => Effect.Effect<WorkspaceIsolationRoot, never>;
}

export interface WorkspaceIsolationCleaner {
  readonly cleanup: (input: {
    readonly dataDir: string;
    readonly workspaceId: WorkspaceId;
    readonly isolationRoot?: WorkspaceIsolationRoot;
  }) => Effect.Effect<void, never>;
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
  readonly clock?: { readonly now: () => Effect.Effect<string> };
  readonly dataDir?: string;
  readonly isolationMaterializer?: WorkspaceIsolationMaterializer;
}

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
  execute: (envelope) =>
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
      let resolvedIsolationRoot = payload.isolationRoot;
      if (
        resolvedIsolationRoot === undefined &&
        dependencies.isolationMaterializer !== undefined &&
        dependencies.dataDir !== undefined
      ) {
        const parentFileAddress =
          parentWorkspace.resourceBoundary.addresses.find(
            (addr) => addr._tag === "FileTree" || addr._tag === "GitWorktree",
          );
        const parentRootPath =
          parentWorkspace.isolationRoot?._tag === "ProjectRootDirect"
            ? parentWorkspace.isolationRoot.hostRealPath
            : parentWorkspace.isolationRoot?._tag === "IsolatedGitWorktree"
              ? parentWorkspace.isolationRoot.worktreePath
              : parentWorkspace.isolationRoot?._tag === "IsolatedSnapshotCopy"
                ? parentWorkspace.isolationRoot.copyPath
                : (parentFileAddress?.path ?? "");
        const expectedTreePath = workspaceIsolationTreePath(
          dependencies.dataDir,
          payload.workspaceId,
        );
        resolvedIsolationRoot =
          yield* dependencies.isolationMaterializer.materialize({
            dataDir: dependencies.dataDir,
            workspaceId: payload.workspaceId,
            parentRootPath,
            expectedTreePath,
          });
      }
      if (resolvedIsolationRoot !== undefined) {
        const validated = validateWorkspaceIsolationRoot(
          false,
          resolvedIsolationRoot,
        );
        if (!validated.ok) {
          return commandErr(validated.error);
        }
        if (dependencies.dataDir !== undefined) {
          const expectedTreePath = workspaceIsolationTreePath(
            dependencies.dataDir,
            payload.workspaceId,
          );
          const actualTreePath =
            resolvedIsolationRoot._tag === "IsolatedGitWorktree"
              ? resolvedIsolationRoot.worktreePath
              : resolvedIsolationRoot._tag === "IsolatedSnapshotCopy"
                ? resolvedIsolationRoot.copyPath
                : "";
          if (actualTreePath !== expectedTreePath) {
            return commandErr({
              _tag: "AuthorityDenied",
              reason: `child workspace isolation tree must be materialized at ${expectedTreePath}`,
            });
          }
        }
      }
      const deriveScopeFromIncludes = (
        includes: ReadonlyArray<string>,
      ): ResponsibilityScope | undefined => {
        const globs: string[] = [];
        for (const raw of includes) {
          const trimmed = raw
            .trim()
            .replaceAll("\\", "/")
            .replace(/^\.?\//u, "")
            .replace(/\/+$/u, "");
          if (
            trimmed.length === 0 ||
            trimmed === "." ||
            trimmed.includes("..")
          ) {
            continue;
          }
          if (trimmed.includes("*")) {
            globs.push(trimmed);
          } else {
            globs.push(trimmed);
            const lastSegment = trimmed.split("/").at(-1) ?? "";
            if (!lastSegment.includes(".")) {
              globs.push(`${trimmed}/**`);
            }
          }
        }
        return globs.length > 0
          ? { allowedWriteGlobs: [...new Set(globs)] }
          : undefined;
      };
      const resolvedScope =
        payload.responsibilityScope ??
        deriveScopeFromIncludes(payload.responsibilityDefinition.includes) ??
        DEFAULT_RESPONSIBILITY_SCOPE;
      const delegation = payload.ownershipDelegationApproval;
      if (delegation !== undefined) {
        const identity = (address: unknown): string | null => {
          if (
            typeof address !== "object" ||
            address === null ||
            Array.isArray(address)
          )
            return null;
          const value = address as Record<string, unknown>;
          switch (value._tag) {
            case "FileTree":
              return typeof value.path === "string"
                ? `FileTree:${value.path}`
                : null;
            case "GitWorktree":
              return typeof value.path === "string"
                ? `GitWorktree:${value.path}:${String(value.repositoryRef ?? "")}:${String(value.branch ?? "")}`
                : null;
            case "DatabaseNamespace":
              return typeof value.namespace === "string"
                ? `DatabaseNamespace:${value.namespace}`
                : null;
            case "ExternalResource":
              return typeof value.address === "string"
                ? `ExternalResource:${value.address}`
                : null;
            default:
              return null;
          }
        };
        const delegatedIdentities = delegation.addresses.map(identity);
        if (
          dependencies.activations === undefined ||
          delegation.delegationSourceId !==
            `formation:${delegation.formationProposalId}:${delegation.formationProposalRevision}` ||
          delegation.parentWorkspaceId !== payload.parentWorkspaceId ||
          delegation.expectedParentWorkspaceRevision !==
            parentWorkspace.revision ||
          delegation.expectedParentBoundaryRevision !==
            parentWorkspace.resourceBoundaryRevision ||
          delegation.expectedChildWorkspaceRevision !== payload.revision ||
          delegation.expectedParentOwnershipRevision < 0 ||
          !Number.isSafeInteger(delegation.expectedParentOwnershipRevision) ||
          delegation.expectedChildOwnershipRevision !== 0 ||
          delegation.addresses.length === 0 ||
          delegation.addresses.length > 16 ||
          delegatedIdentities.some((value) => value === null) ||
          new Set(delegatedIdentities).size !== delegatedIdentities.length
        ) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason:
              "formation ownership delegation approval binding is invalid or stale",
          });
        }
      }

      let parentAuthorization: GrantedWorkspaceSandboxAuthorization | undefined;
      let canInitializeAuthorization =
        dependencies.workspaceAuthorizationInitialization === undefined;
      if (dependencies.workspaceAuthorizationInitialization !== undefined) {
        if (
          dependencies.workspaceAuthorizations === undefined ||
          dependencies.clock === undefined
        ) {
          canInitializeAuthorization = false;
        } else {
          const resolved = yield* resolveCurrentWorkspaceSandboxAuthorization(
            {
              workspaces: dependencies.workspaces,
              authorizations: dependencies.workspaceAuthorizations,
            },
            {
              projectId: envelope.projectId,
              workspaceId: payload.parentWorkspaceId,
              now: yield* dependencies.clock.now(),
            },
          );
          if (resolved._tag === "Authorized") {
            parentAuthorization = resolved.authorization;
            canInitializeAuthorization = true;
          } else {
            canInitializeAuthorization = false;
          }
        }
      }

      const isolationTreePath =
        resolvedIsolationRoot?._tag === "IsolatedGitWorktree"
          ? resolvedIsolationRoot.worktreePath
          : resolvedIsolationRoot?._tag === "IsolatedSnapshotCopy"
            ? resolvedIsolationRoot.copyPath
            : undefined;
      const nonFsAddresses = payload.resourceBoundary.addresses.filter(
        (addr) => addr._tag !== "FileTree" && addr._tag !== "GitWorktree",
      );
      const effectiveResourceBoundary: ResourceBoundary =
        payload.isolationRoot === undefined &&
        delegation === undefined &&
        isolationTreePath !== undefined
          ? {
              basisResponsibilityRevision:
                payload.resourceBoundary.basisResponsibilityRevision,
              addresses: [
                { _tag: "FileTree", path: isolationTreePath },
                ...nonFsAddresses,
              ],
            }
          : payload.resourceBoundary;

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
      const initialization =
        dependencies.workspaceAuthorizationInitialization === undefined ||
        !canInitializeAuthorization
          ? undefined
          : yield* dependencies.workspaceAuthorizationInitialization.initialize(
              {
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
                  mode: "Enabled",
                  destinations: [],
                },
                ...(parentAuthorization === undefined
                  ? {}
                  : { parentAuthorization }),
              },
            );
      if (delegation !== undefined) {
        const activationStore = dependencies.activations;
        if (activationStore === undefined) {
          return yield* Effect.die(
            new Error("S3 formation requires the activation intent store"),
          );
        }
        yield* activationStore.insertPending({
          projectId: envelope.projectId,
          workspaceId: payload.workspaceId,
          resourceBoundaryRevision: payload.resourceBoundaryRevision,
          status: "Pending",
          createdAt: envelope.issuedAt,
          updatedAt: envelope.issuedAt,
          activatedAt: null,
          delegation: {
            ...delegation,
          },
        });
      } else if (
        isolationTreePath !== undefined &&
        dependencies.activations !== undefined
      ) {
        yield* dependencies.activations.insertPending({
          projectId: envelope.projectId,
          workspaceId: payload.workspaceId,
          resourceBoundaryRevision: payload.resourceBoundaryRevision,
          status: "Pending",
          createdAt: envelope.issuedAt,
          updatedAt: envelope.issuedAt,
          activatedAt: null,
        });
      }

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "WorkspaceCreated",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.workspaceId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            workspaceId: payload.workspaceId,
            projectId: envelope.projectId,
            parentWorkspaceId: payload.parentWorkspaceId,
            name: payload.name,
            responsibilityScope: resolvedScope,
            ...(resolvedIsolationRoot === undefined
              ? {}
              : { isolationRoot: resolvedIsolationRoot }),
          },
        },
        ...(initialization?._tag === "Initialized"
          ? [
              {
                projectId: envelope.projectId,
                eventType: "WorkspaceSandboxAuthorizationChanged" as const,
                eventVersion: 1,
                occurredAt: envelope.issuedAt,
                aggregateRef: payload.workspaceId,
                actor: envelope.actor,
                causedByCommandId: envelope.commandId,
                payload: {
                  workspaceId: payload.workspaceId,
                  authorizationRevision:
                    initialization.authorization.authorizationRevision,
                  state: initialization.authorization.state,
                },
              },
            ]
          : []),
      ];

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
          ...(initialization?._tag === "Initialized"
            ? { workspaceAuthorization: initialization.authorization }
            : {}),
        },
        events,
      });
    }),
});

// --- RetireChildWorkspace (v2.0 domains/01 §3.3) ----------------------------

export interface RetireChildWorkspacePayload {
  readonly workspaceId: WorkspaceId;
  readonly expectedRevision: Revision;
}

export interface RetireChildWorkspaceResult {
  readonly workspaceId: WorkspaceId;
  readonly parentWorkspaceId: WorkspaceId;
  readonly lifecycle: "Retired";
  readonly revision: Revision;
  readonly isolationCleaned: boolean;
}

export interface RetireChildWorkspaceDependencies {
  readonly workspaces: Pick<
    WorkspaceRepositoryService,
    "findById" | "retireIfRevision" | "hasOpenWork" | "countActiveChildren"
  >;
  readonly executions?: Pick<
    ExecutionRepositoryService,
    "findActiveMainByWorkspace"
  >;
  readonly dataDir?: string;
  readonly isolationCleaner?: WorkspaceIsolationCleaner;
}

export const makeRetireChildWorkspaceHandler = (
  dependencies: RetireChildWorkspaceDependencies,
): CommandHandler<RetireChildWorkspacePayload, RetireChildWorkspaceResult> => ({
  commandType: "RetireChildWorkspace",
  schemaVersion: "1",
  authority: {
    tag: "RetireWorktreeAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "RetireWorktreeAuthority" &&
      authority.worktreeId === payload.workspaceId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const existing = yield* dependencies.workspaces.findById(
        payload.workspaceId,
      );
      if (Option.isNone(existing)) {
        return commandErr({
          _tag: "WorkspaceNotFound",
          workspaceId: payload.workspaceId,
        });
      }
      const workspace = existing.value;
      if (workspace.projectId !== envelope.projectId) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "workspace belongs to another project",
        });
      }
      const activeMain =
        dependencies.executions === undefined
          ? Option.none()
          : yield* dependencies.executions.findActiveMainByWorkspace(
              workspace.workspaceId,
            );
      const hasOpenWork = yield* dependencies.workspaces.hasOpenWork(
        workspace.workspaceId,
      );
      const activeChildren = yield* dependencies.workspaces.countActiveChildren(
        workspace.workspaceId,
      );
      const retired = retireWorkspace(workspace, {
        authorized: true,
        expectedRevision: payload.expectedRevision,
        isRoot: workspace.parentWorkspaceId === null,
        hasActiveMainExecution: Option.isSome(activeMain),
        hasOpenWork,
        hasActiveChildWorkspace: activeChildren > 0,
        hasActiveResourceOwnershipClaim: false,
        incomingDependencies: [],
      });
      if (!retired.ok) {
        return commandErr(retired.error);
      }
      const nextRevision = incrementOrdinal(Revision)(workspace.revision);
      yield* dependencies.workspaces.retireIfRevision(
        workspace.workspaceId,
        workspace.revision,
        nextRevision,
      );
      let isolationCleaned = false;
      if (
        dependencies.isolationCleaner !== undefined &&
        dependencies.dataDir !== undefined
      ) {
        yield* dependencies.isolationCleaner.cleanup({
          dataDir: dependencies.dataDir,
          workspaceId: workspace.workspaceId,
          ...(workspace.isolationRoot === undefined
            ? {}
            : { isolationRoot: workspace.isolationRoot }),
        });
        isolationCleaned = true;
      }
      const parentWorkspaceId = workspace.parentWorkspaceId;
      if (parentWorkspaceId === null) {
        return commandErr({
          _tag: "RetirePreconditionFailed",
          workspaceId: workspace.workspaceId,
          reason: "root workspace",
        });
      }
      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "WorkspaceRetired",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: workspace.workspaceId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            workspaceId: workspace.workspaceId,
            parentWorkspaceId,
            revision: nextRevision,
            isolationCleaned,
          },
        },
      ];
      return commandOk({
        result: {
          workspaceId: workspace.workspaceId,
          parentWorkspaceId,
          lifecycle: "Retired",
          revision: nextRevision,
          isolationCleaned,
        },
        events,
      });
    }),
});
