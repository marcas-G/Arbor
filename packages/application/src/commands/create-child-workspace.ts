import {
  type ContextEpochNumber,
  createSession,
  createWorkspace,
  DEFAULT_RESPONSIBILITY_SCOPE,
  type GrantedWorkspaceSandboxAuthorization,
  type IncomingDependencyFact,
  incrementOrdinal,
  isWithinResponsibilityScope,
  MAX_WORKSPACE_DEPTH,
  matchesResponsibilityGlob,
  normalizeWorkspaceRelativePath,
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
  DependencyRepositoryService,
  ExecutionRepositoryService,
  PendingDomainEvent,
  ResourceOwnershipRepositoryService,
  SessionRepositoryService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
  WorkspaceResourceActivationStoreService,
  WorkspaceSandboxAuthorizationInitializationPortService,
  WorkspaceSandboxAuthorizationStoreService,
} from "@arbor/ports";
import { TransactionPort } from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { FormationDelegationApproval } from "../formation-plan.js";
import {
  type CommandHandler,
  withPostCommitEffect,
  withPreparedCompensation,
} from "../gateway.js";
import type { CommandRejection } from "../rejection.js";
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
  readonly isolationCleaner?: WorkspaceIsolationCleaner;
}

const normalizeScopeGlob = (raw: string): string | null => {
  const normalized = raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/|\/)+/u, "")
    .replace(/\/+$/u, "");
  if (normalized.length === 0) return null;
  const segments = normalized.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    return null;
  }
  return segments.join("/");
};

const generateGlobWitnesses = (
  normalizedGlob: string,
): ReadonlyArray<string> => {
  const candidates = [
    normalizedGlob
      .replaceAll("**/", "__w1__/")
      .replaceAll("**", "__w1__/__w2__")
      .replaceAll("*", "__w__")
      .replaceAll("?", "x"),
    normalizedGlob
      .replaceAll("**/", "")
      .replaceAll("**", "__w1__")
      .replaceAll("*", "__w__")
      .replaceAll("?", "x"),
    normalizedGlob
      .replaceAll("**/", "x/")
      .replaceAll("**", "x")
      .replaceAll("*", "x")
      .replaceAll("?", "x"),
    normalizedGlob
      .replaceAll("**/", "")
      .replaceAll("**", "__w1__")
      .replaceAll("*", "")
      .replaceAll("?", "x"),
    normalizedGlob
      .replaceAll("**/", "__w1__/__w2__/__w3__/")
      .replaceAll("**", "__w1__/__w2__/__w3__")
      .replaceAll("*", "__w__.ext")
      .replaceAll("?", "_"),
  ];
  const valid: string[] = [];
  for (const candidate of candidates) {
    const normalized = normalizeWorkspaceRelativePath(candidate);
    if (
      normalized !== null &&
      matchesResponsibilityGlob(normalized, normalizedGlob)
    ) {
      valid.push(normalized);
    }
  }
  return [...new Set(valid)];
};

const isResponsibilityScopeWithinCeiling = (
  childScope: ResponsibilityScope,
  parentScope: ResponsibilityScope,
): boolean => {
  const normalizedParentGlobs = parentScope.allowedWriteGlobs
    .map(normalizeScopeGlob)
    .filter((g): g is string => g !== null);
  const parentAllowsAll = normalizedParentGlobs.includes("**");
  for (const rawChildGlob of childScope.allowedWriteGlobs) {
    const normalizedChild = normalizeScopeGlob(rawChildGlob);
    if (normalizedChild === null) {
      return false;
    }
    if (parentAllowsAll || normalizedParentGlobs.includes(normalizedChild)) {
      continue;
    }
    const witnesses = generateGlobWitnesses(normalizedChild);
    if (
      witnesses.length === 0 ||
      !isWithinResponsibilityScope(witnesses, parentScope)
    ) {
      return false;
    }
  }
  return true;
};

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
    if (trimmed.length === 0 || trimmed === "." || trimmed.includes("..")) {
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

const isValidDelegationApproval = (
  payload: CreateChildWorkspacePayload,
  parentWorkspace: {
    readonly revision: Revision;
    readonly resourceBoundaryRevision: ResourceBoundaryRevision;
  },
  activations: CreateChildWorkspaceDependencies["activations"],
): boolean => {
  const delegation = payload.ownershipDelegationApproval;
  if (delegation === undefined) return true;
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
        return typeof value.path === "string" ? `FileTree:${value.path}` : null;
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
  return !(
    activations === undefined ||
    delegation.delegationSourceId !==
      `formation:${delegation.formationProposalId}:${delegation.formationProposalRevision}` ||
    delegation.parentWorkspaceId !== payload.parentWorkspaceId ||
    delegation.expectedParentWorkspaceRevision !== parentWorkspace.revision ||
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
  );
};

type PreparedChildIsolation =
  | {
      readonly _tag: "Materialized";
      readonly isolationRoot: WorkspaceIsolationRoot;
    }
  | {
      readonly _tag: "Invalid";
      readonly error: CommandRejection;
    };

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
          const resolvedScope =
            payload.responsibilityScope ??
            deriveScopeFromIncludes(
              payload.responsibilityDefinition.includes,
            ) ??
            parentWorkspace.responsibilityScope ??
            DEFAULT_RESPONSIBILITY_SCOPE;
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
          return {
            parentRootPath,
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
      const materialized =
        yield* dependencies.isolationMaterializer.materialize({
          dataDir,
          workspaceId: payload.workspaceId,
          parentRootPath: prepInputs.parentRootPath,
          expectedTreePath: prepInputs.expectedTreePath,
        });
      const cleanupEffect =
        dependencies.isolationCleaner === undefined
          ? Effect.void
          : dependencies.isolationCleaner.cleanup({
              dataDir,
              workspaceId: payload.workspaceId,
              isolationRoot: materialized,
            });
      const validated = validateWorkspaceIsolationRoot(false, materialized);
      if (!validated.ok) {
        yield* cleanupEffect;
        return {
          _tag: "Invalid",
          error: validated.error,
        } satisfies PreparedChildIsolation;
      }
      const actualTreePath =
        materialized._tag === "IsolatedGitWorktree"
          ? materialized.worktreePath
          : materialized._tag === "IsolatedSnapshotCopy"
            ? materialized.copyPath
            : "";
      if (actualTreePath !== prepInputs.expectedTreePath) {
        yield* cleanupEffect;
        return {
          _tag: "Invalid",
          error: {
            _tag: "AuthorityDenied",
            reason: `child workspace isolation tree must be materialized at ${prepInputs.expectedTreePath}`,
          },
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

      const resolvedScope =
        payload.responsibilityScope ??
        deriveScopeFromIncludes(payload.responsibilityDefinition.includes) ??
        parentWorkspace.responsibilityScope ??
        DEFAULT_RESPONSIBILITY_SCOPE;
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
        const validated = validateWorkspaceIsolationRoot(
          false,
          resolvedIsolationRoot,
        );
        if (!validated.ok) {
          yield* cleanupDirectMaterialized;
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
            yield* cleanupDirectMaterialized;
            return commandErr({
              _tag: "AuthorityDenied",
              reason: `child workspace isolation tree must be materialized at ${expectedTreePath}`,
            });
          }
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
        delegation === undefined &&
        payload.isolationRoot === undefined &&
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
      }).pipe(Effect.onError(() => cleanupDirectMaterialized));
      const initialization =
        dependencies.workspaceAuthorizationInitialization === undefined ||
        !canInitializeAuthorization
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
                  mode: "Enabled",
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
            delegation: {
              ...delegation,
            },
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
  readonly dependencies?: Pick<
    DependencyRepositoryService,
    "listUnsatisfiedByProject"
  >;
  readonly works?: Pick<WorkRepositoryService, "findById">;
  readonly resourceOwnership?: Pick<
    ResourceOwnershipRepositoryService,
    "listActiveByWorkspace"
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
      const activeClaims =
        dependencies.resourceOwnership === undefined
          ? []
          : yield* dependencies.resourceOwnership.listActiveByWorkspace(
              workspace.workspaceId,
            );
      const incomingDependencies: IncomingDependencyFact[] = [];
      if (dependencies.dependencies !== undefined) {
        const unsatisfied =
          yield* dependencies.dependencies.listUnsatisfiedByProject(
            envelope.projectId,
          );
        for (const dep of unsatisfied) {
          let producerWorkWorkspaceId: WorkspaceId | null = null;
          if (
            dep.producerBinding._tag === "WorkBound" &&
            dependencies.works !== undefined
          ) {
            const producerWork = yield* dependencies.works.findById(
              dep.producerBinding.workId,
            );
            if (Option.isSome(producerWork)) {
              producerWorkWorkspaceId = producerWork.value.workspaceId;
            }
          }
          incomingDependencies.push({
            producerBinding: dep.producerBinding,
            producerWorkWorkspaceId,
            unresolved: true,
            resolvedOrReplacedInSameGovernanceChange: false,
          });
        }
      }
      const retired = retireWorkspace(workspace, {
        authorized: true,
        expectedRevision: payload.expectedRevision,
        isRoot: workspace.parentWorkspaceId === null,
        hasActiveMainExecution: Option.isSome(activeMain),
        hasOpenWork,
        hasActiveChildWorkspace: activeChildren > 0,
        hasActiveResourceOwnershipClaim: activeClaims.length > 0,
        incomingDependencies,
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
      const shouldCleanIsolation =
        dependencies.isolationCleaner !== undefined &&
        dependencies.dataDir !== undefined;
      const isolationCleaned = shouldCleanIsolation;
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
      const outcome = {
        result: {
          workspaceId: workspace.workspaceId,
          parentWorkspaceId,
          lifecycle: "Retired" as const,
          revision: nextRevision,
          isolationCleaned,
        },
        events,
      };
      if (
        shouldCleanIsolation &&
        dependencies.isolationCleaner !== undefined &&
        dependencies.dataDir !== undefined
      ) {
        const cleaner = dependencies.isolationCleaner;
        const dataDir = dependencies.dataDir;
        withPostCommitEffect(
          outcome,
          cleaner.cleanup({
            dataDir,
            workspaceId: workspace.workspaceId,
            ...(workspace.isolationRoot === undefined
              ? {}
              : { isolationRoot: workspace.isolationRoot }),
          }),
        );
      }
      return commandOk(outcome);
    }),
});
