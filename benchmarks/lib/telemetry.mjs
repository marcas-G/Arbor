import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * Mirror of packages/model-context/src/pricing-and-budget.ts (2026-12-v1)
 * so benchmark telemetry can compute consistent USD cost estimates even before
 * TypeScript dist artifacts are compiled or for external baseline agents.
 */
export const BENCHMARK_PRICING_SHEET_VERSION = "2026-12-v1";

const PRICING_SHEET = [
  {
    pattern: "claude-opus-4",
    in1m: 15,
    out1m: 75,
    cacheRead1m: 1.5,
    cacheWrite1m: 18.75,
  },
  {
    pattern: "claude-sonnet-4",
    in1m: 3,
    out1m: 15,
    cacheRead1m: 0.3,
    cacheWrite1m: 3.75,
  },
  {
    pattern: "claude-3-7-sonnet",
    in1m: 3,
    out1m: 15,
    cacheRead1m: 0.3,
    cacheWrite1m: 3.75,
  },
  {
    pattern: "claude-3-5-sonnet",
    in1m: 3,
    out1m: 15,
    cacheRead1m: 0.3,
    cacheWrite1m: 3.75,
  },
  {
    pattern: "claude-haiku-4",
    in1m: 1,
    out1m: 5,
    cacheRead1m: 0.1,
    cacheWrite1m: 1.25,
  },
  {
    pattern: "claude-3-5-haiku",
    in1m: 0.8,
    out1m: 4,
    cacheRead1m: 0.08,
    cacheWrite1m: 1,
  },
  {
    pattern: "gpt-5",
    in1m: 2.5,
    out1m: 10,
    cacheRead1m: 0.25,
    cacheWrite1m: 2.5,
  },
  {
    pattern: "gpt-4o-mini",
    in1m: 0.15,
    out1m: 0.6,
    cacheRead1m: 0.075,
    cacheWrite1m: 0.15,
  },
  {
    pattern: "gpt-4o",
    in1m: 2.5,
    out1m: 10,
    cacheRead1m: 1.25,
    cacheWrite1m: 2.5,
  },
  {
    pattern: "gpt-4.1",
    in1m: 2,
    out1m: 8,
    cacheRead1m: 0.5,
    cacheWrite1m: 2,
  },
  {
    pattern: "o4-mini",
    in1m: 1.1,
    out1m: 4.4,
    cacheRead1m: 0.275,
    cacheWrite1m: 1.1,
  },
  {
    pattern: "o3-mini",
    in1m: 1.1,
    out1m: 4.4,
    cacheRead1m: 0.55,
    cacheWrite1m: 1.1,
  },
  { pattern: "o3", in1m: 2, out1m: 8, cacheRead1m: 0.5, cacheWrite1m: 2 },
  { pattern: "o1", in1m: 15, out1m: 60, cacheRead1m: 7.5, cacheWrite1m: 15 },
  {
    pattern: "gemini-2.5-pro",
    in1m: 1.25,
    out1m: 10,
    cacheRead1m: 0.31,
    cacheWrite1m: 1.25,
  },
  {
    pattern: "gemini-2.5-flash",
    in1m: 0.15,
    out1m: 0.6,
    cacheRead1m: 0.0375,
    cacheWrite1m: 0.15,
  },
  {
    pattern: "gemini-2.0-flash",
    in1m: 0.1,
    out1m: 0.4,
    cacheRead1m: 0.025,
    cacheWrite1m: 0.1,
  },
  {
    pattern: "deepseek-reasoner",
    in1m: 0.55,
    out1m: 2.19,
    cacheRead1m: 0.14,
    cacheWrite1m: 0.55,
  },
  {
    pattern: "deepseek-chat",
    in1m: 0.27,
    out1m: 1.1,
    cacheRead1m: 0.07,
    cacheWrite1m: 0.27,
  },
  {
    pattern: "qwen",
    in1m: 0.4,
    out1m: 1.2,
    cacheRead1m: 0.1,
    cacheWrite1m: 0.4,
  },
];

const num = (value) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;

export const estimateCostUsd = (modelName, usage) => {
  const inputTokens = num(usage?.inputTokens);
  const outputTokens = num(usage?.outputTokens);
  const reasoningTokens = num(usage?.reasoningTokens);
  const cacheReadTokens = num(usage?.cacheReadTokens);
  const cacheWriteTokens = num(usage?.cacheWriteTokens);
  const billedOutput = outputTokens + reasoningTokens;
  const lower = String(modelName ?? "").toLowerCase();
  const entry = PRICING_SHEET.find((item) => lower.includes(item.pattern));
  if (!entry) {
    return {
      known: false,
      estimatedUsd: 0,
      cacheSavingsUsd: 0,
      pricingVersion: BENCHMARK_PRICING_SHEET_VERSION,
    };
  }
  const estimatedUsd =
    (inputTokens * entry.in1m +
      billedOutput * entry.out1m +
      cacheReadTokens * entry.cacheRead1m +
      cacheWriteTokens * entry.cacheWrite1m) /
    1_000_000;
  const cacheSavingsUsd =
    (cacheReadTokens * Math.max(0, entry.in1m - entry.cacheRead1m)) / 1_000_000;
  return {
    known: true,
    estimatedUsd: Number(estimatedUsd.toFixed(6)),
    cacheSavingsUsd: Number(cacheSavingsUsd.toFixed(6)),
    pricingVersion: BENCHMARK_PRICING_SHEET_VERSION,
  };
};

const safeJsonParse = (raw) => {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const safeQueryAll = (db, sql, params = []) => {
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  }
};

const extractUsageFromObject = (obj) => {
  if (!obj || typeof obj !== "object") return null;
  const inputTokens = num(obj.inputTokens ?? obj.input_tokens);
  const outputTokens = num(obj.outputTokens ?? obj.output_tokens);
  const cacheReadTokens = num(obj.cacheReadTokens ?? obj.cache_read_tokens);
  const cacheWriteTokens = num(obj.cacheWriteTokens ?? obj.cache_write_tokens);
  const reasoningTokens = num(obj.reasoningTokens ?? obj.reasoning_tokens);
  const total =
    inputTokens +
    outputTokens +
    cacheReadTokens +
    cacheWriteTokens +
    reasoningTokens;
  if (total === 0) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
  };
};

const extractUsageFromEvents = (eventsJson) => {
  const events = safeJsonParse(eventsJson);
  if (!Array.isArray(events)) return null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let found = false;
  for (const ev of events) {
    if (ev && typeof ev === "object" && ev._tag === "UsageReported") {
      found = true;
      inputTokens += num(ev.inputTokens);
      outputTokens += num(ev.outputTokens);
      cacheReadTokens += num(ev.cacheReadTokens);
      cacheWriteTokens += num(ev.cacheWriteTokens);
      reasoningTokens += num(ev.reasoningTokens);
    }
  }
  return found
    ? {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
      }
    : null;
};

/**
 * Extract full read-only Arbor Schema-61 SQLite telemetry for one isolated trial.
 * Works identically for Tier 1 E2E trials and Tier 2 SWE-bench Pro V2 trials.
 */
export const collectArborSqliteTelemetry = (databaseFile, options = {}) => {
  if (!databaseFile || !existsSync(databaseFile)) {
    return null;
  }
  const db = new DatabaseSync(databaseFile, { open: true, readOnly: true });
  try {
    const turns = safeQueryAll(
      db,
      `SELECT provider_turn_id, execution_id, model_ref, finish_reason,
              usage_json, started_at, settled_at
         FROM provider_turns
        ORDER BY started_at ASC`,
    );
    const attempts = safeQueryAll(
      db,
      `SELECT provider_turn_id, attempt_no, outcome, provider_error_kind,
              canonical_event_prefix_json, transport_metadata_json
         FROM provider_attempts
        ORDER BY provider_turn_id, attempt_no`,
    );
    const invocations = safeQueryAll(
      db,
      `SELECT invocation_id, execution_id, workspace_id, tool_name,
              settlement_kind
         FROM tool_invocations`,
    );
    const verifications = safeQueryAll(
      db,
      `SELECT verification_id, work_id, trigger_kind, verification_tier,
              state, verdict, conclusion_reason, changeset_digest
         FROM verifications`,
    );
    const jobs = safeQueryAll(
      db,
      `SELECT message_id, state, verification_id, verification_verdict,
              baseline_changeset_digest, verification_rework_count,
              attention_reason, last_failure_class
         FROM conversation_response_jobs`,
    );
    const convAttempts = safeQueryAll(
      db,
      `SELECT message_id, attempt_no, settlement_kind, failure_class
         FROM conversation_attempts`,
    );
    const workspaces = safeQueryAll(
      db,
      `SELECT workspace_id, parent_workspace_id, lifecycle
         FROM workspaces`,
    );
    const works = safeQueryAll(
      db,
      `SELECT work_id, workspace_id, lifecycle FROM works`,
    );
    const executions = safeQueryAll(
      db,
      `SELECT execution_id, workspace_id, binding_kind, episode_kind,
              settlement_kind, settled_at
         FROM executions`,
    );
    const messages = safeQueryAll(db, `SELECT message_id, kind FROM messages`);
    const warmSessions = safeQueryAll(
      db,
      `SELECT workspace_id, frontier_epoch, warm_epoch, step_count,
              estimated_tokens
         FROM cpu_warm_sessions`,
    );
    const dreamRuns = safeQueryAll(
      db,
      `SELECT dream_run_id, trigger_kind, status, error_detail
         FROM workspace_dream_runs`,
    );
    const workingNotes = safeQueryAll(
      db,
      `SELECT note_key, status FROM cpu_working_notes`,
    );
    const irqs = safeQueryAll(
      db,
      `SELECT irq_id, source_kind, status FROM cpu_irq_queue`,
    );
    const compactionRows = safeQueryAll(
      db,
      `SELECT COUNT(*) AS cnt FROM session_entries
        WHERE item_type = 'CompactionCheckpoint'`,
    );
    const sandboxUnavailableRows = safeQueryAll(
      db,
      `SELECT failure_code FROM sandbox_provider_unavailable_facts`,
    );

    const attemptsByTurn = new Map();
    const providerErrorCounts = {};
    let providerSuccessAttempts = 0;
    let providerFailedAttempts = 0;
    let providerTimedOutAttempts = 0;

    for (const att of attempts) {
      const list = attemptsByTurn.get(att.provider_turn_id) ?? [];
      list.push(att);
      attemptsByTurn.set(att.provider_turn_id, list);
      if (att.outcome === "Success") {
        providerSuccessAttempts += 1;
      } else if (att.outcome === "TimedOut") {
        providerTimedOutAttempts += 1;
        providerErrorCounts.TimedOut = (providerErrorCounts.TimedOut ?? 0) + 1;
      } else if (
        att.outcome === "RetryableFailure" ||
        att.outcome === "TerminalFailure"
      ) {
        providerFailedAttempts += 1;
        const kind = att.provider_error_kind ?? "UnknownFailure";
        providerErrorCounts[kind] = (providerErrorCounts[kind] ?? 0) + 1;
      }
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let reasoningTokens = 0;
    let estimatedUsd = 0;
    let cacheSavingsUsd = 0;
    let costKnown = false;
    const finishReasons = {};

    for (const turn of turns) {
      const reason = turn.finish_reason ?? "unsettled";
      finishReasons[reason] = (finishReasons[reason] ?? 0) + 1;

      const turnAttempts = attemptsByTurn.get(turn.provider_turn_id) ?? [];
      let resolvedUsage = null;
      let wireModel = options.wireModelName ?? turn.model_ref;

      for (const att of turnAttempts) {
        const meta = safeJsonParse(att.transport_metadata_json);
        if (meta && typeof meta === "object") {
          for (const key of ["wireModelName", "model", "responseModel"]) {
            if (typeof meta[key] === "string" && meta[key].trim().length > 0) {
              wireModel = meta[key].trim();
              break;
            }
          }
          const fromMeta = extractUsageFromObject(meta.usage);
          if (fromMeta) {
            resolvedUsage = fromMeta;
          }
        }
        if (!resolvedUsage) {
          resolvedUsage = extractUsageFromEvents(
            att.canonical_event_prefix_json,
          );
        }
      }
      if (!resolvedUsage) {
        resolvedUsage = extractUsageFromObject(safeJsonParse(turn.usage_json));
      }
      if (resolvedUsage) {
        inputTokens += resolvedUsage.inputTokens;
        outputTokens += resolvedUsage.outputTokens;
        cacheReadTokens += resolvedUsage.cacheReadTokens;
        cacheWriteTokens += resolvedUsage.cacheWriteTokens;
        reasoningTokens += resolvedUsage.reasoningTokens;
        const turnCost = estimateCostUsd(wireModel, resolvedUsage);
        if (turnCost.known) {
          costKnown = true;
          estimatedUsd += turnCost.estimatedUsd;
          cacheSavingsUsd += turnCost.cacheSavingsUsd;
        }
      }
    }

    const totalTokens =
      inputTokens +
      outputTokens +
      cacheReadTokens +
      cacheWriteTokens +
      reasoningTokens;
    const promptDenominator = inputTokens + cacheReadTokens + cacheWriteTokens;
    const cacheHitRatePct =
      promptDenominator > 0
        ? Number(((cacheReadTokens / promptDenominator) * 100).toFixed(1))
        : null;

    const toolCallsByName = {};
    let toolFailures = 0;
    let toolDenials = 0;
    for (const inv of invocations) {
      const name = inv.tool_name ?? "unknown";
      toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
      if (inv.settlement_kind === "Failed") toolFailures += 1;
      if (inv.settlement_kind === "Denied") toolDenials += 1;
    }
    const toolCallsTotal = invocations.length;
    const toolFailureRatePct =
      toolCallsTotal > 0
        ? Number(
            (((toolFailures + toolDenials) / toolCallsTotal) * 100).toFixed(1),
          )
        : 0;

    const verificationVerdicts = { Pass: 0, Fail: 0, Unknown: 0, Open: 0 };
    const verificationTriggers = {
      DeliveryGate: 0,
      WorkCompletion: 0,
      HumanManual: 0,
    };
    let verificationOrphaned = 0;
    for (const ver of verifications) {
      if (ver.state === "Open") {
        verificationVerdicts.Open += 1;
      } else if (ver.verdict && ver.verdict in verificationVerdicts) {
        verificationVerdicts[ver.verdict] += 1;
      }
      if (ver.trigger_kind && ver.trigger_kind in verificationTriggers) {
        verificationTriggers[ver.trigger_kind] += 1;
      }
      if (ver.conclusion_reason === "Orphaned") {
        verificationOrphaned += 1;
      }
    }

    const deliveryGateReworks = convAttempts.filter(
      (a) => a.settlement_kind === "DeliveryGateRework",
    ).length;
    const jobReworkCountSum = jobs.reduce(
      (sum, j) => sum + num(j.verification_rework_count),
      0,
    );

    const childWorkspaces = workspaces.filter(
      (ws) => ws.parent_workspace_id !== null,
    );
    const retiredChildren = childWorkspaces.filter(
      (ws) => ws.lifecycle === "Retired",
    );

    const dreamStatusCounts = {
      RUNNING: 0,
      COMPLETED: 0,
      FAILED: 0,
      SKIPPED: 0,
    };
    let dreamCompletedWithStaleError = 0;
    for (const run of dreamRuns) {
      if (run.status in dreamStatusCounts) {
        dreamStatusCounts[run.status] += 1;
      }
      if (
        run.status === "COMPLETED" &&
        typeof run.error_detail === "string" &&
        run.error_detail.length > 0
      ) {
        dreamCompletedWithStaleError += 1;
      }
    }

    const unsettledExecutions = executions.filter(
      (e) => e.settled_at === null,
    ).length;

    return {
      schema: "arbor/benchmark-telemetry/v1",
      usage: {
        turns: turns.length,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        totalTokens,
        cacheHitRatePct,
        estimatedUsd: costKnown ? Number(estimatedUsd.toFixed(6)) : null,
        cacheSavingsUsd: costKnown ? Number(cacheSavingsUsd.toFixed(6)) : null,
        pricingVersion: BENCHMARK_PRICING_SHEET_VERSION,
      },
      provider: {
        attemptsTotal: attempts.length,
        successAttempts: providerSuccessAttempts,
        failedAttempts: providerFailedAttempts,
        timedOutAttempts: providerTimedOutAttempts,
        errorCounts: providerErrorCounts,
        finishReasons,
      },
      tools: {
        totalCalls: toolCallsTotal,
        failures: toolFailures,
        denials: toolDenials,
        failureRatePct: toolFailureRatePct,
        byName: toolCallsByName,
      },
      verification: {
        total: verifications.length,
        verdicts: verificationVerdicts,
        triggers: verificationTriggers,
        orphaned: verificationOrphaned,
        deliveryGateReworks: Math.max(deliveryGateReworks, jobReworkCountSum),
        jobVerdicts: jobs.map((j) => ({
          messageId: j.message_id,
          state: j.state,
          verificationId: j.verification_id ?? null,
          verdict: j.verification_verdict ?? null,
          reworkCount: num(j.verification_rework_count),
          attentionReason: j.attention_reason ?? null,
        })),
      },
      endurance: {
        compactionCheckpoints: Number(compactionRows[0]?.cnt ?? 0),
        warmSessionsCount: warmSessions.length,
        warmMaxStepCount: warmSessions.reduce(
          (m, r) => Math.max(m, num(r.step_count)),
          0,
        ),
        warmMaxEpoch: warmSessions.reduce(
          (m, r) => Math.max(m, num(r.warm_epoch)),
          0,
        ),
        warmPeakEstimatedTokens: warmSessions.reduce(
          (m, r) => Math.max(m, num(r.estimated_tokens)),
          0,
        ),
        dreamRuns: {
          total: dreamRuns.length,
          ...dreamStatusCounts,
          completedWithStaleError: dreamCompletedWithStaleError,
        },
        workingNotesTotal: workingNotes.length,
        workingNotesActive: workingNotes.filter((n) => n.status === "ACTIVE")
          .length,
        pendingIrqsRemaining: irqs.filter((q) => q.status === "PENDING").length,
      },
      multiWorkspace: {
        workspacesTotal: workspaces.length,
        childWorkspacesTotal: childWorkspaces.length,
        retiredChildrenCount: retiredChildren.length,
        worksTotal: works.length,
        completedWorks: works.filter((w) => w.lifecycle === "Completed").length,
        cancelledWorks: works.filter((w) => w.lifecycle === "Cancelled").length,
        w2wMessagesTotal: messages.length,
      },
      hygiene: {
        executionsTotal: executions.length,
        unsettledExecutions,
        sandboxUnavailableFacts: sandboxUnavailableRows.length,
      },
    };
  } finally {
    db.close();
  }
};

/**
 * Deterministic root-cause failure taxonomy shared by Tier 1 E2E and Tier 2
 * SWE-bench Pro V2 trials so A/B diffs reveal *why* scores moved.
 */
export const classifyFailureRootCause = (trial) => {
  const resolved = Boolean(trial.grade?.resolved ?? trial.resolved);
  if (resolved) return "RESOLVED";

  const telemetry = trial.run?.telemetry ?? trial.telemetry ?? null;
  const errorText = String(
    trial.run?.error ?? trial.error ?? trial.grade?.error ?? "",
  );
  const errorCounts = telemetry?.provider?.errorCounts ?? {};
  const attnSources =
    trial.run?.extra?.arborAttentionSources ??
    trial.extra?.arborAttentionSources ??
    [];

  if (
    telemetry?.hygiene?.sandboxUnavailableFacts > 0 ||
    attnSources.includes("SandboxProviderUnavailable") ||
    attnSources.includes("ProcessExecutionUnavailable") ||
    /sandbox not qualified|bwrap/iu.test(errorText)
  ) {
    return "SANDBOX_OR_ENV_BLOCKED";
  }
  if (/daemon crashed|exited prematurely/iu.test(errorText)) {
    return "DAEMON_CRASH";
  }
  if (num(errorCounts.ContextLimitExceeded) > 0) {
    return "CONTEXT_OVERFLOW";
  }
  if (
    num(errorCounts.RequestRejected) > 0 ||
    num(errorCounts.ProtocolViolation) > 0
  ) {
    return "PROVIDER_400_PROTOCOL";
  }
  if (
    num(errorCounts.RateLimited) > 0 ||
    num(errorCounts.ProviderUnavailable) > 0
  ) {
    return "PROVIDER_429_OR_UNAVAILABLE";
  }
  if (trial.run?.timedOut || trial.outcome === "TIMEOUT") {
    return "TIMEOUT";
  }
  if (trial.run?.status === "error" || trial.outcome === "AGENT_ERROR") {
    return "AGENT_ERROR";
  }
  if (trial.grade?.applyStatus === "APPLY_FAILED") {
    return "APPLY_FAILED";
  }
  if (trial.grade?.timedOut) {
    return "GRADE_TIMEOUT";
  }
  if (
    trial.grade?.failedInvariants &&
    trial.grade.failedInvariants.length > 0 &&
    trial.grade.testsPassed === true
  ) {
    return "INVARIANT_VIOLATION";
  }
  if ((trial.patch?.patchBytes ?? trial.patchBytes ?? null) === 0) {
    return "NO_PATCH";
  }
  return "TEST_FAILED";
};
