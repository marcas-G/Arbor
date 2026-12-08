import type {
  GlobalSearchHitDto,
  GlobalSearchResponseDto,
} from "@arbor/api-contracts";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

/**
 * Governed read-only SQLite global search query (`queryGlobalSearch`) over
 * projects, workspaces, works, and human messages exposed via
 * `/host-workspace/global-search` and `/api/v1/global-search` (Issue 217).
 */
export const queryGlobalSearch = async (
  sql: SqlClient | undefined,
  rawQuery: string,
  options?: { readonly projectId?: string; readonly limit?: number },
): Promise<GlobalSearchResponseDto> => {
  const query = rawQuery.trim();
  if (sql === undefined || query.length === 0) {
    return { query, hits: [] };
  }
  const limit = Math.max(1, Math.min(50, options?.limit ?? 20));
  const like = `%${query.replace(/[\\%_]/gu, "\\$&")}%`;
  const hits: GlobalSearchHitDto[] = [];

  const { projects, workspaces, works, messages } = await Effect.runPromise(
    withSerializedSqliteRead(
      sql,
      Effect.gen(function* () {
        const projectsRows = yield* sql.unsafe<{
          readonly project_id: string;
          readonly name: string;
          readonly updated_at: string;
        }>(
          options?.projectId !== undefined
            ? "SELECT project_id, name, updated_at FROM projects WHERE project_id = ? AND (name LIKE ? ESCAPE '\\' OR project_id LIKE ? ESCAPE '\\') LIMIT ?"
            : "SELECT project_id, name, updated_at FROM projects WHERE name LIKE ? ESCAPE '\\' OR project_id LIKE ? ESCAPE '\\' LIMIT ?",
          options?.projectId !== undefined
            ? [options.projectId, like, like, limit]
            : [like, like, limit],
        );
        const workspacesRows = yield* sql.unsafe<{
          readonly workspace_id: string;
          readonly project_id: string;
          readonly name: string;
          readonly updated_at: string;
        }>(
          options?.projectId !== undefined
            ? "SELECT workspace_id, project_id, name, updated_at FROM workspaces WHERE project_id = ? AND (name LIKE ? ESCAPE '\\' OR workspace_id LIKE ? ESCAPE '\\') LIMIT ?"
            : "SELECT workspace_id, project_id, name, updated_at FROM workspaces WHERE name LIKE ? ESCAPE '\\' OR workspace_id LIKE ? ESCAPE '\\' LIMIT ?",
          options?.projectId !== undefined
            ? [options.projectId, like, like, limit]
            : [like, like, limit],
        );
        const worksRows = yield* sql.unsafe<{
          readonly work_id: string;
          readonly project_id: string;
          readonly workspace_id: string;
          readonly objective: string;
          readonly updated_at: string;
        }>(
          options?.projectId !== undefined
            ? "SELECT work_id, project_id, workspace_id, objective, updated_at FROM works WHERE project_id = ? AND (objective LIKE ? ESCAPE '\\' OR why LIKE ? ESCAPE '\\') LIMIT ?"
            : "SELECT work_id, project_id, workspace_id, objective, updated_at FROM works WHERE objective LIKE ? ESCAPE '\\' OR why LIKE ? ESCAPE '\\' LIMIT ?",
          options?.projectId !== undefined
            ? [options.projectId, like, like, limit]
            : [like, like, limit],
        );
        const messagesRows = yield* sql.unsafe<{
          readonly message_id: string;
          readonly project_id: string;
          readonly workspace_id: string;
          readonly body: string;
          readonly created_at: string;
        }>(
          options?.projectId !== undefined
            ? "SELECT message_id, project_id, root_workspace_id AS workspace_id, COALESCE(response_body, '') AS body, created_at FROM human_messages WHERE project_id = ? AND (response_body LIKE ? ESCAPE '\\' OR message_id LIKE ? ESCAPE '\\') LIMIT ?"
            : "SELECT message_id, project_id, root_workspace_id AS workspace_id, COALESCE(response_body, '') AS body, created_at FROM human_messages WHERE response_body LIKE ? ESCAPE '\\' OR message_id LIKE ? ESCAPE '\\' LIMIT ?",
          options?.projectId !== undefined
            ? [options.projectId, like, like, limit]
            : [like, like, limit],
        );
        return {
          projects: projectsRows,
          workspaces: workspacesRows,
          works: worksRows,
          messages: messagesRows,
        };
      }),
    ),
  );

  for (const row of projects) {
    hits.push({
      kind: "project",
      id: row.project_id,
      projectId: row.project_id,
      title: row.name ?? "",
      snippet: `Project ${row.project_id}`,
      updatedAt: row.updated_at,
    });
  }

  for (const row of workspaces) {
    hits.push({
      kind: "workspace",
      id: row.workspace_id,
      projectId: row.project_id,
      workspaceId: row.workspace_id,
      title: row.name ?? "",
      snippet: `Workspace ${row.workspace_id}`,
      updatedAt: row.updated_at,
    });
  }

  for (const row of works) {
    const objective = row.objective ?? "";
    hits.push({
      kind: "work",
      id: row.work_id,
      projectId: row.project_id,
      workspaceId: row.workspace_id,
      title: objective.slice(0, 100),
      snippet: objective.slice(0, 200),
      updatedAt: row.updated_at,
    });
  }

  for (const row of messages) {
    const body = row.body ?? "";
    hits.push({
      kind: "message",
      id: row.message_id,
      projectId: row.project_id,
      workspaceId: row.workspace_id,
      title: body.slice(0, 80),
      snippet: body.slice(0, 200),
      updatedAt: row.created_at,
    });
  }

  return {
    query,
    hits: hits.slice(0, limit),
  };
};
