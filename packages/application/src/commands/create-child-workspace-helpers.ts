import {
  type CommandId,
  DEFAULT_RESPONSIBILITY_SCOPE,
  type GrantedWorkspaceSandboxAuthorization,
  isWithinResponsibilityScope,
  matchesResponsibilityGlob,
  normalizeWorkspaceRelativePath,
  type ProjectId,
  type ResourceBoundary,
  type ResourceBoundaryRevision,
  type ResponsibilityDefinition,
  type ResponsibilityScope,
  type Revision,
  validateWorkspaceIsolationRoot,
  type WorkspaceId,
  type WorkspaceIsolationRoot,
  type WorkspaceSandboxAuthorization,
} from "@arbor/domain";
import type {
  PendingDomainEvent,
  WorkspaceResourceActivationStoreService,
} from "@arbor/ports";
import type { Effect } from "effect";
import type { FormationDelegationApproval } from "../formation-plan.js";
import type { CommandRejection } from "../rejection.js";

export interface WorkspaceIsolationMaterializationError {
  readonly _tag: "WorkspaceIsolationMaterializationFailed";
  readonly reason: string;
}

export interface WorkspaceIsolationMaterializer {
  readonly materialize: (input: {
    readonly dataDir: string;
    readonly workspaceId: WorkspaceId;
    readonly parentRootPath: string;
    readonly expectedTreePath: string;
  }) => Effect.Effect<
    WorkspaceIsolationRoot,
    WorkspaceIsolationMaterializationError
  >;
}

export interface WorkspaceIsolationCleaner {
  readonly cleanup: (input: {
    readonly dataDir: string;
    readonly workspaceId: WorkspaceId;
    readonly isolationRoot?: WorkspaceIsolationRoot;
  }) => Effect.Effect<void, never>;
}

export type PreparedChildIsolation =
  | {
      readonly _tag: "Materialized";
      readonly isolationRoot: WorkspaceIsolationRoot;
    }
  | {
      readonly _tag: "Invalid";
      readonly error: CommandRejection;
    };

export const normalizeScopeGlob = (raw: string): string | null => {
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

export const generateGlobWitnesses = (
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

export const isResponsibilityScopeWithinCeiling = (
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

export const findOutOfScopeChildGlobs = (
  childScope: ResponsibilityScope,
  parentScope: ResponsibilityScope,
): ReadonlyArray<string> =>
  childScope.allowedWriteGlobs.filter(
    (glob) =>
      !isResponsibilityScopeWithinCeiling(
        { allowedWriteGlobs: [glob] },
        parentScope,
      ),
  );

const SAFE_SCOPE_GLOB_CHAR = /^[A-Za-z0-9._*?/@+-]+$/u;

const unwrapQuotes = (raw: string): string => {
  let value = raw.trim();
  while (
    value.length >= 2 &&
    ((value.startsWith("`") && value.endsWith("`")) ||
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value;
};

const stripScopeCommentary = (raw: string): string => {
  const value = unwrapQuotes(raw);
  let cutIndex = value.length;
  for (const marker of ["(", "（", " — ", " – ", " -- ", " - ", ": "]) {
    const idx = value.indexOf(marker);
    if (idx >= 0 && idx < cutIndex) {
      cutIndex = idx;
    }
  }
  return unwrapQuotes(value.slice(0, cutIndex));
};

const extractCleanScopePath = (rawPiece: string): string | null => {
  let value = unwrapQuotes(rawPiece);
  if (value.length === 0) return null;
  if (/\s/u.test(value)) {
    const firstToken = value.split(/\s+/u)[0] ?? "";
    if (!firstToken.includes("/") && !firstToken.includes("*")) {
      return null;
    }
    value = firstToken;
  }
  const normalized = normalizeScopeGlob(value);
  if (normalized === null || !SAFE_SCOPE_GLOB_CHAR.test(normalized)) {
    return null;
  }
  return normalized;
};

export const deriveScopeFromIncludes = (
  includes: ReadonlyArray<string>,
): ResponsibilityScope | undefined => {
  const globs: string[] = [];
  for (const raw of includes) {
    const stripped = stripScopeCommentary(raw);
    if (stripped.length === 0) continue;
    const pieces = stripped.split(",");
    let lastDir = "";
    for (const piece of pieces) {
      let cleaned = extractCleanScopePath(piece);
      if (cleaned === null) continue;
      if (
        !cleaned.includes("/") &&
        lastDir.length > 0 &&
        (cleaned.includes(".") || cleaned.includes("*"))
      ) {
        cleaned = `${lastDir}/${cleaned}`;
      } else if (cleaned.includes("/")) {
        const dirCandidate = cleaned.slice(0, cleaned.lastIndexOf("/"));
        if (!dirCandidate.includes("*")) {
          lastDir = dirCandidate;
        }
      }
      if (cleaned.includes("*")) {
        globs.push(cleaned);
      } else {
        globs.push(cleaned);
        const lastSegment = cleaned.split("/").at(-1) ?? "";
        if (!lastSegment.includes(".")) {
          globs.push(`${cleaned}/**`);
        }
      }
    }
  }
  return globs.length > 0
    ? { allowedWriteGlobs: [...new Set(globs)] }
    : undefined;
};

export const resolveChildResponsibilityScope = (input: {
  readonly payloadScope?: ResponsibilityScope | undefined;
  readonly responsibilityDefinition: ResponsibilityDefinition;
  readonly parentScope?: ResponsibilityScope | undefined;
}): ResponsibilityScope =>
  input.payloadScope ??
  deriveScopeFromIncludes(input.responsibilityDefinition.includes) ??
  input.parentScope ??
  DEFAULT_RESPONSIBILITY_SCOPE;

const delegationAddressIdentity = (address: unknown): string | null => {
  if (typeof address !== "object" || address === null || Array.isArray(address))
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

export const isValidDelegationApproval = (
  payload: {
    readonly parentWorkspaceId: WorkspaceId;
    readonly revision: Revision;
    readonly ownershipDelegationApproval?: FormationDelegationApproval;
  },
  parentWorkspace: {
    readonly revision: Revision;
    readonly resourceBoundaryRevision: ResourceBoundaryRevision;
  },
  activations:
    | Pick<WorkspaceResourceActivationStoreService, "insertPending">
    | undefined,
): boolean => {
  const delegation = payload.ownershipDelegationApproval;
  if (delegation === undefined) return true;
  const delegatedIdentities = delegation.addresses.map(
    delegationAddressIdentity,
  );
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

export const resolveParentRootPath = (parentWorkspace: {
  readonly isolationRoot?: WorkspaceIsolationRoot | undefined;
  readonly resourceBoundary: ResourceBoundary;
}): string => {
  if (parentWorkspace.isolationRoot?._tag === "ProjectRootDirect") {
    return parentWorkspace.isolationRoot.hostRealPath;
  }
  if (parentWorkspace.isolationRoot?._tag === "IsolatedGitWorktree") {
    return parentWorkspace.isolationRoot.worktreePath;
  }
  if (parentWorkspace.isolationRoot?._tag === "IsolatedSnapshotCopy") {
    return parentWorkspace.isolationRoot.copyPath;
  }
  const parentFileAddress = parentWorkspace.resourceBoundary.addresses.find(
    (addr) => addr._tag === "FileTree" || addr._tag === "GitWorktree",
  );
  return parentFileAddress?.path ?? "";
};

export const extractIsolationTreePath = (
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

export const validateChildIsolationPath = (
  isolationRoot: WorkspaceIsolationRoot,
  expectedTreePath: string | undefined,
): CommandRejection | undefined => {
  const validated = validateWorkspaceIsolationRoot(false, isolationRoot);
  if (!validated.ok) {
    return validated.error;
  }
  if (expectedTreePath !== undefined) {
    const actualTreePath = extractIsolationTreePath(isolationRoot) ?? "";
    if (actualTreePath !== expectedTreePath) {
      return {
        _tag: "AuthorityDenied",
        reason: `child workspace isolation tree must be materialized at ${expectedTreePath}`,
      };
    }
  }
  return undefined;
};

export const resolveEffectiveResourceBoundary = (input: {
  readonly resourceBoundary: ResourceBoundary;
  readonly hasDelegation: boolean;
  readonly hasPayloadIsolationRoot: boolean;
  readonly isolationTreePath: string | undefined;
}): ResourceBoundary => {
  if (
    input.isolationTreePath === undefined ||
    input.isolationTreePath.length === 0
  ) {
    return input.resourceBoundary;
  }
  const nonFsAddresses = input.resourceBoundary.addresses.filter(
    (addr) => addr._tag !== "FileTree" && addr._tag !== "GitWorktree",
  );
  return {
    basisResponsibilityRevision:
      input.resourceBoundary.basisResponsibilityRevision,
    addresses: [
      { _tag: "FileTree", path: input.isolationTreePath },
      ...nonFsAddresses,
    ],
  };
};

export const buildWorkspaceCreatedEvents = (input: {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly parentWorkspaceId: WorkspaceId;
  readonly name: string;
  readonly responsibilityScope: ResponsibilityScope;
  readonly isolationRoot?: WorkspaceIsolationRoot | undefined;
  readonly actor: PendingDomainEvent["actor"];
  readonly commandId: CommandId;
  readonly occurredAt: string;
  readonly initializedAuthorization?: WorkspaceSandboxAuthorization | undefined;
}): PendingDomainEvent[] => [
  {
    projectId: input.projectId,
    eventType: "WorkspaceCreated",
    eventVersion: 1,
    occurredAt: input.occurredAt,
    aggregateRef: input.workspaceId,
    actor: input.actor,
    causedByCommandId: input.commandId,
    payload: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      parentWorkspaceId: input.parentWorkspaceId,
      name: input.name,
      responsibilityScope: input.responsibilityScope,
      ...(input.isolationRoot === undefined
        ? {}
        : { isolationRoot: input.isolationRoot }),
    },
  },
  ...(input.initializedAuthorization === undefined
    ? []
    : [
        {
          projectId: input.projectId,
          eventType: "WorkspaceSandboxAuthorizationChanged" as const,
          eventVersion: 1,
          occurredAt: input.occurredAt,
          aggregateRef: input.workspaceId,
          actor: input.actor,
          causedByCommandId: input.commandId,
          payload: {
            workspaceId: input.workspaceId,
            authorizationRevision:
              input.initializedAuthorization.authorizationRevision,
            state: input.initializedAuthorization.state,
          },
        },
      ]),
];

export type { GrantedWorkspaceSandboxAuthorization };
