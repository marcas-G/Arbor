import { randomUUID } from "node:crypto";
import {
  isProjectResourceSource,
  type Project,
  type ProjectDirectoryRebindMetadata,
  type ProjectId,
  type ProjectPolicy,
  type ProjectResourceSource,
  type Revision,
  type WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  ProjectRepository,
  type ProjectRepositoryError,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import {
  persistenceCorruption,
  repositoryFailure,
} from "./repository-error.js";

const json = (value: unknown): string => JSON.stringify(value);

// --- Project ----------------------------------------------------------------

interface ProjectRow {
  readonly project_id: string;
  readonly name: string;
  readonly root_workspace_id: string;
  readonly project_policy: string;
  readonly project_policy_revision: number;
  readonly default_configuration: string;
  readonly environment_ref: string;
  readonly resource_source_json: string;
  readonly lifecycle: "Open" | "Closed";
  readonly revision: number;
}

interface ProjectRebindAuditRow {
  readonly audit_id: string;
  readonly project_id: string;
  readonly previous_resource_source_json: string;
  readonly new_resource_source_json: string;
  readonly new_directory_path: string;
  readonly rebound_revision: number;
  readonly rebound_at: string;
  readonly audit_summary: string;
}

const toProject = (
  row: ProjectRow,
  rebindRow?: ProjectRebindAuditRow,
): Project | undefined => {
  let resourceSource: unknown;
  try {
    resourceSource = JSON.parse(row.resource_source_json);
  } catch {
    return undefined;
  }
  if (!isProjectResourceSource(resourceSource)) return undefined;
  let directoryRebind: ProjectDirectoryRebindMetadata | undefined;
  if (rebindRow !== undefined) {
    let previousSource: unknown;
    try {
      previousSource = JSON.parse(rebindRow.previous_resource_source_json);
    } catch {
      return undefined;
    }
    if (!isProjectResourceSource(previousSource)) return undefined;
    directoryRebind = {
      directoryPath: rebindRow.new_directory_path,
      previousResourceSource: previousSource as ProjectResourceSource,
      reboundAt: rebindRow.rebound_at,
      reboundRevision: Number(rebindRow.rebound_revision) as Revision,
      auditSummary: rebindRow.audit_summary,
    };
  }
  return {
    projectId: row.project_id as ProjectId,
    name: row.name,
    rootWorkspaceId: row.root_workspace_id as WorkspaceId,
    projectPolicy: JSON.parse(row.project_policy) as ProjectPolicy,
    projectPolicyRevision: Number(row.project_policy_revision) as Revision,
    defaultConfiguration: JSON.parse(row.default_configuration) as Record<
      string,
      unknown
    >,
    environmentRef: row.environment_ref,
    resourceSource,
    lifecycle: row.lifecycle,
    revision: Number(row.revision) as Revision,
    ...(directoryRebind !== undefined ? { directoryRebind } : {}),
  };
};

export const ProjectRepositoryLive: Layer.Layer<
  ProjectRepository,
  never,
  SqlClient | Clock
> = Layer.effect(
  ProjectRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const clock = yield* Clock;
    const failure = repositoryFailure("ProjectRepository", "sql");
    const run = <A>(effect: Effect.Effect<A, SqlError>) =>
      effect.pipe(Effect.mapError(failure));
    const conflict: ProjectRepositoryError = {
      _tag: "ProjectRepositoryRevisionConflict",
    };
    const hasRebindAuditTable = (): Effect.Effect<
      boolean,
      ProjectRepositoryError,
      TransactionScope
    > =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const rows = yield* run(
          sql.unsafe<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_directory_rebind_audit' LIMIT 1",
          ),
        );
        return rows.length > 0;
      });
    return ProjectRepository.of({
      isDirectoryLinked: (path) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<{ project_id: string }>(
              `SELECT p.project_id FROM projects p
                 JOIN workspaces w ON w.workspace_id = p.root_workspace_id
                WHERE EXISTS (SELECT 1 FROM json_each(w.resource_boundary, '$.addresses') a
                  WHERE json_extract(a.value, '$._tag') = 'FileTree'
                    AND json_extract(a.value, '$.path') = ?) LIMIT 1`,
              [path],
            ),
          );
          return rows.length > 0;
        }),
      findById: (projectId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<ProjectRow>(
              "SELECT * FROM projects WHERE project_id = ?",
              [projectId],
            ),
          );
          const row = rows[0];
          if (row === undefined) return Option.none();
          const auditExists = yield* hasRebindAuditTable();
          const rebindRows = auditExists
            ? yield* run(
                sql.unsafe<ProjectRebindAuditRow>(
                  "SELECT * FROM project_directory_rebind_audit WHERE project_id = ? ORDER BY rebound_revision DESC LIMIT 1",
                  [projectId],
                ),
              )
            : [];
          const project = toProject(row, rebindRows[0]);
          if (project === undefined) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ProjectRepository",
                "decodeResourceSource",
                "Stored ProjectResourceSource is invalid",
              ),
            );
          }
          return Option.some(project);
        }),
      create: (project) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const now = yield* clock.now();
          yield* run(
            sql.unsafe(
              "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, resource_source_json, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
              [
                project.projectId,
                project.name,
                project.rootWorkspaceId,
                json(project.projectPolicy),
                project.projectPolicyRevision,
                json(project.defaultConfiguration),
                project.environmentRef,
                json(project.resourceSource),
                project.lifecycle,
                project.revision,
                now,
                now,
              ],
            ),
          );
        }),
      updatePolicyIfRevision: (
        projectId,
        expectedRevision,
        policy,
        newPolicyRevision,
        newRevision,
      ) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const now = yield* clock.now();
          const rows = yield* run(
            sql.unsafe<{ project_id: string }>(
              "UPDATE projects SET project_policy = ?, project_policy_revision = ?, revision = ?, updated_at = ? WHERE project_id = ? AND revision = ? RETURNING project_id",
              [
                json(policy),
                newPolicyRevision,
                newRevision,
                now,
                projectId,
                expectedRevision,
              ],
            ),
          );
          if (rows.length === 0) {
            return yield* Effect.fail(conflict);
          }
        }),
      renameIfRevision: (projectId, expectedRevision, name, newRevision) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const now = yield* clock.now();
          const rows = yield* run(
            sql.unsafe<{ project_id: string }>(
              "UPDATE projects SET name = ?, revision = ?, updated_at = ? WHERE project_id = ? AND lifecycle = 'Open' AND revision = ? RETURNING project_id",
              [name, newRevision, now, projectId, expectedRevision],
            ),
          );
          if (rows.length === 0) {
            return yield* Effect.fail(conflict);
          }
        }),
      closeIfRevision: (projectId, expectedRevision, newRevision) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const now = yield* clock.now();
          const rows = yield* run(
            sql.unsafe<{ project_id: string }>(
              "UPDATE projects SET lifecycle = 'Closed', revision = ?, updated_at = ? WHERE project_id = ? AND revision = ? RETURNING project_id",
              [newRevision, now, projectId, expectedRevision],
            ),
          );
          if (rows.length === 0) {
            return yield* Effect.fail(conflict);
          }
        }),
      rebindResourceSourceIfRevision: (
        projectId,
        expectedRevision,
        resourceSource,
        newRevision,
        rebindAudit,
        auditId,
      ) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const now = yield* clock.now();
          const rows = yield* run(
            sql.unsafe<{ project_id: string }>(
              "UPDATE projects SET resource_source_json = ?, revision = ?, updated_at = ? WHERE project_id = ? AND lifecycle = 'Open' AND revision = ? RETURNING project_id",
              [
                json(resourceSource),
                newRevision,
                now,
                projectId,
                expectedRevision,
              ],
            ),
          );
          if (rows.length === 0) {
            return yield* Effect.fail(conflict);
          }
          yield* run(
            sql.unsafe(
              `INSERT INTO project_directory_rebind_audit (
                audit_id, project_id, previous_resource_source_json,
                new_resource_source_json, new_directory_path,
                rebound_revision, rebound_at, audit_summary
              ) VALUES (?,?,?,?,?,?,?,?)`,
              [
                auditId ?? `aud_${randomUUID()}`,
                projectId,
                json(rebindAudit.previousResourceSource),
                json(resourceSource),
                rebindAudit.directoryPath,
                rebindAudit.reboundRevision,
                rebindAudit.reboundAt,
                rebindAudit.auditSummary,
              ],
            ),
          );
        }),
    });
  }),
);
