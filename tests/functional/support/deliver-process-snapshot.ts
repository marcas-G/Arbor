import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type ProcessProbe,
  readPublicAttention,
} from "./deliver-process-probes.js";
import type { ProductionFixture } from "./production-fixture.js";
import type { PublicClient } from "./public-client.js";

export const readDeliverSnapshot = (databaseFile: string) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    db.exec("BEGIN");
    const commands = db
      .prepare(
        "SELECT command_id, project_id, resolution, result_json, terminal_error_json FROM commands ORDER BY created_at, command_id",
      )
      .all();
    const deliverMessageReceipts = db
      .prepare(
        `SELECT command.command_id, command.project_id, command.resolution,
                command.result_json, command.terminal_error_json,
                command.created_at, command.settled_at,
                event.event_id, event.project_id AS event_project_id,
                event.aggregate_ref AS message_id,
                event.caused_by_command_id
           FROM commands AS command
           JOIN domain_events AS event
             ON event.caused_by_command_id = command.command_id
          WHERE event.event_type = 'MessageSent'
            AND event.event_version = 1
            AND json_extract(event.payload_json, '$.kind') = 'Deliver'
          ORDER BY command.created_at, command.command_id`,
      )
      .all();
    const messages = db
      .prepare(
        "SELECT message_id, sender_workspace_id, recipient_workspace_id, kind, body_ref, correlation_id, causation_id, sent_at FROM messages WHERE kind = 'Deliver' ORDER BY sent_at, message_id",
      )
      .all();
    const deliverables = db
      .prepare(
        "SELECT deliverable_id, source_work_id, kind FROM deliverables ORDER BY created_at, deliverable_id",
      )
      .all();
    const works = db
      .prepare(
        "SELECT work_id, project_id, workspace_id, revision, lifecycle, updated_at FROM works ORDER BY updated_at, work_id",
      )
      .all();
    const messageEvents = db
      .prepare(
        "SELECT event_id, project_id, event_type, aggregate_ref, correlation_ref, caused_by_command_id, payload_json FROM domain_events WHERE event_type = 'MessageSent' ORDER BY sequence",
      )
      .all();
    const replayEvents = db
      .prepare(
        "SELECT event_id, project_id, sequence, event_type, aggregate_ref, correlation_ref, caused_by_command_id, payload_json FROM domain_events WHERE event_type = 'DeliverReplayEscalated' ORDER BY sequence",
      )
      .all();
    const inbox = db
      .prepare(
        `SELECT workspace_id, entry_key, kind, summary, correlation_id, admitted_at
           FROM inbox_entries
          WHERE entry_key IN (
            SELECT 'msg:' || message_id FROM messages WHERE kind = 'Deliver'
          )
          ORDER BY workspace_id, entry_key`,
      )
      .all();
    const actions = db
      .prepare(
        `SELECT a.execution_id, a.logical_step_no, a.repair_attempt,
                s.provider_turn_id, s.state AS step_state,
                s.settlement_json AS step_settlement_json,
                s.revision AS step_revision, s.updated_at AS step_updated_at,
                a.logical_action_id, a.action_index, a.route_kind,
                a.observation_source_ref, a.call_ref, a.action_kind, a.state,
                a.disposition_json, a.result_ref, a.settlement_ref,
                a.updated_at AS action_updated_at
           FROM agent_loop_step_actions a
           JOIN agent_loop_steps s
             ON s.execution_id = a.execution_id
            AND s.logical_step_no = a.logical_step_no
            AND s.repair_attempt = a.repair_attempt
          WHERE a.action_kind = 'deliver' ORDER BY a.action_index`,
      )
      .all();
    const observations = db
      .prepare(
        `SELECT source_ref, payload_json FROM session_entries
          WHERE source_kind = 'AgentLoopAction' AND entry_kind = 'Observation'
          ORDER BY sequence`,
      )
      .all();
    const facts = db
      .prepare(
        `SELECT attention_fact_id, event_id, project_id, execution_id,
                target_workspace_id, logical_action_id, message_id,
                failure_code, first_detected_at
           FROM deliver_replay_attention_facts ORDER BY attention_fact_id`,
      )
      .all();
    const pendingFacts = db
      .prepare(
        "SELECT queue_sequence, attention_fact_id FROM deliver_replay_attention_pending ORDER BY queue_sequence",
      )
      .all();
    const markers = db
      .prepare(
        "SELECT attention_fact_id FROM deliver_replay_attention_rows ORDER BY attention_fact_id",
      )
      .all();
    const attentionOffsets = db
      .prepare(
        "SELECT consumer_id, project_id, last_sequence FROM consumer_offsets WHERE consumer_id = 'p10-rebuild:attention' ORDER BY project_id",
      )
      .all();
    const leases = db
      .prepare(
        "SELECT execution_id, generation, expires_at FROM execution_leases ORDER BY execution_id",
      )
      .all();
    const executions = db
      .prepare(
        `SELECT execution_id, project_id, workspace_id, episode_kind,
                episode_ref, episode_revision, session_id, admitted_at,
                stop_requested_at, settlement_kind, settlement_json
           FROM executions ORDER BY admitted_at, execution_id`,
      )
      .all();
    const loopSteps = db
      .prepare(
        `SELECT execution_id, logical_step_no, repair_attempt,
                provider_turn_id, state, revision, next_action_index,
                updated_at
           FROM agent_loop_steps ORDER BY updated_at, execution_id`,
      )
      .all();
    const attentionPollDispatch = db
      .prepare(
        `SELECT singleton, next_attempt_sequence, active_project_id,
                lease_owner, lease_generation, claim_started_at,
                lease_expires_at
           FROM p10_attention_dispatch_state WHERE singleton = 1`,
      )
      .all();
    const attentionPollProjects = db
      .prepare(
        `SELECT project_id, last_attempt_sequence,
                consecutive_failed_attempts, next_eligible_at,
                last_failure_code, last_failure_at
           FROM p10_attention_project_poll_state ORDER BY project_id`,
      )
      .all();
    const allConsumerOffsets = db
      .prepare(
        `SELECT consumer_id, project_id, last_sequence
           FROM consumer_offsets ORDER BY project_id, consumer_id LIMIT 64`,
      )
      .all();
    return {
      commands,
      deliverMessageReceipts,
      messages,
      deliverables,
      works,
      messageEvents,
      replayEvents,
      inbox,
      actions,
      observations,
      facts,
      pendingFacts,
      markers,
      attentionOffsets,
      leases,
      executions,
      loopSteps,
      attentionPollDispatch,
      attentionPollProjects,
      allConsumerOffsets,
    };
  } finally {
    db.exec("COMMIT");
    db.close();
  }
};

export const findDeliverReplayFact = (
  snapshot: ReturnType<typeof readDeliverSnapshot>,
  logicalActionId: string,
  messageId: string,
) =>
  snapshot.facts.find(
    (row) =>
      (row as { logical_action_id: string }).logical_action_id ===
        logicalActionId &&
      (row as { message_id: string }).message_id === messageId,
  ) as
    | {
        attention_fact_id: string;
        event_id: string;
        logical_action_id: string;
        message_id: string;
      }
    | undefined;

export const readRaiBoundaryDiagnostic = async (input: {
  readonly databaseFile: string;
  readonly client: PublicClient;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly workId: string;
  readonly workRevision: number;
  readonly executionId: string;
  readonly logicalActionId: string;
  readonly probes: ReadonlyArray<ProcessProbe>;
  readonly providerRequestCount: number;
  readonly providerRequestBaselineCount: number;
  readonly maxNoProgressTurns: number;
  readonly daemonErrorCount: number;
}) => {
  const snapshot = readDeliverSnapshot(input.databaseFile);
  const targetExecution = snapshot.executions.find(
    (execution) => execution.execution_id === input.executionId,
  );
  const targetAction = snapshot.actions.find(
    (action) => action.logical_action_id === input.logicalActionId,
  );
  const targetFacts = snapshot.facts
    .filter((fact) => fact.execution_id === input.executionId)
    .slice(-8);
  const targetFactIds = new Set(
    targetFacts.map((fact) => fact.attention_fact_id as string),
  );
  let publicCurrentWork: Record<string, unknown> | null = null;
  try {
    const currentWork = await input.client.view<{
      workId?: string;
      revision?: number;
      status?: string;
      activeExecution?: { executionId?: string };
    } | null>("current-work", { workspaceId: input.workspaceId });
    publicCurrentWork =
      currentWork === null
        ? null
        : {
            workId: currentWork.workId,
            revision: currentWork.revision,
            status: currentWork.status,
            activeExecutionId: currentWork.activeExecution?.executionId,
          };
  } catch {
    publicCurrentWork = null;
  }
  let publicAttention: ReadonlyArray<Record<string, unknown>> | null = null;
  try {
    publicAttention = (
      await readPublicAttention(input.client, input.projectId)
    ).rows
      .slice(-12)
      .map((row) => ({
        source: row.source,
        severity: row.severity,
        targetWorkspaceId: row.targetWorkspaceId,
        dedupKey: row.dedupKey,
        failureCode: row.failureCode,
      }));
  } catch {
    publicAttention = null;
  }
  const relevantBoundaries = new Set([
    "P37D4PolicyResolved",
    "P37D4TurnProbe",
    "P37D4ProgressResetProbe",
    "BeforeDeliverReplayAttentionCommit",
    "AfterDeliverReplayAttentionCommit",
    "P10AfterAttentionRowWriteBeforeConsumerCommit",
    "P10AfterDeliverAttentionConsumerCommit",
    "P37AfterSettlementCommit",
  ]);
  const probeTail = input.probes
    .filter(
      (probe) =>
        probe.role === "new" &&
        relevantBoundaries.has(probe.boundary) &&
        (probe.boundary === "P37D4PolicyResolved" ||
          probe.executionId === input.executionId ||
          probe.logicalActionId === input.logicalActionId),
    )
    .slice(-12)
    .map((probe) => ({
      boundary: probe.boundary,
      executionId: probe.executionId,
      providerTurnId: probe.providerTurnId,
      logicalActionId: probe.logicalActionId,
      d4NoProgressTurns: probe.d4NoProgressTurns,
      d4Threshold: probe.d4Threshold,
      d4StepState: probe.d4StepState,
      d4StepRevision: probe.d4StepRevision,
      attentionFactId: probe.attentionFactId,
      failureCode: probe.failureCode,
    }));
  const activeExecutions = snapshot.executions
    .filter((execution) => execution.settlement_kind === null)
    .slice(-12)
    .map((execution) => ({
      executionId: execution.execution_id,
      projectId: execution.project_id,
      workspaceId: execution.workspace_id,
      episodeKind: execution.episode_kind,
      episodeRef: execution.episode_ref,
      episodeRevision: execution.episode_revision,
      settlementKind: execution.settlement_kind,
    }));
  const activeExecutionIds = new Set([
    input.executionId,
    ...activeExecutions.map((execution) => execution.executionId as string),
  ]);
  const scheduleBoundaries = new Set([
    "SchedulerTickEnter",
    "SchedulerTickExit",
    "PollConsumersEnter",
    "PollConsumersExit",
    "WorkspaceWakeEnter",
    "WorkspaceWakeExit",
    "WorkspaceResumeEnter",
    "WorkspaceResumeExit",
    "ActiveExecutionQueryEnter",
    "ActiveExecutionQueryExit",
    "PreDispatchCheckEnter",
    "PreDispatchCheckExit",
    "RunExecutionEnter",
    "RunExecutionExit",
    "P10TryClaimBegin",
    "P10TryClaimResult",
  ]);
  return {
    target: {
      projectId: input.projectId,
      workspaceId: input.workspaceId,
      workId: input.workId,
      workRevision: input.workRevision,
      executionId: input.executionId,
      logicalActionId: input.logicalActionId,
    },
    originalExecution: targetExecution
      ? {
          executionId: targetExecution.execution_id,
          episodeKind: targetExecution.episode_kind,
          episodeRef: targetExecution.episode_ref,
          episodeRevision: targetExecution.episode_revision,
          settlementKind: targetExecution.settlement_kind,
          hasRuntimeSafetyStop: String(
            targetExecution.settlement_json ?? "",
          ).includes("RuntimeSafetyStop"),
        }
      : null,
    originalAction: targetAction
      ? {
          executionId: targetAction.execution_id,
          logicalActionId: targetAction.logical_action_id,
          actionKind: targetAction.action_kind,
          actionState: targetAction.state,
          stepState: targetAction.step_state,
          stepRevision: targetAction.step_revision,
          actionIndex: targetAction.action_index,
        }
      : null,
    probes: probeTail,
    schedulerAndPollTimeline: input.probes
      .filter(
        (probe) =>
          probe.role === "new" && scheduleBoundaries.has(probe.boundary),
      )
      .slice(-128)
      .map((probe) => ({
        boundary: probe.boundary,
        tickSequence: probe.tickSequence,
        observedAt: probe.observedAt,
        consumerId: probe.consumerId,
        claimResult: probe.claimResult,
        projectId: probe.projectId,
        workspaceId: probe.workspaceId,
        executionId: probe.executionId,
        activeExecution: probe.activeExecution,
      })),
    p9Facts: targetFacts.map((fact) => ({
      attentionFactId: fact.attention_fact_id,
      eventId: fact.event_id,
      logicalActionId: fact.logical_action_id,
      messageId: fact.message_id,
      failureCode: fact.failure_code,
    })),
    p9Events: snapshot.replayEvents
      .filter((event) =>
        targetFacts.some((fact) => fact.event_id === event.event_id),
      )
      .slice(-8)
      .map((event) => ({
        eventId: event.event_id,
        projectId: event.project_id,
        sequence: event.sequence,
        aggregateRef: event.aggregate_ref,
        correlationRef: event.correlation_ref,
      })),
    pendingFacts: snapshot.pendingFacts
      .filter((pending) => targetFactIds.has(String(pending.attention_fact_id)))
      .slice(-8),
    p10Markers: snapshot.markers
      .filter((marker) => targetFactIds.has(String(marker.attention_fact_id)))
      .slice(-8),
    attentionOffsets: snapshot.attentionOffsets
      .filter((offset) => offset.project_id === input.projectId)
      .slice(-2),
    targetWork: snapshot.works
      .filter((work) => work.work_id === input.workId)
      .slice(-4)
      .map((work) => ({
        workId: work.work_id,
        projectId: work.project_id,
        workspaceId: work.workspace_id,
        revision: work.revision,
        lifecycle: work.lifecycle,
      })),
    targetLease: snapshot.leases
      .filter((lease) => lease.execution_id === input.executionId)
      .slice(-2)
      .map((lease) => ({
        executionId: lease.execution_id,
        generation: lease.generation,
        expiresAt: lease.expires_at,
      })),
    activeExecutions,
    activeSteps: snapshot.loopSteps
      .filter((step) => activeExecutionIds.has(String(step.execution_id)))
      .slice(-24)
      .map((step) => ({
        executionId: step.execution_id,
        logicalStepNo: step.logical_step_no,
        repairAttempt: step.repair_attempt,
        providerTurnId: step.provider_turn_id,
        state: step.state,
        revision: step.revision,
        nextActionIndex: step.next_action_index,
      })),
    activeLeases: snapshot.leases
      .filter((lease) => activeExecutionIds.has(String(lease.execution_id)))
      .slice(-12)
      .map((lease) => ({
        executionId: lease.execution_id,
        generation: lease.generation,
        expiresAt: lease.expires_at,
      })),
    attentionPollDispatch: snapshot.attentionPollDispatch.slice(0, 1),
    attentionPollProject: snapshot.attentionPollProjects
      .filter((state) => state.project_id === input.projectId)
      .slice(-1),
    consumerOffsets: snapshot.allConsumerOffsets
      .filter((offset) => offset.project_id === input.projectId)
      .slice(-16),
    publicCurrentWork,
    publicAttention,
    providerRequestCount: input.providerRequestCount,
    providerRequestBaselineCount: input.providerRequestBaselineCount,
    providerRequestsSinceBaseline:
      input.providerRequestCount - input.providerRequestBaselineCount,
    maxNoProgressTurns: input.maxNoProgressTurns,
    daemonErrorCount: input.daemonErrorCount,
  };
};

export const persistRaiFailureEvidence = (input: {
  readonly databaseFile: string;
  readonly diagnostic: unknown;
  readonly daemonErrors: ReadonlyArray<string>;
  readonly daemonStdoutLines?: ReadonlyArray<string>;
  readonly daemonProcessSnapshot?: ReturnType<
    NonNullable<ProductionFixture["daemonProcessSnapshot"]>
  >;
}) => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-rai-blackbox-diagnostics-"));
  for (const suffix of ["", "-wal", "-shm"]) {
    const source = `${input.databaseFile}${suffix}`;
    if (existsSync(source)) copyFileSync(source, join(dir, `db${suffix}`));
  }
  const payload = {
    diagnostic: input.diagnostic,
    daemonErrors: input.daemonErrors
      .slice(-32)
      .map((line) => line.replace(/Bearer\s+\S+/giu, "Bearer [REDACTED]")),
    daemonStdoutLines: input.daemonStdoutLines?.slice(-128) ?? [],
    daemonProcessSnapshot: input.daemonProcessSnapshot ?? null,
  };
  writeFileSync(
    join(dir, "diagnostic.json"),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
  return dir;
};
