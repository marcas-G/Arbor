import {
  isHistoricalUnboundProject,
  type ProjectId,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  ProjectRepositoryService,
  TransactionPortService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";

// LegacyUnknown retains its existing recovery contract. Only the explicitly
// retired source is excluded. The join covers children as well as roots.
const admittedSource =
  "json_extract(p.resource_source_json, '$._tag') <> 'ConversationOnly'";
export const listProjectsForConsumers = (sql: SqlClient, openOnly: boolean) =>
  sql.unsafe<{ project_id: string }>(
    `SELECT p.project_id FROM projects p WHERE ${admittedSource} ${openOnly ? "AND p.lifecycle = 'Open'" : ""} ORDER BY p.project_id`,
  );
export const projectCanRun =
  (projects: ProjectRepositoryService, tx: TransactionPortService) =>
  (id: ProjectId) =>
    tx
      .transact(projects.findById(id))
      .pipe(
        Effect.map(
          (owner) =>
            Option.isSome(owner) && !isHistoricalUnboundProject(owner.value),
        ),
      );
export const workspaceCanRun = (workspaceId: WorkspaceId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe(
      `SELECT 1 FROM workspaces w JOIN projects p ON p.project_id=w.project_id WHERE w.workspace_id=? AND ${admittedSource}`,
      [workspaceId],
    );
    return rows.length > 0;
  });
export const schedulerWorkspaceRows = Effect.gen(function* () {
  const sql = yield* SqlClient;
  return yield* sql.unsafe<{
    workspace_id: string;
  }>(`SELECT DISTINCT w.workspace_id FROM works w
 JOIN workspaces ws ON ws.workspace_id = w.workspace_id JOIN projects p ON p.project_id = ws.project_id
 WHERE w.lifecycle = 'Open' AND ws.lifecycle = 'Active' AND ${admittedSource}
 UNION SELECT p.root_workspace_id AS workspace_id FROM projects p WHERE p.lifecycle = 'Open' AND ${admittedSource}`);
});
