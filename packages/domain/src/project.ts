import type { DomainError } from "./errors.js";
import type { ProjectId, WorkspaceId } from "./ids.js";
import { incrementOrdinal, Revision } from "./ordinals.js";
import type { DomainResult } from "./result.js";
import { err, ok } from "./result.js";

declare const ProjectPolicyBrand: unique symbol;

export type ProjectPolicy = Readonly<Record<string, unknown>> & {
  readonly [ProjectPolicyBrand]: "ProjectPolicy";
};

export const makeProjectPolicy = (
  values: Readonly<Record<string, unknown>> = {},
): ProjectPolicy => values as ProjectPolicy;

export type ProjectLifecycle = "Open" | "Closed";

/** Historical source selected for a Project's initial root resource boundary.
 * This records provenance only; Workspace.resourceBoundary remains the
 * authority for the resource currently in use. */
export type ProjectResourceSource =
  | {
      readonly _tag: "Profile";
      readonly resourceProfileRef: string;
      readonly version: string;
    }
  | { readonly _tag: "ConversationOnly" }
  | { readonly _tag: "LegacyUnknown" };

export type NewProjectResourceSource = Exclude<
  ProjectResourceSource,
  { readonly _tag: "LegacyUnknown" } | { readonly _tag: "ConversationOnly" }
>;

const hasExactKeys = (
  value: Readonly<Record<string, unknown>>,
  keys: ReadonlyArray<string>,
): boolean => {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
};

/** Strict decoder for the persisted ProjectResourceSource ADT. */
export const isProjectResourceSource = (
  value: unknown,
): value is ProjectResourceSource => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Readonly<Record<string, unknown>>;
  switch (record._tag) {
    case "Profile":
      return (
        hasExactKeys(record, ["_tag", "resourceProfileRef", "version"]) &&
        typeof record.resourceProfileRef === "string" &&
        record.resourceProfileRef.length > 0 &&
        typeof record.version === "string" &&
        record.version.length > 0
      );
    case "ConversationOnly":
    case "LegacyUnknown":
      return hasExactKeys(record, ["_tag"]);
    default:
      return false;
  }
};

const PROJECT_NAME_MAX_SCALARS = 120;
const UNSAFE_PROJECT_NAME = /[\p{Cc}\p{Cf}\p{Cs}]/u;

/** Local-product ProjectName v1: deterministic, useful and intentionally
 * smaller than the previously proposed UTS#39 directory policy. */
export const normalizeProjectName = (input: string): DomainResult<string> => {
  const normalized = input
    .normalize("NFC")
    .replace(/\p{White_Space}+/gu, " ")
    .trim();
  const length = [...normalized].length;
  if (length === 0 || length > PROJECT_NAME_MAX_SCALARS) {
    return err({
      _tag: "InvalidProjectName",
      reason: `name must contain 1..${PROJECT_NAME_MAX_SCALARS} Unicode scalars`,
    });
  }
  if (UNSAFE_PROJECT_NAME.test(normalized)) {
    return err({
      _tag: "InvalidProjectName",
      reason: "name contains control, format, or surrogate characters",
    });
  }
  return ok(normalized);
};

export interface ProjectDirectoryRebindMetadata {
  readonly directoryPath: string;
  readonly previousResourceSource: ProjectResourceSource;
  readonly reboundAt: string;
  readonly reboundRevision: Revision;
  readonly auditSummary: string;
}

export interface Project {
  readonly projectId: ProjectId;
  readonly name: string;
  readonly rootWorkspaceId: WorkspaceId;
  readonly projectPolicy: ProjectPolicy;
  readonly projectPolicyRevision: Revision;
  readonly defaultConfiguration: Readonly<Record<string, unknown>>;
  readonly environmentRef: string;
  readonly resourceSource: ProjectResourceSource;
  readonly lifecycle: ProjectLifecycle;
  readonly revision: Revision;
  readonly directoryRebind?: ProjectDirectoryRebindMetadata;
}

export interface CreateProjectInput {
  readonly projectId: ProjectId;
  readonly name: string;
  readonly rootWorkspaceId: WorkspaceId;
  readonly projectPolicy: ProjectPolicy;
  readonly projectPolicyRevision: Revision;
  readonly revision: Revision;
  readonly defaultConfiguration?: Readonly<Record<string, unknown>>;
  readonly environmentRef?: string;
  readonly resourceSource: NewProjectResourceSource;
}

export const createProject = (input: CreateProjectInput): Project => ({
  projectId: input.projectId,
  name: input.name,
  rootWorkspaceId: input.rootWorkspaceId,
  projectPolicy: input.projectPolicy,
  projectPolicyRevision: input.projectPolicyRevision,
  defaultConfiguration: input.defaultConfiguration ?? {},
  environmentRef: input.environmentRef ?? "",
  resourceSource: input.resourceSource,
  lifecycle: "Open",
  revision: input.revision,
});

export interface UpdateProjectPolicyInput {
  readonly authorized: boolean;
  readonly expectedRevision: Revision;
  readonly policy: ProjectPolicy;
}

const closedProjectError = (project: Project): DomainError => ({
  _tag: "TerminalLifecycleMutation",
  entity: "Project",
  lifecycle: project.lifecycle,
});

export const updateProjectPolicy = (
  project: Project,
  input: UpdateProjectPolicyInput,
): DomainResult<Project> => {
  if (project.lifecycle !== "Open") {
    return err(closedProjectError(project));
  }
  if (!input.authorized) {
    return err({
      _tag: "AuthorityDenied",
      reason: "UpdateProjectPolicy requires authority",
    });
  }
  if (project.revision !== input.expectedRevision) {
    return err({
      _tag: "RevisionConflict",
      expected: input.expectedRevision,
      actual: project.revision,
    });
  }
  return ok({
    ...project,
    projectPolicy: input.policy,
    revision: incrementOrdinal(Revision)(project.revision),
    projectPolicyRevision: incrementOrdinal(Revision)(
      project.projectPolicyRevision,
    ),
  });
};

export interface RenameProjectInput {
  readonly authorized: boolean;
  readonly expectedRevision: Revision;
  readonly name: string;
}

/** P15 `01`: name is a canonical Project field. The application boundary owns
 * the versioned Unicode policy; this pure aggregate preserves the authority,
 * lifecycle and optimistic-concurrency invariants. */
export const renameProject = (
  project: Project,
  input: RenameProjectInput,
): DomainResult<Project> => {
  if (project.lifecycle !== "Open") {
    return err(closedProjectError(project));
  }
  if (!input.authorized) {
    return err({
      _tag: "AuthorityDenied",
      reason: "RenameProject requires authority",
    });
  }
  if (project.revision !== input.expectedRevision) {
    return err({
      _tag: "RevisionConflict",
      expected: input.expectedRevision,
      actual: project.revision,
    });
  }
  const name = normalizeProjectName(input.name);
  if (!name.ok) {
    return name;
  }
  return ok({
    ...project,
    name: name.value,
    revision: incrementOrdinal(Revision)(project.revision),
  });
};

export interface CloseProjectInput {
  readonly authorized: boolean;
}

export const closeProject = (
  project: Project,
  input: CloseProjectInput,
): DomainResult<Project> => {
  if (project.lifecycle !== "Open") {
    return err(closedProjectError(project));
  }
  if (!input.authorized) {
    return err({
      _tag: "AuthorityDenied",
      reason: "CloseProject requires authority",
    });
  }
  return ok({
    ...project,
    lifecycle: "Closed",
    revision: incrementOrdinal(Revision)(project.revision),
  });
};

export const isProjectOpen = (project: Project): boolean =>
  project.lifecycle === "Open";

export const isProjectClosed = (project: Project): boolean =>
  project.lifecycle === "Closed";

export const isProjectLegacyUnknown = (project: Project): boolean =>
  project.resourceSource._tag === "LegacyUnknown";

export const isProjectReadOnlyLegacy = (project: Project): boolean =>
  isProjectLegacyUnknown(project) && project.directoryRebind === undefined;

export const canProjectMutateFiles = (project: Project): boolean =>
  project.lifecycle === "Open" && !isProjectReadOnlyLegacy(project);

export const allowsNewAutonomousExecution = (project: Project): boolean =>
  project.lifecycle === "Open" && !isProjectReadOnlyLegacy(project);

export interface RebindProjectDirectoryInput {
  readonly authorized: boolean;
  readonly confirmRebind: boolean;
  readonly expectedRevision: Revision;
  readonly resourceSource: NewProjectResourceSource;
  readonly directoryPath: string;
  readonly reboundAt: string;
  readonly auditSummary?: string;
}

export const rebindProjectDirectory = (
  project: Project,
  input: RebindProjectDirectoryInput,
): DomainResult<Project> => {
  if (project.lifecycle !== "Open") {
    return err(closedProjectError(project));
  }
  if (!input.authorized || !input.confirmRebind) {
    return err({
      _tag: "AuthorityDenied",
      reason:
        "RebindProjectDirectory requires authorization and explicit confirmation",
    });
  }
  if (project.revision !== input.expectedRevision) {
    return err({
      _tag: "RevisionConflict",
      expected: input.expectedRevision,
      actual: project.revision,
    });
  }
  if (input.directoryPath.trim().length === 0) {
    return err({
      _tag: "AuthorityDenied",
      reason: "RebindProjectDirectory requires a non-empty directoryPath",
    });
  }
  const nextRevision = incrementOrdinal(Revision)(project.revision);
  return ok({
    ...project,
    resourceSource: input.resourceSource,
    revision: nextRevision,
    directoryRebind: {
      directoryPath: input.directoryPath,
      previousResourceSource: project.resourceSource,
      reboundAt: input.reboundAt,
      reboundRevision: nextRevision,
      auditSummary:
        input.auditSummary ??
        `rebound project directory to ${input.directoryPath}`,
    },
  });
};
