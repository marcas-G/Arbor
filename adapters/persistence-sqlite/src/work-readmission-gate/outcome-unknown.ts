import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

export const extractOutcomeUnknownInvocationRefs = (
  settlementKind: string | null,
  settlementJson: string | null,
  settledAt: string | null,
): ReadonlyArray<string> | null => {
  if (settledAt === null || settlementKind !== "OutcomeUnknown") {
    return null;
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
  return reconciliation.invocationRefs as ReadonlyArray<string>;
};

export const hasValidOutcomeUnknownSettlement = (
  settlementKind: string | null,
  settlementJson: string | null,
  settledAt: string | null,
): boolean =>
  extractOutcomeUnknownInvocationRefs(
    settlementKind,
    settlementJson,
    settledAt,
  ) !== null;

export const listOutcomeUnknownDispositionsByExecution = (
  sql: SqlClient,
  projectId: string,
  workspaceId: string,
): Effect.Effect<ReadonlyMap<string, ReadonlyMap<string, string>>, SqlError> =>
  Effect.gen(function* () {
    const tables = yield* sql.unsafe<{ readonly name: string }>(
      `SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name = 'outcome_unknown_dispositions'`,
    );
    if (tables.length === 0) {
      return new Map();
    }
    const rows = yield* sql.unsafe<{
      readonly execution_id: string;
      readonly action_id: string;
      readonly disposition: string;
    }>(
      `SELECT execution_id, action_id, disposition
         FROM outcome_unknown_dispositions
        WHERE project_id = ? AND workspace_id = ?`,
      [projectId, workspaceId],
    );
    const byExecution = new Map<string, Map<string, string>>();
    for (const row of rows) {
      let actions = byExecution.get(row.execution_id);
      if (actions === undefined) {
        actions = new Map<string, string>();
        byExecution.set(row.execution_id, actions);
      }
      actions.set(row.action_id, row.disposition);
    }
    return byExecution;
  });

export const areAllInvocationRefsResolvedForReadmission = (
  invocationRefs: ReadonlyArray<string>,
  dispositionsByActionId: ReadonlyMap<string, string> | undefined,
): boolean => {
  if (invocationRefs.length === 0 || dispositionsByActionId === undefined) {
    return false;
  }
  return invocationRefs.every((ref) => {
    const disposition = dispositionsByActionId.get(ref);
    return disposition === "MarkCompleted" || disposition === "ReExecute";
  });
};
