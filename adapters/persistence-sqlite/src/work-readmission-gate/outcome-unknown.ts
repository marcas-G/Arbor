import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

export const hasValidOutcomeUnknownSettlement = (
  settlementKind: string | null,
  settlementJson: string | null,
  settledAt: string | null,
): boolean => {
  if (settledAt === null || settlementKind !== "OutcomeUnknown") {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(settlementJson ?? "");
  } catch {
    throw new Error("SettlementMalformed");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("SettlementMalformed");
  }
  const value = parsed as Record<string, unknown>;
  const reconciliation =
    typeof value.reconciliation === "object" &&
    value.reconciliation !== null &&
    !Array.isArray(value.reconciliation)
      ? (value.reconciliation as Record<string, unknown>)
      : null;
  const valid =
    value._tag === "OutcomeUnknown" &&
    reconciliation?._tag === "ReconciliationRequired" &&
    Array.isArray(reconciliation.invocationRefs) &&
    reconciliation.invocationRefs.length > 0 &&
    reconciliation.invocationRefs.every(
      (ref) => typeof ref === "string" && ref.length > 0,
    );
  if (!valid) throw new Error("SettlementMalformed");
  return true;
};

export const listResolvedOutcomeUnknownExecutionIds = (
  sql: SqlClient,
  projectId: string,
  workspaceId: string,
): Effect.Effect<ReadonlySet<string>, SqlError> =>
  Effect.gen(function* () {
    const tables = yield* sql.unsafe<{ readonly name: string }>(
      `SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name = 'outcome_unknown_dispositions'`,
    );
    if (tables.length === 0) {
      return new Set<string>();
    }
    const rows = yield* sql.unsafe<{ readonly execution_id: string }>(
      `SELECT DISTINCT execution_id
         FROM outcome_unknown_dispositions
        WHERE project_id = ? AND workspace_id = ?`,
      [projectId, workspaceId],
    );
    return new Set(rows.map((row) => row.execution_id));
  });
