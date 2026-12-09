import type {
  ConversationToolCallTrace,
  ConversationTurnTrace,
} from "@arbor/api-contracts";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { chunkSqlParams, recordValue } from "./types-and-helpers.js";

const MAX_REASONING_CHARS = 8_000;
const MAX_SUMMARY_CHARS = 88;
const MAX_ARGS_PREVIEW_CHARS = 1_200;

const SUMMARY_PRIORITY_KEYS = [
  "path",
  "filePath",
  "file_path",
  "target_file",
  "command",
  "cmd",
  "CommandLine",
  "pattern",
  "query",
  "objective",
  "title",
  "role",
  "url",
  "name",
  "workId",
  "workspaceId",
] as const;

const redactSecrets = (input: string): string =>
  input
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/gu, "sk-[REDACTED]");

export const extractReadableReasoningChunk = (
  raw: string,
): { readonly hasReasoning: boolean; readonly text: string } => {
  if (raw.length === 0) {
    return { hasReasoning: false, text: "" };
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    const lines = trimmed
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length > 0) {
      let allStructured = true;
      let hasReasoning = false;
      const parts: string[] = [];
      for (const line of lines) {
        try {
          const obj = recordValue(JSON.parse(line));
          if (obj === null) {
            allStructured = false;
            break;
          }
          if (obj.type === "thinking" || obj.type === "unsigned_thinking") {
            hasReasoning = true;
            if (typeof obj.thinking === "string" && obj.thinking.length > 0) {
              parts.push(obj.thinking);
            }
          } else if (obj.type === "redacted_thinking") {
            hasReasoning = true;
          } else if (obj.thought === true) {
            hasReasoning = true;
            if (typeof obj.text === "string" && obj.text.length > 0) {
              parts.push(obj.text);
            }
          } else if (obj.type === "reasoning") {
            hasReasoning = true;
            for (const list of [obj.summary, obj.content]) {
              if (!Array.isArray(list)) continue;
              for (const item of list) {
                if (typeof item === "string" && item.length > 0) {
                  parts.push(item);
                } else {
                  const rec = recordValue(item);
                  if (typeof rec?.text === "string" && rec.text.length > 0) {
                    parts.push(rec.text);
                  }
                }
              }
            }
          } else if ("callSignature" in obj) {
            // Signature-only metadata for tool call replay; not human reasoning.
          } else {
            allStructured = false;
            break;
          }
        } catch {
          allStructured = false;
          break;
        }
      }
      if (allStructured) {
        return {
          hasReasoning,
          text: redactSecrets(parts.join("\n\n")),
        };
      }
    }
  }
  return {
    hasReasoning: true,
    text: redactSecrets(raw),
  };
};

export const summarizeToolArguments = (
  argumentsJson: string,
): string | undefined => {
  if (argumentsJson.trim().length === 0) return undefined;
  try {
    const parsed = recordValue(JSON.parse(argumentsJson));
    if (parsed === null) return undefined;
    for (const key of SUMMARY_PRIORITY_KEYS) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim().length > 0) {
        const clean = redactSecrets(val.replace(/\s+/gu, " ").trim());
        return clean.length > MAX_SUMMARY_CHARS
          ? `${clean.slice(0, MAX_SUMMARY_CHARS - 1)}…`
          : clean;
      }
    }
    const keys = Object.keys(parsed);
    if (keys.length === 0) return undefined;
    const firstKey = keys[0];
    if (firstKey === undefined) return undefined;
    const firstVal = parsed[firstKey];
    if (
      typeof firstVal === "string" ||
      typeof firstVal === "number" ||
      typeof firstVal === "boolean"
    ) {
      const raw = redactSecrets(`${firstKey}: ${String(firstVal)}`);
      return raw.length > MAX_SUMMARY_CHARS
        ? `${raw.slice(0, MAX_SUMMARY_CHARS - 1)}…`
        : raw;
    }
    return undefined;
  } catch {
    return undefined;
  }
};

export const formatToolArgumentsPreview = (
  argumentsJson: string,
): string | undefined => {
  const trimmed = argumentsJson.trim();
  if (trimmed.length === 0 || trimmed === "{}") return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length === 0
    ) {
      return undefined;
    }
    const pretty = redactSecrets(JSON.stringify(parsed, null, 2));
    return pretty.length > MAX_ARGS_PREVIEW_CHARS
      ? `${pretty.slice(0, MAX_ARGS_PREVIEW_CHARS - 1)}…`
      : pretty;
  } catch {
    const safe = redactSecrets(trimmed);
    return safe.length > MAX_ARGS_PREVIEW_CHARS
      ? `${safe.slice(0, MAX_ARGS_PREVIEW_CHARS - 1)}…`
      : safe;
  }
};

const statusFromSettlement = (
  settlementKind: string | null | undefined,
  actionState: string | null | undefined,
): "running" | "done" | "error" => {
  if (
    settlementKind === "Failed" ||
    settlementKind === "Denied" ||
    actionState === "Denied" ||
    actionState === "Failed"
  ) {
    return "error";
  }
  if (
    settlementKind !== null &&
    settlementKind !== undefined &&
    settlementKind.length > 0
  ) {
    return "done";
  }
  if (actionState === "Proposed" || actionState === "Admitted") {
    return "running";
  }
  return "done";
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

    const { turnRows, actionRows, invocationRows } =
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
          const collectedActions: Array<{
            readonly execution_id: string;
            readonly call_ref: string;
            readonly action_kind: string;
            readonly state: string;
          }> = [];
          const collectedInvocations: Array<{
            readonly execution_id: string;
            readonly tool_name: string;
            readonly arguments_json: string;
            readonly intent_at: string | null;
            readonly settled_at: string | null;
            readonly settlement_kind: string | null;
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
              ...(yield* sql.unsafe<{
                readonly execution_id: string;
                readonly call_ref: string;
                readonly action_kind: string;
                readonly state: string;
              }>(
                `SELECT execution_id, call_ref, action_kind, state
                 FROM agent_loop_step_actions
                 WHERE execution_id IN (${placeholders})
                 ORDER BY logical_step_no ASC, repair_attempt DESC, action_index ASC`,
                chunk,
              )),
            );
            collectedInvocations.push(
              ...(yield* sql.unsafe<{
                readonly execution_id: string;
                readonly tool_name: string;
                readonly arguments_json: string;
                readonly intent_at: string | null;
                readonly settled_at: string | null;
                readonly settlement_kind: string | null;
              }>(
                `SELECT execution_id, tool_name, arguments_json, intent_at, settled_at, settlement_kind
                 FROM tool_invocations
                 WHERE execution_id IN (${placeholders})
                 ORDER BY intent_at ASC, rowid ASC`,
                chunk,
              )),
            );
          }

          return {
            turnRows: collectedTurns,
            actionRows: collectedActions,
            invocationRows: collectedInvocations,
          };
        }),
      );

    const actionStateByCall = new Map<string, string>();
    for (const action of actionRows) {
      const key = `${action.execution_id}:${action.call_ref}`;
      if (!actionStateByCall.has(key)) {
        actionStateByCall.set(key, action.state);
      }
    }

    const invocationsByExec = new Map<
      string,
      Array<(typeof invocationRows)[number] & { used?: boolean }>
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
      let rawTurnReasoning = "";
      let turnHasReasoning = false;

      for (const rawEvent of events) {
        const ev = recordValue(rawEvent);
        if (ev === null) continue;
        if (ev._tag === "ReasoningDelta" && typeof ev.text === "string") {
          rawTurnReasoning += ev.text;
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
          const actionState = actionStateByCall.get(
            `${turn.execution_id}:${ev.callRef}`,
          );
          const status = statusFromSettlement(
            matchedInv?.settlement_kind,
            actionState,
          );
          let durationMs: number | undefined;
          if (
            matchedInv?.intent_at !== null &&
            matchedInv?.intent_at !== undefined &&
            matchedInv?.settled_at !== null &&
            matchedInv?.settled_at !== undefined
          ) {
            const diff =
              Date.parse(matchedInv.settled_at) -
              Date.parse(matchedInv.intent_at);
            if (Number.isFinite(diff) && diff >= 0) {
              durationMs = diff;
            }
          }
          const summary = summarizeToolArguments(argsJson);
          const argumentsPreview = formatToolArgumentsPreview(argsJson);
          acc.toolCalls.push({
            callId: ev.callRef,
            toolName: ev.toolName,
            status,
            ...(summary === undefined ? {} : { summary }),
            ...(argumentsPreview === undefined ? {} : { argumentsPreview }),
            ...(durationMs === undefined ? {} : { durationMs }),
          });
        }
      }

      if (rawTurnReasoning.length > 0) {
        const extracted = extractReadableReasoningChunk(rawTurnReasoning);
        if (extracted.hasReasoning) {
          turnHasReasoning = true;
        }
        if (extracted.text.trim().length > 0) {
          acc.reasoningChunks.push(extracted.text.trim());
        }
      }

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
      });
    }

    return result;
  });
