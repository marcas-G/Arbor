import type {
  ConversationToolCallTrace,
  ConversationTurnTrace,
  ConversationTurnTraceStep,
} from "@arbor/api-contracts";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  extractCreatedWorkspaceIdFromControlOutput,
  extractProposalDetails,
  extractProposalIdFromControlOutput,
  extractReadableReasoningChunk,
  extractToolFilePath,
  extractToolResultPreviewAndExitCode,
  formatToolArgumentsPreview,
  isProposeWorkspaceTool,
  MAX_REASONING_CHARS,
  statusFromSettlement,
  summarizeToolArguments,
} from "./conversation-turn-trace-helpers.js";
import { chunkSqlParams, recordValue } from "./types-and-helpers.js";

export {
  extractProposalDetails,
  extractReadableReasoningChunk,
  extractToolFilePath,
  extractToolResultPreviewAndExitCode,
  formatToolArgumentsPreview,
  summarizeToolArguments,
};

interface ActionRow {
  readonly execution_id: string;
  readonly call_ref: string;
  readonly route_kind: string;
  readonly action_kind: string;
  readonly state: string;
  readonly observation_source_ref: string | null;
  readonly updated_at: string | null;
}

interface InvocationRow {
  readonly execution_id: string;
  readonly tool_name: string;
  readonly arguments_json: string;
  readonly intent_at: string | null;
  readonly settled_at: string | null;
  readonly settlement_kind: string | null;
  readonly settlement_json: string | null;
}

interface ParsedSessionResult {
  readonly executionId: string;
  readonly callRef?: string;
  readonly sourceRef: string | null;
  readonly outputText?: string;
  readonly status?: string;
  readonly canonicalRefs?: ReadonlyArray<string>;
  readonly createdAt: string | null;
}

interface ProposalMetadata {
  readonly proposalId: string;
  readonly proposalState: string;
  readonly childWorkspaceId?: string;
}

const parseTimestampMs = (
  raw: string | null | undefined,
): number | undefined => {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
};

const parseSessionResultRow = (row: {
  readonly execution_id: string;
  readonly source_ref: string | null;
  readonly payload_json: string;
  readonly created_at: string | null;
}): ParsedSessionResult | null => {
  try {
    const parsed = recordValue(JSON.parse(row.payload_json));
    if (parsed === null) return null;
    if (parsed._tag !== "ToolResult" && parsed._tag !== "ControlResult") {
      return null;
    }
    const callRef =
      typeof parsed.callRef === "string" && parsed.callRef.length > 0
        ? parsed.callRef
        : undefined;
    const outputText =
      typeof parsed.outputText === "string" ? parsed.outputText : undefined;
    const status =
      typeof parsed.status === "string" ? parsed.status : undefined;
    const canonicalRefs = Array.isArray(parsed.canonicalRefs)
      ? parsed.canonicalRefs.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : undefined;
    return {
      executionId: row.execution_id,
      ...(callRef === undefined ? {} : { callRef }),
      sourceRef: row.source_ref,
      ...(outputText === undefined ? {} : { outputText }),
      ...(status === undefined ? {} : { status }),
      ...(canonicalRefs === undefined ? {} : { canonicalRefs }),
      createdAt: row.created_at,
    };
  } catch {
    return null;
  }
};

export const loadConversationTurnTraces = (
  sql: SqlClient,
  executionIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const uniqueIds = [
      ...new Set(executionIds.filter((id) => id.trim().length > 0)),
    ];
    if (uniqueIds.length === 0) {
      return new Map<string, ConversationTurnTrace>();
    }

    const { turnRows, actionRows, invocationRows, sessionResultRows } =
      yield* withSerializedSqliteRead(
        sql,
        Effect.gen(function* () {
          const collectedTurns: Array<{
            readonly execution_id: string;
            readonly provider_turn_id: string;
            readonly started_at: string | null;
            readonly settled_at: string | null;
            readonly canonical_event_prefix_json: string | null;
          }> = [];
          const collectedActions: Array<ActionRow> = [];
          const collectedInvocations: Array<InvocationRow> = [];
          const collectedSessionResults: Array<{
            readonly execution_id: string;
            readonly source_ref: string | null;
            readonly payload_json: string;
            readonly created_at: string | null;
          }> = [];

          for (const chunk of chunkSqlParams(uniqueIds)) {
            const placeholders = chunk.map(() => "?").join(",");
            collectedTurns.push(
              ...(yield* sql.unsafe<{
                readonly execution_id: string;
                readonly provider_turn_id: string;
                readonly started_at: string | null;
                readonly settled_at: string | null;
                readonly canonical_event_prefix_json: string | null;
              }>(
                `SELECT
                   pt.execution_id,
                   pt.provider_turn_id,
                   pt.started_at,
                   pt.settled_at,
                   (
                     SELECT pa.canonical_event_prefix_json
                     FROM provider_attempts pa
                     WHERE pa.provider_turn_id = pt.provider_turn_id
                       AND pa.outcome = 'Success'
                     ORDER BY pa.attempt_no DESC
                     LIMIT 1
                   ) AS canonical_event_prefix_json
                 FROM provider_turns pt
                 WHERE pt.execution_id IN (${placeholders})
                 ORDER BY pt.created_at ASC, pt.provider_turn_id ASC`,
                chunk,
              )),
            );
            collectedActions.push(
              ...(yield* sql.unsafe<ActionRow>(
                `SELECT execution_id, call_ref, route_kind, action_kind, state,
                        observation_source_ref, updated_at
                 FROM agent_loop_step_actions
                 WHERE execution_id IN (${placeholders})
                 ORDER BY logical_step_no ASC, repair_attempt DESC, action_index ASC`,
                chunk,
              )),
            );
            collectedInvocations.push(
              ...(yield* sql.unsafe<InvocationRow>(
                `SELECT execution_id, tool_name, arguments_json, intent_at,
                        settled_at, settlement_kind, settlement_json
                 FROM tool_invocations
                 WHERE execution_id IN (${placeholders})
                 ORDER BY intent_at ASC, rowid ASC`,
                chunk,
              )),
            );
            collectedSessionResults.push(
              ...(yield* sql.unsafe<{
                readonly execution_id: string;
                readonly source_ref: string | null;
                readonly payload_json: string;
                readonly created_at: string | null;
              }>(
                `SELECT e.execution_id, se.source_ref, se.payload_json, se.created_at
                 FROM executions e
                 JOIN session_entries se ON se.session_id = e.session_id
                 WHERE e.execution_id IN (${placeholders})
                   AND (se.item_type IN ('ToolResult', 'ControlResult')
                     OR se.entry_kind IN ('ToolResult', 'ControlResult', 'Observation'))
                 ORDER BY se.sequence ASC`,
                chunk,
              )),
            );
          }

          return {
            turnRows: collectedTurns,
            actionRows: collectedActions,
            invocationRows: collectedInvocations,
            sessionResultRows: collectedSessionResults,
          };
        }),
      );

    const actionByCall = new Map<string, ActionRow>();
    for (const action of actionRows) {
      const key = `${action.execution_id}:${action.call_ref}`;
      if (!actionByCall.has(key)) {
        actionByCall.set(key, action);
      }
    }

    const sessionResultBySourceRef = new Map<string, ParsedSessionResult>();
    const sessionResultByExecCall = new Map<string, ParsedSessionResult>();
    const referencedProposalIds = new Set<string>();
    for (const rawRow of sessionResultRows) {
      const parsed = parseSessionResultRow(rawRow);
      if (parsed === null) continue;
      if (parsed.sourceRef !== null && parsed.sourceRef.length > 0) {
        sessionResultBySourceRef.set(parsed.sourceRef, parsed);
      }
      if (parsed.callRef !== undefined) {
        sessionResultByExecCall.set(
          `${parsed.executionId}:${parsed.callRef}`,
          parsed,
        );
      }
      const proposalId = extractProposalIdFromControlOutput(
        parsed.canonicalRefs,
        parsed.outputText,
      );
      if (proposalId !== undefined) {
        referencedProposalIds.add(proposalId);
      }
    }

    const proposalMetaById = new Map<string, ProposalMetadata>();
    if (referencedProposalIds.size > 0) {
      const proposalRows = yield* withSerializedSqliteRead(
        sql,
        Effect.gen(function* () {
          const collected: Array<{
            readonly proposal_id: string;
            readonly state: string;
            readonly expected_child_workspace_id: string | null;
            readonly actual_child_workspace_id: string | null;
          }> = [];
          for (const chunk of chunkSqlParams([...referencedProposalIds])) {
            const placeholders = chunk.map(() => "?").join(",");
            collected.push(
              ...(yield* sql.unsafe<{
                readonly proposal_id: string;
                readonly state: string;
                readonly expected_child_workspace_id: string | null;
                readonly actual_child_workspace_id: string | null;
              }>(
                `SELECT fp.proposal_id,
                        fp.state,
                        ff.expected_child_workspace_id,
                        w.workspace_id AS actual_child_workspace_id
                   FROM formation_proposals fp
                   LEFT JOIN formation_fulfillments ff
                     ON ff.proposal_id = fp.proposal_id
                    AND ff.proposal_revision = fp.revision
                   LEFT JOIN workspaces w
                     ON w.workspace_id = ff.expected_child_workspace_id
                  WHERE fp.proposal_id IN (${placeholders})`,
                chunk,
              )),
            );
          }
          return collected;
        }),
      );
      for (const row of proposalRows) {
        const childWorkspaceId =
          row.actual_child_workspace_id ??
          (row.state === "Approved" && row.expected_child_workspace_id !== null
            ? row.expected_child_workspace_id
            : undefined);
        proposalMetaById.set(row.proposal_id, {
          proposalId: row.proposal_id,
          proposalState: row.state,
          ...(childWorkspaceId === undefined ? {} : { childWorkspaceId }),
        });
      }
    }

    const invocationsByExec = new Map<
      string,
      Array<InvocationRow & { used?: boolean }>
    >();
    for (const inv of invocationRows) {
      let bucket = invocationsByExec.get(inv.execution_id);
      if (bucket === undefined) {
        bucket = [];
        invocationsByExec.set(inv.execution_id, bucket);
      }
      bucket.push({ ...inv });
    }

    const accByExec = new Map<
      string,
      {
        hasReasoning: boolean;
        reasoningChunks: string[];
        reasoningDurationMs: number;
        reasoningTokens: number;
        toolCalls: ConversationToolCallTrace[];
        steps: ConversationTurnTraceStep[];
        stepsReasoningBudgetRemaining: number;
        seenCallIds: Set<string>;
      }
    >();

    const ensureAcc = (executionId: string) => {
      let acc = accByExec.get(executionId);
      if (acc === undefined) {
        acc = {
          hasReasoning: false,
          reasoningChunks: [],
          reasoningDurationMs: 0,
          reasoningTokens: 0,
          toolCalls: [],
          steps: [],
          stepsReasoningBudgetRemaining: MAX_REASONING_CHARS,
          seenCallIds: new Set<string>(),
        };
        accByExec.set(executionId, acc);
      }
      return acc;
    };

    for (const turn of turnRows) {
      if (
        typeof turn.canonical_event_prefix_json !== "string" ||
        turn.canonical_event_prefix_json.length === 0
      ) {
        continue;
      }
      let events: ReadonlyArray<unknown>;
      try {
        const parsed = JSON.parse(turn.canonical_event_prefix_json) as unknown;
        if (!Array.isArray(parsed)) continue;
        events = parsed;
      } catch {
        continue;
      }

      const acc = ensureAcc(turn.execution_id);
      let rawPendingReasoning = "";
      let turnHasReasoning = false;
      let prevActionEndMs =
        parseTimestampMs(turn.settled_at) ?? parseTimestampMs(turn.started_at);

      const flushPendingReasoning = (): void => {
        if (rawPendingReasoning.length === 0) return;
        const extracted = extractReadableReasoningChunk(rawPendingReasoning);
        rawPendingReasoning = "";
        if (extracted.hasReasoning) {
          turnHasReasoning = true;
        }
        const trimmedText = extracted.text.trim();
        if (trimmedText.length === 0) return;
        acc.reasoningChunks.push(trimmedText);
        if (acc.stepsReasoningBudgetRemaining > 0) {
          const stepText =
            trimmedText.length > acc.stepsReasoningBudgetRemaining
              ? `${trimmedText.slice(0, Math.max(1, acc.stepsReasoningBudgetRemaining - 1))}…`
              : trimmedText;
          acc.stepsReasoningBudgetRemaining = Math.max(
            0,
            acc.stepsReasoningBudgetRemaining - stepText.length,
          );
          acc.steps.push({ kind: "thinking", text: stepText });
        }
      };

      for (const rawEvent of events) {
        const ev = recordValue(rawEvent);
        if (ev === null) continue;
        if (ev._tag === "ReasoningDelta" && typeof ev.text === "string") {
          rawPendingReasoning += ev.text;
        } else if (ev._tag === "UsageReported") {
          if (
            typeof ev.reasoningTokens === "number" &&
            Number.isFinite(ev.reasoningTokens) &&
            ev.reasoningTokens > 0
          ) {
            acc.reasoningTokens += ev.reasoningTokens;
            turnHasReasoning = true;
          }
        } else if (
          ev._tag === "ToolCallProposed" &&
          typeof ev.callRef === "string" &&
          typeof ev.toolName === "string"
        ) {
          if (acc.seenCallIds.has(ev.callRef)) continue;
          acc.seenCallIds.add(ev.callRef);
          flushPendingReasoning();

          const argsJson =
            typeof ev.argumentsJson === "string" ? ev.argumentsJson : "{}";
          const invBucket = invocationsByExec.get(turn.execution_id) ?? [];
          const matchedInv =
            invBucket.find(
              (candidate) =>
                candidate.used !== true &&
                candidate.tool_name === ev.toolName &&
                candidate.arguments_json === argsJson,
            ) ??
            invBucket.find(
              (candidate) =>
                candidate.used !== true && candidate.tool_name === ev.toolName,
            );
          if (matchedInv !== undefined) {
            matchedInv.used = true;
          }

          const actionRow = actionByCall.get(
            `${turn.execution_id}:${ev.callRef}`,
          );
          const sessionResult =
            (actionRow?.observation_source_ref !== null &&
            actionRow?.observation_source_ref !== undefined
              ? sessionResultBySourceRef.get(actionRow.observation_source_ref)
              : undefined) ??
            sessionResultByExecCall.get(`${turn.execution_id}:${ev.callRef}`);

          const status = statusFromSettlement(
            matchedInv?.settlement_kind,
            actionRow?.state,
            sessionResult?.status,
          );

          let durationMs: number | undefined;
          const invStartMs = parseTimestampMs(matchedInv?.intent_at);
          const invEndMs = parseTimestampMs(matchedInv?.settled_at);
          if (
            invStartMs !== undefined &&
            invEndMs !== undefined &&
            invEndMs >= invStartMs
          ) {
            durationMs = invEndMs - invStartMs;
            prevActionEndMs =
              prevActionEndMs === undefined
                ? invEndMs
                : Math.max(prevActionEndMs, invEndMs);
          } else {
            const actionEndMs =
              parseTimestampMs(actionRow?.updated_at) ??
              parseTimestampMs(sessionResult?.createdAt);
            if (actionEndMs !== undefined && prevActionEndMs !== undefined) {
              durationMs = Math.max(0, actionEndMs - prevActionEndMs);
              prevActionEndMs = Math.max(prevActionEndMs, actionEndMs);
            }
          }

          const filePath = extractToolFilePath(ev.toolName, argsJson);
          const summary = summarizeToolArguments(argsJson, ev.toolName);
          const argumentsPreview = formatToolArgumentsPreview(argsJson);
          const { resultPreview, exitCode } =
            extractToolResultPreviewAndExitCode(
              ev.toolName,
              sessionResult?.outputText,
              matchedInv?.settlement_json,
            );

          let proposalDetails: ConversationToolCallTrace["proposalDetails"];
          if (isProposeWorkspaceTool(ev.toolName)) {
            const proposalId = extractProposalIdFromControlOutput(
              sessionResult?.canonicalRefs,
              sessionResult?.outputText,
            );
            const createdWorkspaceId =
              extractCreatedWorkspaceIdFromControlOutput(
                sessionResult?.canonicalRefs,
                sessionResult?.outputText,
              );
            const meta =
              proposalId !== undefined
                ? proposalMetaById.get(proposalId)
                : undefined;
            proposalDetails = extractProposalDetails(ev.toolName, argsJson, {
              proposalId: meta?.proposalId ?? proposalId,
              proposalState: meta?.proposalState,
              childWorkspaceId: meta?.childWorkspaceId ?? createdWorkspaceId,
              createdWorkspaceId,
            });
          }

          const toolIndex = acc.toolCalls.length;
          acc.toolCalls.push({
            callId: ev.callRef,
            toolName: ev.toolName,
            status,
            ...(summary === undefined ? {} : { summary }),
            ...(argumentsPreview === undefined ? {} : { argumentsPreview }),
            ...(durationMs === undefined ? {} : { durationMs }),
            ...(resultPreview === undefined ? {} : { resultPreview }),
            ...(filePath === undefined ? {} : { filePath }),
            ...(exitCode === undefined ? {} : { exitCode }),
            ...(proposalDetails === undefined ? {} : { proposalDetails }),
          });
          acc.steps.push({ kind: "tool", toolIndex });
        }
      }

      flushPendingReasoning();

      if (turnHasReasoning) {
        acc.hasReasoning = true;
        if (turn.started_at !== null && turn.settled_at !== null) {
          const elapsed =
            Date.parse(turn.settled_at) - Date.parse(turn.started_at);
          if (Number.isFinite(elapsed) && elapsed > 0) {
            acc.reasoningDurationMs += elapsed;
          }
        }
      }
    }

    const result = new Map<string, ConversationTurnTrace>();
    for (const [executionId, acc] of accByExec.entries()) {
      if (!acc.hasReasoning && acc.toolCalls.length === 0) {
        continue;
      }
      const joinedReasoning = acc.reasoningChunks.join("\n\n").trim();
      const boundedReasoning =
        joinedReasoning.length === 0
          ? undefined
          : joinedReasoning.length > MAX_REASONING_CHARS
            ? `${joinedReasoning.slice(0, MAX_REASONING_CHARS - 1)}…`
            : joinedReasoning;
      result.set(executionId, {
        hasReasoning: acc.hasReasoning,
        ...(boundedReasoning === undefined
          ? {}
          : { reasoningText: boundedReasoning }),
        ...(acc.reasoningDurationMs > 0
          ? { reasoningDurationMs: acc.reasoningDurationMs }
          : {}),
        ...(acc.reasoningTokens > 0
          ? { reasoningTokens: acc.reasoningTokens }
          : {}),
        toolCalls: acc.toolCalls,
        ...(acc.steps.length > 0 ? { steps: acc.steps } : {}),
      });
    }

    return result;
  });
