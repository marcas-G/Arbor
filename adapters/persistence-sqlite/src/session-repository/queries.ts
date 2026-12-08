import type {
  ContextEpochNumber,
  ExecutionId,
  Session,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import type { SessionEntryKind, SessionItemRecord } from "@arbor/ports";

export interface SessionRow {
  readonly session_id: string;
  readonly binding_kind: "WorkspacePrimary" | "ExecutionScoped";
  readonly workspace_id: string | null;
  readonly execution_id: string | null;
  readonly context_epoch: number;
}

export interface SessionEntryRow {
  readonly session_id: string;
  readonly sequence: number;
  readonly entry_kind: SessionEntryKind;
  readonly payload_json: string;
  readonly created_at: string;
  readonly source_kind: string | null;
  readonly source_ref: string | null;
  readonly content_hash: string | null;
  readonly causal_binding_json?: string | null;
  readonly item_type?: string | null;
  readonly schema_version?: number | null;
  readonly context_epoch?: number | null;
}

export interface TypedSessionItemRow extends SessionEntryRow {
  readonly item_type: SessionItemRecord["itemType"];
  readonly schema_version: 2;
  readonly context_epoch: number;
}

export const toSessionEntry = (row: SessionEntryRow) => ({
  sessionId: row.session_id as SessionId,
  sequence: Number(row.sequence),
  entryKind: row.entry_kind,
  payload: JSON.parse(row.payload_json) as unknown,
  createdAt: row.created_at,
  ...(row.causal_binding_json === null || row.causal_binding_json === undefined
    ? {}
    : { causalBinding: JSON.parse(row.causal_binding_json) }),
  ...(row.source_kind !== null &&
  row.source_ref !== null &&
  row.content_hash !== null
    ? {
        source: {
          kind: row.source_kind,
          ref: row.source_ref,
          contentHash: row.content_hash,
        },
      }
    : {}),
});

export const toSessionItemRecord = (
  row: TypedSessionItemRow,
): SessionItemRecord => ({
  sessionId: row.session_id as SessionId,
  sequence: Number(row.sequence),
  itemType: row.item_type,
  schemaVersion: 2,
  contextEpoch: Number(row.context_epoch) as ContextEpochNumber,
  item: JSON.parse(row.payload_json) as SessionItemRecord["item"],
  createdAt: row.created_at,
  source: {
    kind: row.source_kind as string,
    ref: row.source_ref as string,
  },
  contentHash: row.content_hash as string,
  ...(row.causal_binding_json === null || row.causal_binding_json === undefined
    ? {}
    : { causalBinding: JSON.parse(row.causal_binding_json) }),
});

export const toSession = (row: SessionRow): Session => ({
  sessionId: row.session_id as SessionId,
  binding:
    row.binding_kind === "WorkspacePrimary"
      ? {
          _tag: "WorkspacePrimary",
          workspaceId: row.workspace_id as WorkspaceId,
        }
      : {
          _tag: "ExecutionScoped",
          executionId: row.execution_id as ExecutionId,
        },
  contextEpoch: Number(row.context_epoch) as ContextEpochNumber,
  entries: [],
  checkpoints: [],
  providerContinuation: { state: null },
  modelContinuation: null,
});

/** RootConversation and Work share WorkspacePrimary storage but not a context
 * frontier. Filter ConversationResponse-owned entries by their persisted
 * Execution/ProviderTurn provenance before selecting Work's checkpoint/window. */
export const WORK_HISTORY_EXCLUDES_CONVERSATION = `NOT EXISTS (
  SELECT 1
  FROM executions AS conversation_execution
  WHERE conversation_execution.session_id = session_entries.session_id
    AND conversation_execution.episode_kind = 'ConversationResponseEpisode'
    AND (
      (
        session_entries.source_kind IN (
          'ProviderTurn', 'ProviderTurnCall', 'ProviderTurnReasoning', 'CompactionTurn'
        )
        AND (
          substr(
            session_entries.source_ref,
            1,
            length('ptn_' || conversation_execution.execution_id || '_')
          ) = 'ptn_' || conversation_execution.execution_id || '_'
          OR EXISTS (
            SELECT 1
            FROM provider_turns AS conversation_provider_turn
            WHERE conversation_provider_turn.execution_id = conversation_execution.execution_id
              AND conversation_provider_turn.session_id = conversation_execution.session_id
              AND (
                session_entries.source_ref = conversation_provider_turn.provider_turn_id
                OR substr(
                  session_entries.source_ref,
                  1,
                  length(conversation_provider_turn.provider_turn_id) + 1
                ) = conversation_provider_turn.provider_turn_id || ':'
              )
          )
        )
      )
      OR (
        session_entries.source_kind = 'AgentLoopAction'
        AND substr(
          session_entries.source_ref,
          1,
          length('observation_' || conversation_execution.execution_id || '_')
        ) = 'observation_' || conversation_execution.execution_id || '_'
      )
    )
)`;

export const buildWorkFrontierFilters = (
  episodeAware: boolean,
  causalBindingAware: boolean,
  currentExecutionId?: ExecutionId,
  currentWorkId?: WorkId,
) => {
  const workOwnershipFilter = episodeAware
    ? `AND ${WORK_HISTORY_EXCLUDES_CONVERSATION}`
    : "";
  const causalBindingSelection = causalBindingAware
    ? ", causal_binding_json"
    : ", NULL AS causal_binding_json";
  const checkpointWorkOwnershipFilter =
    currentWorkId === undefined
      ? ""
      : causalBindingAware
        ? `AND json_extract(session_entries.causal_binding_json, '$.episodeBinding') = 'WorkEpisode'
                  AND json_extract(session_entries.causal_binding_json, '$.workId') = ?`
        : "AND 1 = 0";
  const checkpointWorkOwnershipParams =
    currentWorkId !== undefined && causalBindingAware ? [currentWorkId] : [];
  const foreignWorkCausalBindingFilter =
    currentWorkId !== undefined && causalBindingAware
      ? `AND NOT (
                  json_extract(session_entries.causal_binding_json, '$.episodeBinding') = 'WorkEpisode'
                  AND json_extract(session_entries.causal_binding_json, '$.workId') IS NOT NULL
                  AND json_extract(session_entries.causal_binding_json, '$.workId') <> ?
                )`
      : "";
  const foreignWorkCausalBindingParams =
    currentWorkId !== undefined && causalBindingAware ? [currentWorkId] : [];
  const sameWorkCausalBindingFilter =
    currentExecutionId !== undefined &&
    currentWorkId !== undefined &&
    causalBindingAware
      ? `OR (
                  json_extract(session_entries.causal_binding_json, '$.episodeBinding') = 'WorkEpisode'
                  AND json_extract(session_entries.causal_binding_json, '$.workId') = ?
                )`
      : "";
  const executionOwnedSourceFilter =
    currentExecutionId === undefined
      ? ""
      : `AND (
                session_entries.source_kind IS NULL
                OR session_entries.source_kind NOT IN (
                  'ProviderTurn', 'ProviderTurnCall', 'ProviderTurnReasoning',
                  'ToolInvocation', 'AgentLoopAction', 'SessionFrontierRepair'
                )
                OR (
                  session_entries.source_kind = 'ProviderTurn'
                  AND session_entries.item_type = 'AssistantMessage'
                  AND (
                    EXISTS (
                      SELECT 1 FROM provider_turns AS current_assistant_turn
                      WHERE current_assistant_turn.execution_id = ?
                        AND current_assistant_turn.session_id = session_entries.session_id
                        AND session_entries.source_ref = current_assistant_turn.provider_turn_id || ':assistant'
                    )
                    OR NOT EXISTS (
                      SELECT 1 FROM session_entries AS prior_turn_call
                      WHERE prior_turn_call.session_id = session_entries.session_id
                        AND prior_turn_call.source_kind = 'ProviderTurnCall'
                        AND prior_turn_call.source_ref >= substr(
                          session_entries.source_ref,
                          1,
                          length(session_entries.source_ref) - length(':assistant')
                        ) || ':'
                        AND prior_turn_call.source_ref < substr(
                          session_entries.source_ref,
                          1,
                          length(session_entries.source_ref) - length(':assistant')
                        ) || ';'
                    )
                  )
                )
                OR (
                  session_entries.source_kind IN ('ProviderTurnCall', 'ProviderTurnReasoning')
                  AND EXISTS (
                    SELECT 1 FROM provider_turns AS current_provider_turn
                    WHERE current_provider_turn.execution_id = ?
                      AND current_provider_turn.session_id = session_entries.session_id
                      AND (
                        (
                          session_entries.source_kind = 'ProviderTurnReasoning'
                          AND session_entries.source_ref = current_provider_turn.provider_turn_id || ':reasoning'
                        )
                        OR (
                          session_entries.source_kind = 'ProviderTurnCall'
                          AND substr(
                            session_entries.source_ref,
                            1,
                            length(current_provider_turn.provider_turn_id) + 1
                          ) = current_provider_turn.provider_turn_id || ':'
                        )
                      )
                  )
                )
                OR (
                  session_entries.source_kind = 'ToolInvocation'
                  AND EXISTS (
                    SELECT 1 FROM tool_invocations AS current_tool_invocation
                    WHERE current_tool_invocation.execution_id = ?
                      AND current_tool_invocation.invocation_id = session_entries.source_ref
                  )
                )
                OR (
                  session_entries.source_kind = 'SessionFrontierRepair'
                  AND session_entries.item_type = 'ToolResult'
                  AND EXISTS (
                    SELECT 1
                    FROM session_entries AS repaired_call
                    JOIN provider_turns AS repaired_provider_turn
                      ON repaired_provider_turn.session_id = repaired_call.session_id
                     AND repaired_provider_turn.execution_id = ?
                     AND repaired_provider_turn.provider_turn_id =
                         json_extract(repaired_call.payload_json, '$.providerTurnId')
                    WHERE repaired_call.session_id = session_entries.session_id
                      AND repaired_call.source_kind = 'ProviderTurnCall'
                      AND substr(
                        session_entries.source_ref,
                        1,
                        length(
                          'session-frontier-repair:v1:' || ? || ':' ||
                          repaired_provider_turn.provider_turn_id || ':'
                        )
                      ) = 'session-frontier-repair:v1:' || ? || ':' ||
                          repaired_provider_turn.provider_turn_id || ':'
                      AND length(session_entries.source_ref) = length(
                        'session-frontier-repair:v1:' || ? || ':' ||
                        repaired_provider_turn.provider_turn_id || ':'
                      ) + 64
                      AND substr(
                        session_entries.source_ref,
                        length(
                          'session-frontier-repair:v1:' || ? || ':' ||
                          repaired_provider_turn.provider_turn_id || ':'
                        ) + 1
                      ) NOT GLOB '*[^0-9a-f]*'
                      AND repaired_call.source_ref =
                          repaired_provider_turn.provider_turn_id || ':' ||
                          json_extract(session_entries.payload_json, '$.callRef')
                      AND json_extract(repaired_call.payload_json, '$.providerTurnId') =
                          repaired_provider_turn.provider_turn_id
                      AND json_extract(repaired_call.payload_json, '$.callRef') =
                          json_extract(session_entries.payload_json, '$.callRef')
                  )
                )
                OR (
                  session_entries.source_kind = 'AgentLoopAction'
                  AND substr(
                    session_entries.source_ref,
                    1,
                    length('observation_' || ? || '_')
                  ) = 'observation_' || ? || '_'
                )
              ${sameWorkCausalBindingFilter}
              )`;
  const executionOwnedSourceParams =
    currentExecutionId === undefined
      ? []
      : [
          currentExecutionId,
          currentExecutionId,
          currentExecutionId,
          currentExecutionId,
          currentExecutionId,
          currentExecutionId,
          currentExecutionId,
          currentExecutionId,
          currentExecutionId,
          currentExecutionId,
          ...(sameWorkCausalBindingFilter === "" ? [] : [currentWorkId]),
        ];
  return {
    workOwnershipFilter,
    causalBindingSelection,
    checkpointWorkOwnershipFilter,
    checkpointWorkOwnershipParams,
    foreignWorkCausalBindingFilter,
    foreignWorkCausalBindingParams,
    executionOwnedSourceFilter,
    executionOwnedSourceParams,
  };
};
