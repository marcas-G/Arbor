import type { ProjectDirectoryItem } from "@arbor/api-contracts";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { runSerializedSqlRead } from "../v1-transport-common.js";

export interface ProjectDirectoryEnrichmentStats {
  readonly lastActivityAt: string | null;
  readonly activeWorkspaceCount: number;
  readonly pendingAttentionCount: number;
}

interface RawEnrichmentRow {
  readonly project_id?: string;
  readonly last_activity_at?: string | null;
  readonly active_workspace_count?: number | string | null;
  readonly pending_attention_count?: number | string | null;
}

const ENRICHMENT_QUERY_FULL = `
  SELECT
    p.project_id,
    COALESCE(
      (SELECT MAX(de.occurred_at) FROM domain_events de WHERE de.project_id = p.project_id),
      p.created_at
    ) AS last_activity_at,
    (SELECT COUNT(*) FROM workspaces w WHERE w.project_id = p.project_id AND w.lifecycle = 'Active') AS active_workspace_count,
    (
      (SELECT COUNT(*) FROM work_blockers wb WHERE wb.project_id = p.project_id AND wb.state = 'Open') +
      (SELECT COUNT(*) FROM conversation_response_jobs crj WHERE crj.project_id = p.project_id AND crj.state = 'NeedsAttention') +
      (SELECT COUNT(*) FROM workspace_resource_activation_attention_rows wra WHERE wra.project_id = p.project_id) +
      (SELECT COUNT(*) FROM attention_projection_rows apr WHERE apr.project_id = p.project_id) +
      (SELECT COUNT(*) FROM inbox_entries ie JOIN workspaces w ON w.workspace_id = ie.workspace_id WHERE w.project_id = p.project_id AND ie.consumed_at IS NULL AND ie.kind IN ('Governance', 'Approval') AND ie.entry_key NOT LIKE 'dec:%')
    ) AS pending_attention_count
  FROM projects p
`;

export const loadProjectDirectoryEnrichment = async (
  sql: SqlClient | undefined,
): Promise<ReadonlyMap<string, ProjectDirectoryEnrichmentStats>> => {
  const stats = new Map<string, ProjectDirectoryEnrichmentStats>();
  if (sql === undefined) return stats;
  try {
    const rows = await runSerializedSqlRead(
      sql,
      sql.unsafe<RawEnrichmentRow>(ENRICHMENT_QUERY_FULL),
    );
    for (const row of rows) {
      if (typeof row.project_id !== "string" || row.project_id.length === 0) {
        continue;
      }
      const lastActivityAt =
        typeof row.last_activity_at === "string" &&
        row.last_activity_at.length > 0
          ? row.last_activity_at
          : null;
      const activeCount = Number(row.active_workspace_count ?? 0);
      const pendingCount = Number(row.pending_attention_count ?? 0);
      stats.set(row.project_id, {
        lastActivityAt,
        activeWorkspaceCount:
          Number.isFinite(activeCount) && activeCount >= 0 ? activeCount : 0,
        pendingAttentionCount:
          Number.isFinite(pendingCount) && pendingCount >= 0 ? pendingCount : 0,
      });
    }
  } catch {
    // Minimal synthetic/legacy fixtures without full Schema 59 attention tables
    // remain non-fatal; real Schema 59 databases always satisfy the query above.
  }
  return stats;
};

export const applyProjectDirectoryEnrichment = (
  items: ReadonlyArray<ProjectDirectoryItem>,
  enrichment: ReadonlyMap<string, ProjectDirectoryEnrichmentStats>,
): ReadonlyArray<ProjectDirectoryItem> =>
  items.map((item) => {
    const stats = enrichment.get(item.projectId);
    if (stats === undefined) return item;
    return {
      ...item,
      lastActivityAt: stats.lastActivityAt,
      activeWorkspaceCount: stats.activeWorkspaceCount,
      pendingAttentionCount: stats.pendingAttentionCount,
    };
  });
