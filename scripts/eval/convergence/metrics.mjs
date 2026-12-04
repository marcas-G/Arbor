import { DatabaseSync } from "node:sqlite";
import { collectSqliteTelemetry } from "../telemetry-collector.mjs";

const safeJsonParse = (raw) => {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const sumUsageTokens = (turns) => {
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  for (const t of turns) {
    const usage = safeJsonParse(t.usage_json);
    if (!usage || typeof usage !== "object") continue;
    inputTokens += Number(usage.inputTokens ?? usage.input_tokens ?? 0);
    outputTokens += Number(usage.outputTokens ?? usage.output_tokens ?? 0);
    reasoningTokens += Number(
      usage.reasoningTokens ?? usage.reasoning_tokens ?? 0,
    );
  }
  return {
    turns: turns.length,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    reasoningTokens,
  };
};

/**
 * Extended convergence telemetry extracted from an isolated Schema-59 Arbor DB.
 */
export const collectConvergenceTelemetry = (databaseFile, rootWorkspaceId) => {
  const base = collectSqliteTelemetry(databaseFile);
  const db = new DatabaseSync(databaseFile, { open: true, readOnly: true });

  try {
    const works = db
      .prepare(
        "SELECT work_id, workspace_id, lifecycle, revision, objective, created_at, updated_at FROM works ORDER BY created_at ASC",
      )
      .all();

    const blockers = db
      .prepare(
        "SELECT blocker_id, workspace_id, work_id, target_work_revision, failure_fingerprint, state, latest_request_ref, failed_action_refs_json, revision FROM work_blockers",
      )
      .all();

    const acceptances = db
      .prepare(
        "SELECT acceptance_id, work_id, target_work_revision, verification_id, actor, accepted_at FROM work_acceptances ORDER BY accepted_at ASC",
      )
      .all();

    let workWaits = [];
    try {
      workWaits = db
        .prepare(
          "SELECT work_id, wait_mode, conditions_json, registered_at FROM work_waits ORDER BY registered_at ASC",
        )
        .all();
    } catch {
      workWaits = [];
    }

    const inboxRows = db
      .prepare(
        "SELECT workspace_id, entry_key, kind, summary, admitted_at, consumed_at FROM inbox_entries ORDER BY admitted_at ASC",
      )
      .all();

    const domainEvents = db
      .prepare(
        "SELECT event_id, sequence, event_type, aggregate_ref, actor, payload_json, occurred_at FROM domain_events ORDER BY sequence ASC",
      )
      .all();

    const turnsWithExec = db
      .prepare(
        `SELECT pt.provider_turn_id, pt.usage_json, e.workspace_id, e.binding_kind, e.episode_kind
         FROM provider_turns pt
         JOIN executions e ON e.execution_id = pt.execution_id`,
      )
      .all();

    const toolInvocations = db
      .prepare(
        "SELECT invocation_id, execution_id, workspace_id, tool_name, settlement_kind, arguments_json FROM tool_invocations ORDER BY intent_at ASC",
      )
      .all();

    const controlActions = db
      .prepare(
        `SELECT a.execution_id, e.workspace_id, e.episode_kind, a.logical_step_no, a.action_index, a.route_kind, a.action_kind, a.state, a.disposition_json
         FROM agent_loop_step_actions a
         JOIN executions e ON e.execution_id = a.execution_id
         WHERE a.route_kind = 'Control'
         ORDER BY a.updated_at ASC`,
      )
      .all();

    const executionSettlements = db
      .prepare("SELECT execution_id, settlement_json FROM executions")
      .all();
    const settlementByExecId = new Map(
      executionSettlements.map((e) => [
        e.execution_id,
        safeJsonParse(e.settlement_json),
      ]),
    );

    let failedProviderAttempts = [];
    try {
      const attemptRows = db
        .prepare(
          `SELECT pa.provider_turn_id, pt.execution_id, pt.model_ref, pa.attempt_no, pa.outcome, pa.provider_error_kind, pa.retry_reason
           FROM provider_attempts pa
           LEFT JOIN provider_turns pt ON pt.provider_turn_id = pa.provider_turn_id
           WHERE pa.outcome != 'Success'
           ORDER BY pa.started_at ASC`,
        )
        .all();
      failedProviderAttempts = attemptRows.map((r) => ({
        providerTurnId: r.provider_turn_id,
        executionId: r.execution_id ?? null,
        modelRef: r.model_ref ?? null,
        attemptNo: r.attempt_no,
        outcome: r.outcome,
        providerErrorKind: r.provider_error_kind ?? null,
        retryReason: r.retry_reason ?? null,
      }));
    } catch {
      failedProviderAttempts = [];
    }

    const eventCounts = {};
    let outOfScopeRejectionCount = 0;
    const rejectionDetails = [];
    for (const ev of domainEvents) {
      eventCounts[ev.event_type] = (eventCounts[ev.event_type] ?? 0) + 1;
      const payload = safeJsonParse(ev.payload_json);
      const raw = ev.payload_json ?? "";
      if (
        ev.event_type === "CommandRejected" ||
        raw.includes("OutOfScopeChanges") ||
        raw.includes("ScopeViolation")
      ) {
        if (
          raw.includes("OutOfScopeChanges") ||
          raw.includes("ScopeViolation") ||
          raw.includes("AcceptWorkOutcome")
        ) {
          outOfScopeRejectionCount += 1;
          rejectionDetails.push({
            eventType: ev.event_type,
            sequence: ev.sequence,
            summary: payload
              ? JSON.stringify(payload).slice(0, 300)
              : raw.slice(0, 300),
          });
        }
      }
    }

    const isVerifierTurn = (t) =>
      t.binding_kind === "execution_bound" ||
      t.binding_kind === "ExecutionBoundAgentBinding";
    const rootTurns = turnsWithExec.filter(
      (t) => t.workspace_id === rootWorkspaceId && !isVerifierTurn(t),
    );
    const childTurns = turnsWithExec.filter(
      (t) => t.workspace_id !== rootWorkspaceId && !isVerifierTurn(t),
    );
    const verifierTurns = turnsWithExec.filter(isVerifierTurn);

    const rootUsage = sumUsageTokens(rootTurns);
    const childUsage = sumUsageTokens(childTurns);
    const verifierUsage = sumUsageTokens(verifierTurns);

    const blockerSummaries = blockers.map((b) => ({
      blockerId: b.blocker_id,
      workspaceId: b.workspace_id,
      workId: b.work_id,
      targetWorkRevision: b.target_work_revision,
      state: b.state,
      failureFingerprint: b.failure_fingerprint,
      failedActionRefs: safeJsonParse(b.failed_action_refs_json) ?? [],
    }));

    // Detect repeated identical failing tool signatures within the same workspace
    const failedToolFingerprints = new Map();
    let isomorphicToolFailureRepeats = 0;
    for (const inv of toolInvocations) {
      if (inv.settlement_kind === "Success") continue;
      const fp = `${inv.workspace_id}:${inv.tool_name}:${inv.settlement_kind}:${(inv.arguments_json ?? "").slice(0, 120)}`;
      const seen = failedToolFingerprints.get(fp) ?? 0;
      if (seen > 0) isomorphicToolFailureRepeats += 1;
      failedToolFingerprints.set(fp, seen + 1);
    }

    // Detect repeated failing verification criterion sets on the same work_id
    const verificationsByWork = new Map();
    for (const v of base.verifications) {
      const workRow = db
        .prepare(
          "SELECT work_id, target_work_revision FROM verifications WHERE verification_id = ?",
        )
        .get(v.verificationId);
      const wId = workRow?.work_id ?? "unknown";
      const list = verificationsByWork.get(wId) ?? [];
      list.push({
        ...v,
        targetWorkRevision: workRow?.target_work_revision ?? 0,
      });
      verificationsByWork.set(wId, list);
    }

    let worksWithFailThenPass = 0;
    let isomorphicVerificationRepeats = 0;
    let totalVerificationFails = 0;
    let totalVerificationPasses = 0;
    for (const list of verificationsByWork.values()) {
      const hasFail = list.some(
        (v) => v.verdict === "Fail" || v.verdict === "Unknown",
      );
      const hasPass = list.some((v) => v.verdict === "Pass");
      if (hasFail && hasPass) worksWithFailThenPass += 1;
      const failSigs = new Set();
      for (const v of list) {
        if (v.verdict === "Pass") totalVerificationPasses += 1;
        if (v.verdict === "Fail" || v.verdict === "Unknown") {
          totalVerificationFails += 1;
          const failedCriteria = (v.criteriaResults ?? [])
            .filter((c) => c.verdict !== "Pass")
            .map((c) => c.criterionId)
            .sort()
            .join(",");
          if (failedCriteria && failSigs.has(failedCriteria)) {
            isomorphicVerificationRepeats += 1;
          }
          if (failedCriteria) failSigs.add(failedCriteria);
        }
      }
    }

    const childOnlyTokens = childUsage.totalTokens + verifierUsage.totalTokens;
    const upwardCompressionRatio =
      childOnlyTokens > 0
        ? Number((rootUsage.totalTokens / childOnlyTokens).toFixed(3))
        : null;

    return {
      ...base,
      settlements: (base.settlements ?? []).map((s) => {
        const settlement = settlementByExecId.get(s.executionId);
        const failureSummary = settlement?.failure
          ? JSON.stringify(settlement.failure).slice(0, 300)
          : s.settlementKind && s.settlementKind !== "Completed" && settlement
            ? JSON.stringify(settlement).slice(0, 300)
            : null;
        return {
          ...s,
          failureSummary,
        };
      }),
      failedProviderAttempts,
      works: works.map((w) => ({
        workId: w.work_id,
        workspaceId: w.workspace_id,
        lifecycle: w.lifecycle,
        revision: w.revision,
        objectivePreview: String(w.objective ?? "").slice(0, 140),
      })),
      blockers: blockerSummaries,
      workWaits: workWaits.map((w) => ({
        workId: w.work_id,
        waitMode: w.wait_mode,
        conditions: safeJsonParse(w.conditions_json) ?? w.conditions_json,
        registeredAt: w.registered_at,
      })),
      acceptances: acceptances.map((a) => ({
        acceptanceId: a.acceptance_id,
        workId: a.work_id,
        targetWorkRevision: a.target_work_revision,
        verificationId: a.verification_id,
        actor: a.actor,
      })),
      inboxSummary: {
        total: inboxRows.length,
        consumed: inboxRows.filter((r) => Boolean(r.consumed_at)).length,
        byKind: inboxRows.reduce((acc, row) => {
          acc[row.kind] = (acc[row.kind] ?? 0) + 1;
          return acc;
        }, {}),
        entries: inboxRows.map((r) => ({
          workspaceId: r.workspace_id,
          entryKey: r.entry_key,
          kind: r.kind,
          consumed: Boolean(r.consumed_at),
          summaryPreview: String(r.summary ?? "").slice(0, 180),
        })),
      },
      domainEventCounts: eventCounts,
      outOfScopeRejectionCount,
      rejectionDetails,
      tokenBreakdown: {
        root: rootUsage,
        children: childUsage,
        verifier: verifierUsage,
        upwardCompressionRatio,
      },
      convergenceStats: {
        worksWithFailThenPass,
        totalVerificationFails,
        totalVerificationPasses,
        isomorphicToolFailureRepeats,
        isomorphicVerificationRepeats,
      },
      controlActions: controlActions.map((c) => ({
        executionId: c.execution_id,
        workspaceId: c.workspace_id,
        episodeKind: c.episode_kind,
        step: c.logical_step_no,
        actionKind: c.action_kind,
        state: c.state,
        disposition: safeJsonParse(c.disposition_json) ?? c.disposition_json,
      })),
      w2wSummary: {
        actionCounts: controlActions.reduce((acc, c) => {
          acc[c.action_kind] = (acc[c.action_kind] ?? 0) + 1;
          return acc;
        }, {}),
        alertCount: inboxRows.filter((r) =>
          String(r.entry_key ?? "").startsWith("w2w-alert:"),
        ).length,
      },
    };
  } finally {
    db.close();
  }
};
