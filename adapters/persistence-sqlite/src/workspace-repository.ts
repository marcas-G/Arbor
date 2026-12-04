import type {
  ProjectId,
  ResourceBoundary,
  ResourceBoundaryRevision,
  ResponsibilityBoundAgentBinding,
  ResponsibilityDefinition,
  ResponsibilityRevision,
  Revision,
  SessionId,
  WorkId,
  Workspace,
  WorkspaceId,
  WorkspacePolicy,
} from "@arbor/domain";
import {
  Clock,
  TransactionScope,
  WorkspaceRepository,
  type WorkspaceRepositoryError,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { repositoryFailure } from "./repository-error.js";

const json = (value: unknown): string => JSON.stringify(value);

// --- Workspace --------------------------------------------------------------

interface WorkspaceRow {
  readonly workspace_id: string;
  readonly project_id: string;
  readonly parent_workspace_id: string | null;
  readonly name: string;
  readonly responsibility_definition: string;
  readonly responsibility_revision: number;
  readonly resource_boundary: string;
  readonly resource_boundary_revision: number;
  readonly agent_binding: string;
  readonly primary_session_id: string;
  readonly current_work_id: string | null;
  readonly workspace_policy: string;
  readonly workspace_policy_revision: number;
  readonly revision: number;
  readonly lifecycle: "Active" | "Retired";
}

interface PersistedResourceBoundaryEnvelope {
  readonly basisResponsibilityRevision: ResourceBoundary["basisResponsibilityRevision"];
  readonly addresses: ResourceBoundary["addresses"];
  readonly isolationRoot?: Workspace["isolationRoot"];
  readonly responsibilityScope?: Workspace["responsibilityScope"];
  readonly depth?: number | undefined;
}

const encodeResourceBoundary = (
  boundary: ResourceBoundary,
  metadata: {
    readonly isolationRoot?: Workspace["isolationRoot"];
    readonly responsibilityScope?: Workspace["responsibilityScope"];
    readonly depth?: number | undefined;
  },
): PersistedResourceBoundaryEnvelope => ({
  basisResponsibilityRevision: boundary.basisResponsibilityRevision,
  addresses: boundary.addresses,
  ...(metadata.isolationRoot === undefined
    ? {}
    : { isolationRoot: metadata.isolationRoot }),
  ...(metadata.responsibilityScope === undefined
    ? {}
    : { responsibilityScope: metadata.responsibilityScope }),
  ...(metadata.depth === undefined ? {} : { depth: metadata.depth }),
});

const decodeResourceBoundary = (
  rawJson: string,
): {
  readonly resourceBoundary: ResourceBoundary;
  readonly isolationRoot?: Workspace["isolationRoot"];
  readonly responsibilityScope?: Workspace["responsibilityScope"];
  readonly depth?: number | undefined;
} => {
  const parsed = JSON.parse(rawJson) as PersistedResourceBoundaryEnvelope;
  return {
    resourceBoundary: {
      basisResponsibilityRevision: parsed.basisResponsibilityRevision,
      addresses: parsed.addresses,
    },
    ...(parsed.isolationRoot === undefined
      ? {}
      : { isolationRoot: parsed.isolationRoot }),
    ...(parsed.responsibilityScope === undefined
      ? {}
      : { responsibilityScope: parsed.responsibilityScope }),
    ...(typeof parsed.depth === "number" ? { depth: parsed.depth } : {}),
  };
};

const toWorkspace = (row: WorkspaceRow): Workspace => {
  const decodedBoundary = decodeResourceBoundary(row.resource_boundary);
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    parentWorkspaceId:
      row.parent_workspace_id === null
        ? null
        : (row.parent_workspace_id as WorkspaceId),
    name: row.name,
    responsibilityDefinition: JSON.parse(
      row.responsibility_definition,
    ) as ResponsibilityDefinition,
    responsibilityRevision: Number(
      row.responsibility_revision,
    ) as ResponsibilityRevision,
    resourceBoundary: decodedBoundary.resourceBoundary,
    resourceBoundaryRevision: Number(
      row.resource_boundary_revision,
    ) as ResourceBoundaryRevision,
    agentBinding: JSON.parse(
      row.agent_binding,
    ) as ResponsibilityBoundAgentBinding,
    primarySessionId: row.primary_session_id as SessionId,
    currentWorkId:
      row.current_work_id === null ? null : (row.current_work_id as WorkId),
    workspacePolicy: JSON.parse(row.workspace_policy) as WorkspacePolicy,
    workspacePolicyRevision: Number(row.workspace_policy_revision) as Revision,
    revision: Number(row.revision) as Revision,
    lifecycle: row.lifecycle,
    ...(decodedBoundary.isolationRoot === undefined
      ? {}
      : { isolationRoot: decodedBoundary.isolationRoot }),
    ...(decodedBoundary.responsibilityScope === undefined
      ? {}
      : { responsibilityScope: decodedBoundary.responsibilityScope }),
    ...(decodedBoundary.depth === undefined
      ? {}
      : { depth: decodedBoundary.depth }),
  };
};

export const WorkspaceRepositoryLive: Layer.Layer<
  WorkspaceRepository,
  never,
  SqlClient | Clock
> = Layer.effect(
  WorkspaceRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const clock = yield* Clock;
    const failure = repositoryFailure("WorkspaceRepository", "sql");
    const run = <A>(effect: Effect.Effect<A, SqlError>) =>
      effect.pipe(Effect.mapError(failure));
    const conflict: WorkspaceRepositoryError = {
      _tag: "WorkspaceRepositoryRevisionConflict",
    };
    const cas = (
      statement: string,
      params: (now: string) => ReadonlyArray<unknown>,
    ): Effect.Effect<void, WorkspaceRepositoryError, TransactionScope> =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const now = yield* clock.now();
        const rows = yield* run(
          sql.unsafe<{ workspace_id: string }>(
            `${statement} RETURNING workspace_id`,
            params(now),
          ),
        );
        if (rows.length === 0) {
          return yield* Effect.fail(conflict);
        }
      });
    return WorkspaceRepository.of({
      findById: (workspaceId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<WorkspaceRow>(
              "SELECT * FROM workspaces WHERE workspace_id = ?",
              [workspaceId],
            ),
          );
          const row = rows[0];
          return row === undefined
            ? Option.none()
            : Option.some(toWorkspace(row));
        }),
      create: (workspace) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const now = yield* clock.now();
          yield* run(
            sql.unsafe(
              "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
              [
                workspace.workspaceId,
                workspace.projectId,
                workspace.parentWorkspaceId,
                workspace.name,
                json(workspace.responsibilityDefinition),
                workspace.responsibilityRevision,
                json(
                  encodeResourceBoundary(workspace.resourceBoundary, {
                    isolationRoot: workspace.isolationRoot,
                    responsibilityScope: workspace.responsibilityScope,
                    depth: workspace.depth,
                  }),
                ),
                workspace.resourceBoundaryRevision,
                json(workspace.agentBinding),
                workspace.primarySessionId,
                workspace.currentWorkId,
                json(workspace.workspacePolicy),
                workspace.workspacePolicyRevision,
                workspace.revision,
                workspace.lifecycle,
                now,
                now,
              ],
            ),
          );
        }),
      changeResponsibilityIfRevision: (
        workspaceId,
        expectedRevision,
        definition,
        newResponsibilityRevision,
        newRevision,
      ) =>
        cas(
          "UPDATE workspaces SET responsibility_definition = ?, responsibility_revision = ?, revision = ?, updated_at = ? WHERE workspace_id = ? AND revision = ?",
          (now) => [
            json(definition),
            newResponsibilityRevision,
            newRevision,
            now,
            workspaceId,
            expectedRevision,
          ],
        ),
      updateResourceBoundaryIfRevision: (
        workspaceId,
        expectedRevision,
        boundary,
        newBoundaryRevision,
        newRevision,
      ) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const existingRows = yield* run(
            sql.unsafe<{ resource_boundary: string }>(
              "SELECT resource_boundary FROM workspaces WHERE workspace_id = ?",
              [workspaceId],
            ),
          );
          const existingMeta: {
            readonly isolationRoot?: Workspace["isolationRoot"];
            readonly responsibilityScope?: Workspace["responsibilityScope"];
            readonly depth?: number | undefined;
          } =
            existingRows[0] === undefined
              ? {}
              : decodeResourceBoundary(existingRows[0].resource_boundary);
          yield* cas(
            "UPDATE workspaces SET resource_boundary = ?, resource_boundary_revision = ?, revision = ?, updated_at = ? WHERE workspace_id = ? AND revision = ?",
            (now) => [
              json(
                encodeResourceBoundary(boundary, {
                  isolationRoot: existingMeta.isolationRoot,
                  responsibilityScope: existingMeta.responsibilityScope,
                  depth: existingMeta.depth,
                }),
              ),
              newBoundaryRevision,
              newRevision,
              now,
              workspaceId,
              expectedRevision,
            ],
          );
        }),
      updatePolicyIfRevision: (
        workspaceId,
        expectedRevision,
        policy,
        newPolicyRevision,
        newRevision,
      ) =>
        cas(
          "UPDATE workspaces SET workspace_policy = ?, workspace_policy_revision = ?, revision = ?, updated_at = ? WHERE workspace_id = ? AND revision = ?",
          (now) => [
            json(policy),
            newPolicyRevision,
            newRevision,
            now,
            workspaceId,
            expectedRevision,
          ],
        ),
      selectCurrentWorkIfRevision: (
        workspaceId,
        expectedRevision,
        workId,
        newRevision,
      ) =>
        cas(
          "UPDATE workspaces SET current_work_id = ?, revision = ?, updated_at = ? WHERE workspace_id = ? AND revision = ?",
          (now) => [workId, newRevision, now, workspaceId, expectedRevision],
        ),
      clearCurrentWorkIfRevision: (
        workspaceId,
        expectedRevision,
        newRevision,
      ) =>
        cas(
          "UPDATE workspaces SET current_work_id = NULL, revision = ?, updated_at = ? WHERE workspace_id = ? AND revision = ?",
          (now) => [newRevision, now, workspaceId, expectedRevision],
        ),
      replacePrimarySessionIfRevision: (
        workspaceId,
        expectedRevision,
        sessionId,
        newRevision,
      ) =>
        cas(
          "UPDATE workspaces SET primary_session_id = ?, revision = ?, updated_at = ? WHERE workspace_id = ? AND revision = ?",
          (now) => [sessionId, newRevision, now, workspaceId, expectedRevision],
        ),
      retireIfRevision: (workspaceId, expectedRevision, newRevision) =>
        cas(
          "UPDATE workspaces SET lifecycle = 'Retired', revision = ?, updated_at = ? WHERE workspace_id = ? AND revision = ?",
          (now) => [newRevision, now, workspaceId, expectedRevision],
        ),
      bumpRevisionIfRevision: (workspaceId, expectedRevision, newRevision) =>
        cas(
          "UPDATE workspaces SET revision = ?, updated_at = ? WHERE workspace_id = ? AND revision = ?",
          (now) => [newRevision, now, workspaceId, expectedRevision],
        ),
      countActiveChildren: (workspaceId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<{ count: number }>(
              "SELECT COUNT(*) AS count FROM workspaces WHERE parent_workspace_id = ? AND lifecycle = 'Active'",
              [workspaceId],
            ),
          );
          return Number(rows[0]?.count ?? 0);
        }),
      listActiveChildren: (workspaceId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<WorkspaceRow>(
              "SELECT * FROM workspaces WHERE parent_workspace_id = ? AND lifecycle = 'Active' ORDER BY workspace_id",
              [workspaceId],
            ),
          );
          return rows.map(toWorkspace);
        }),
      hasOpenWork: (workspaceId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<{ count: number }>(
              "SELECT COUNT(*) AS count FROM works WHERE workspace_id = ? AND lifecycle = 'Open'",
              [workspaceId],
            ),
          );
          return Number(rows[0]?.count ?? 0) > 0;
        }),
      listWorkspaceIdsByProject: (projectId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<{ workspace_id: string }>(
              "SELECT workspace_id FROM workspaces WHERE project_id = ? ORDER BY workspace_id",
              [projectId],
            ),
          );
          return rows.map((row) => row.workspace_id as WorkspaceId);
        }),
    });
  }),
);
