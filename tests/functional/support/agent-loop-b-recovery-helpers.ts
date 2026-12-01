import { DatabaseSync } from "node:sqlite";

export const toolResultPayload = (
  value: unknown,
): {
  readonly callRef?: string;
  readonly invocationId?: string;
  readonly observationRef?: string;
} => {
  if (typeof value !== "string") {
    throw new Error("AH7 sourced ToolResult payload is not JSON text");
  }
  return JSON.parse(value) as {
    readonly callRef?: string;
    readonly invocationId?: string;
    readonly observationRef?: string;
  };
};

export const isObservationForExecution = (
  sourceRef: unknown,
  executionId: unknown,
): boolean =>
  typeof sourceRef === "string" &&
  typeof executionId === "string" &&
  sourceRef.startsWith(`observation_${executionId}_`);

export const readActionObservations = (databaseFile: string) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT source_ref, payload_json
           FROM session_entries
          WHERE source_kind = 'AgentLoopAction'
            AND entry_kind = 'Observation'
          ORDER BY sequence`,
      )
      .all() as Array<{ source_ref: string; payload_json: string }>;
  } finally {
    db.close();
  }
};

export const readPinnedProviderTurn = (
  databaseFile: string,
  providerTurnId: string,
) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const entries = db
      .prepare(
        `SELECT source_kind, source_ref, entry_kind, item_type, payload_json
           FROM session_entries
          WHERE source_kind IN ('ProviderTurn', 'ProviderTurnCall')
          ORDER BY sequence`,
      )
      .all() as Array<{
      source_kind: string;
      source_ref: string;
      entry_kind: string;
      item_type: string | null;
      payload_json: string;
    }>;
    const modelOutputs = entries.filter(
      (entry) =>
        entry.source_kind === "ProviderTurn" &&
        ((entry.entry_kind === "ModelOutput" &&
          entry.source_ref === providerTurnId) ||
          (entry.item_type === "AssistantMessage" &&
            entry.source_ref === `${providerTurnId}:assistant`)),
    );
    const typedCalls = entries
      .filter(
        (entry) =>
          entry.source_kind === "ProviderTurnCall" &&
          entry.source_ref.startsWith(`${providerTurnId}:`),
      )
      .map(
        (entry) =>
          JSON.parse(entry.payload_json) as {
            callRef?: string;
            toolRef?: string;
          },
      );
    const legacyCalls =
      typedCalls.length > 0 || modelOutputs.length !== 1
        ? []
        : ((
            JSON.parse(modelOutputs[0]?.payload_json ?? "{}") as {
              toolInvocations?: Array<{
                callRef?: string;
                toolName?: string;
              }>;
            }
          ).toolInvocations ?? []);
    const calls =
      typedCalls.length > 0
        ? typedCalls.map((call) => ({
            callRef: call.callRef,
            toolRef: call.toolRef,
          }))
        : legacyCalls.map((call) => ({
            callRef: call.callRef,
            toolRef: call.toolName,
          }));
    return { modelOutputs, calls };
  } finally {
    db.close();
  }
};

export const readWorkWait = (databaseFile: string, workId: string) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT work_id, wait_mode, conditions_json FROM work_waits WHERE work_id = ?",
      )
      .get(workId) as
      | { work_id: string; wait_mode: string; conditions_json: string }
      | undefined;
  } finally {
    db.close();
  }
};

export const readConsistentRecoverySnapshot = (
  databaseFile: string,
  executionId: string,
  providerTurnId: string,
) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    db.exec("BEGIN DEFERRED TRANSACTION");
    const snapshot = {
      steps: db
        .prepare(
          `SELECT execution_id, logical_step_no, provider_turn_id,
                  repair_attempt, state, revision, next_action_index
             FROM agent_loop_steps WHERE execution_id = ?
            ORDER BY logical_step_no, repair_attempt`,
        )
        .all(executionId) as Array<{
        execution_id: string;
        logical_step_no: number;
        provider_turn_id: string;
        repair_attempt: number;
        state: string;
        revision: number;
        next_action_index: number;
      }>,
      actions: db
        .prepare(
          `SELECT execution_id, logical_step_no, repair_attempt, action_index,
                  logical_action_id, call_ref, action_kind, state,
                  observation_source_ref
             FROM agent_loop_step_actions WHERE execution_id = ?
            ORDER BY logical_step_no, repair_attempt, action_index`,
        )
        .all(executionId) as Array<{
        execution_id: string;
        logical_step_no: number;
        repair_attempt: number;
        action_index: number;
        logical_action_id: string;
        call_ref: string;
        action_kind: string;
        state: string;
        observation_source_ref: string | null;
      }>,
      toolInvocations: db
        .prepare(
          `SELECT invocation_id, execution_id, tool_name,
                  side_effect_semantics, settled_at, settlement_kind, result_ref
             FROM tool_invocations WHERE execution_id = ? ORDER BY invocation_id`,
        )
        .all(executionId) as Array<{
        invocation_id: string;
        execution_id: string;
        tool_name: string;
        side_effect_semantics: string;
        settled_at: string | null;
        settlement_kind: string | null;
        result_ref: string | null;
      }>,
      toolResults: db
        .prepare(
          `SELECT sequence, payload_json, source_kind, source_ref
             FROM session_entries WHERE item_type = 'ToolResult'
            ORDER BY sequence`,
        )
        .all() as Array<{
        sequence: number;
        payload_json: string;
        source_kind: string;
        source_ref: string;
      }>,
      artifacts: db
        .prepare(
          `SELECT a.artifact_id, a.invocation_id, a.content_hash
             FROM artifacts a JOIN tool_invocations ti
               ON ti.invocation_id = a.invocation_id
            WHERE ti.execution_id = ? ORDER BY a.artifact_id`,
        )
        .all(executionId) as Array<{
        artifact_id: string;
        invocation_id: string;
        content_hash: string;
      }>,
      observations: db
        .prepare(
          `SELECT source_ref, payload_json FROM session_entries
            WHERE source_kind = 'AgentLoopAction'
              AND entry_kind = 'Observation' ORDER BY sequence`,
        )
        .all() as Array<{ source_ref: string; payload_json: string }>,
      attempts: db
        .prepare(
          `SELECT provider_turn_id, attempt_no, outcome, settled_at,
                  success_evidence_version FROM provider_attempts
            WHERE provider_turn_id = ? ORDER BY attempt_no`,
        )
        .all(providerTurnId) as Array<{
        provider_turn_id: string;
        attempt_no: number;
        outcome: string;
        settled_at: string | null;
        success_evidence_version: number | null;
      }>,
    };
    db.exec("COMMIT");
    return snapshot;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The read transaction may already have closed after a commit failure.
    }
    throw error;
  } finally {
    db.close();
  }
};
