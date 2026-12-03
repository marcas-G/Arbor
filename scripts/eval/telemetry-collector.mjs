import { DatabaseSync } from "node:sqlite";

const EDIT_TOOLS = new Set(["edit", "multi_edit", "patch"]);
const WRITE_TOOLS = new Set(["edit", "multi_edit", "patch", "write"]);
const SEARCH_TOOLS = new Set(["read", "grep", "glob", "list", "search"]);

const safeJsonParse = (raw) => {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/**
 * Read-only SQLite telemetry extractor for a single isolated Arbor evaluation DB.
 */
export const collectSqliteTelemetry = (databaseFile) => {
  const db = new DatabaseSync(databaseFile, { open: true, readOnly: true });
  try {
    const works = db
      .prepare(
        "SELECT work_id, workspace_id, lifecycle, revision, created_at, updated_at FROM works",
      )
      .all();

    const executions = db
      .prepare(
        "SELECT execution_id, workspace_id, binding_kind, episode_kind, settlement_kind, settlement_json, admitted_at, settled_at FROM executions ORDER BY admitted_at ASC",
      )
      .all();

    const turns = db
      .prepare(
        "SELECT provider_turn_id, execution_id, model_ref, finish_reason, usage_json, started_at, settled_at FROM provider_turns ORDER BY started_at ASC",
      )
      .all();

    const invocations = db
      .prepare(
        "SELECT invocation_id, execution_id, workspace_id, tool_name, side_effect_semantics, settlement_kind, settlement_json, intent_at, settled_at FROM tool_invocations ORDER BY intent_at ASC",
      )
      .all();

    const verifications = db
      .prepare(
        "SELECT verification_id, work_id, state, verdict, conclusion_reason, summary_ref, criteria_results, snapshot_status FROM verifications",
      )
      .all();

    const evidence = db
      .prepare(
        "SELECT evidence_id, verification_id, criterion_id, kind, tool_invocation_id, observation_ref, call_ref FROM verification_evidence",
      )
      .all();

    const workspaces = db
      .prepare(
        "SELECT workspace_id, parent_workspace_id, name, lifecycle FROM workspaces",
      )
      .all();

    const messages = db
      .prepare(
        "SELECT message_id, sender_workspace_id, recipient_workspace_id, kind, sent_at FROM messages",
      )
      .all();

    const sandboxUnavailableFacts = db
      .prepare(
        "SELECT attention_fact_id, workspace_id, execution_id, failure_code, provider_id, provider_version, first_detected_at FROM sandbox_provider_unavailable_facts",
      )
      .all();

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let reasoningTokens = 0;
    const finishReasons = {};

    for (const turn of turns) {
      const reason = turn.finish_reason ?? "unsettled";
      finishReasons[reason] = (finishReasons[reason] ?? 0) + 1;
      const usage = safeJsonParse(turn.usage_json);
      if (usage && typeof usage === "object") {
        inputTokens += Number(usage.inputTokens ?? usage.input_tokens ?? 0);
        outputTokens += Number(usage.outputTokens ?? usage.output_tokens ?? 0);
        cacheReadTokens += Number(
          usage.cacheReadTokens ?? usage.cache_read_tokens ?? 0,
        );
        cacheWriteTokens += Number(
          usage.cacheWriteTokens ?? usage.cache_write_tokens ?? 0,
        );
        reasoningTokens += Number(
          usage.reasoningTokens ?? usage.reasoning_tokens ?? 0,
        );
      }
    }

    const toolCounts = {};
    const toolFailures = {};
    let editTotal = 0;
    let editFailed = 0;
    let writeTotal = 0;
    let searchTotal = 0;
    let deniedTotal = 0;
    let unknownTotal = 0;

    for (const inv of invocations) {
      const name = inv.tool_name;
      toolCounts[name] = (toolCounts[name] ?? 0) + 1;
      const failed = inv.settlement_kind !== "Success";
      if (failed) {
        toolFailures[name] = (toolFailures[name] ?? 0) + 1;
      }
      if (inv.settlement_kind === "Denied") deniedTotal += 1;
      if (inv.settlement_kind === "OutcomeUnknown") unknownTotal += 1;
      if (EDIT_TOOLS.has(name)) {
        editTotal += 1;
        if (failed) editFailed += 1;
      }
      if (WRITE_TOOLS.has(name)) writeTotal += 1;
      if (SEARCH_TOOLS.has(name)) searchTotal += 1;
    }

    let controlDecodeFailureCount = 0;
    const settlementSummaries = executions.map((exe) => {
      const parsed = safeJsonParse(exe.settlement_json);
      const raw = exe.settlement_json ?? "";
      if (
        raw.includes("ControlToolDecodeFailed") ||
        raw.includes("UnknownControlTool")
      ) {
        controlDecodeFailureCount += 1;
      }
      return {
        executionId: exe.execution_id,
        workspaceId: exe.workspace_id,
        bindingKind: exe.binding_kind,
        episodeKind: exe.episode_kind,
        settlementKind: exe.settlement_kind,
        reason: parsed?.reason ?? parsed?.kind ?? parsed?.code ?? null,
      };
    });

    const editMisfireRate =
      editTotal > 0 ? Number((editFailed / editTotal).toFixed(4)) : 0;
    const searchToEditRatio = Number(
      (searchTotal / Math.max(1, writeTotal)).toFixed(2),
    );

    return {
      workCount: works.length,
      executionCount: executions.length,
      turnCount: turns.length,
      controlDecodeFailureCount,
      tokens: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
      },
      finishReasons,
      tools: {
        totalInvocations: invocations.length,
        byTool: toolCounts,
        failuresByTool: toolFailures,
        editTotal,
        editFailed,
        editMisfireRate,
        searchTotal,
        writeTotal,
        searchToEditRatio,
        deniedTotal,
        unknownTotal,
      },
      settlements: settlementSummaries,
      verifications: verifications.map((v) => ({
        verificationId: v.verification_id,
        state: v.state,
        verdict: v.verdict,
        conclusionReason: v.conclusion_reason,
        hasSummaryRef: Boolean(v.summary_ref),
        snapshotStatus: v.snapshot_status,
        criteriaResults: safeJsonParse(v.criteria_results),
      })),
      verificationEvidence: {
        total: evidence.length,
        toolBoundCount: evidence.filter((e) => Boolean(e.tool_invocation_id))
          .length,
        observationBoundCount: evidence.filter((e) =>
          Boolean(e.observation_ref),
        ).length,
      },
      workspaceCount: workspaces.length,
      messageCount: messages.length,
      sandboxUnavailableFacts,
    };
  } finally {
    db.close();
  }
};
