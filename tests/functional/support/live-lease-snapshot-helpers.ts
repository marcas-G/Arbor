import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ProductionFixture } from "./production-fixture.js";

export interface LeaseProbe {
  readonly tag: "P4_FENCE_PROBE";
  readonly role: "old" | "new";
  readonly pid: number;
  readonly observedAt: string;
  readonly boundary: string;
  readonly executionId: string;
  readonly fencingGeneration?: number;
  readonly workerId?: string;
  readonly workerIncarnationId?: string;
  readonly invocationId?: string;
  readonly source?: string;
  readonly toolName?: string;
  readonly definitionCount?: number;
  readonly definitionsTruncated?: boolean;
  readonly definitions?: ReadonlyArray<{
    readonly name: string;
    readonly version: string;
    readonly hash: string;
    readonly sideEffectSemantics?: string;
    readonly source?: string;
  }>;
  readonly matchingRefs?: ReadonlyArray<{
    readonly name: string;
    readonly version: string;
    readonly hash: string;
  }>;
}

export interface LeaseRow {
  readonly execution_id: string;
  readonly worker_id: string;
  readonly worker_incarnation_id: string;
  readonly generation: number;
  readonly expires_at: string;
}

export interface InvocationRow {
  readonly invocation_id: string;
  readonly settled_at: string | null;
  readonly settlement_kind: string | null;
}

export interface ExecutionRow {
  readonly settled_at: string | null;
  readonly settlement_kind: string | null;
}

export interface PendingExecutableApprovalRow {
  readonly approval_id: string;
  readonly project_id: string;
  readonly workspace_id: string;
  readonly execution_id: string;
  readonly execution_workspace_id: string;
  readonly episode_kind: string;
  readonly episode_ref: string;
  readonly subject_ref: string;
  readonly stable_action_id: string;
  readonly action_version: string;
  readonly action_digest: string;
  readonly arguments_json: string;
  readonly target_ref: string;
  readonly target_resource_space_ids_json: string;
  readonly control_basis_digest: string;
  readonly binding_proven: number;
  readonly logical_step_no: number;
  readonly repair_attempt: number;
  readonly action_index: number;
  readonly logical_action_id: string;
  readonly call_ref: string;
  readonly tool_invocation_id: string;
  readonly side_effect_semantics: string;
  readonly state: string;
  readonly revision: number;
  readonly decided_at: string | null;
  readonly consumed_at: string | null;
  readonly consumed_by: string | null;
  readonly provider_turn_id: string;
  readonly bound_logical_step_no: number;
  readonly bound_repair_attempt: number;
  readonly step_state: string;
  readonly bound_action_index: number;
  readonly action_logical_action_id: string;
  readonly action_state: string;
  readonly action_call_ref: string;
}

export const fixtures: ProductionFixture[] = [];
export const fenceChild = resolve(
  "tests/functional/support/tool-lease-fencing-child.mjs",
);
export let probeLogFile: string | undefined;
export const leaseRuntimeState: {
  workExecutionId: string | undefined;
  effectObserved: boolean;
} = {
  workExecutionId: undefined,
  effectObserved: false,
};
export const schedulerDiagnosticLines: string[] = [];
export const leaseDiagnosticErrors: string[] = [];
export const leaseEvidenceFailures: unknown[] = [];
let p4PrimaryFailure: unknown;
export let probeLogLinesWritten = 0;
export const maximumLeaseDiagnosticLines = 512;

export const evidenceErrorMessage = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

export const emitLeaseDiagnosticMarker = (marker: Record<string, unknown>) => {
  try {
    console.error(JSON.stringify(marker));
  } catch (error) {
    leaseEvidenceFailures.push(error);
  }
};

export const reportEvidenceFailure = (operation: string, error: unknown) => {
  leaseEvidenceFailures.push(error);
  emitLeaseDiagnosticMarker({
    tag: "P4_DIAGNOSTIC_FAILURE",
    operation,
    error: evidenceErrorMessage(error),
  });
};

export const attachEvidenceError = (
  report: Record<string, unknown>,
  label: string,
  error: unknown,
) => {
  const existing = report.evidenceError;
  const prior =
    typeof existing === "string"
      ? [existing]
      : Array.isArray(existing)
        ? existing.filter((entry): entry is string => typeof entry === "string")
        : [];
  report.evidenceError = [...prior, `${label}: ${evidenceErrorMessage(error)}`];
};

const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;

const toBoundedEvidenceBytes = (text: string): Uint8Array => {
  const raw = Buffer.from(text, "utf8");
  const length = Math.min(raw.length, MAX_EVIDENCE_BYTES);
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = (raw[index] ?? 0) & 0xff;
  }
  return out;
};

export const writeEvidenceSafely = (
  path: string,
  report: Record<string, unknown>,
) => {
  try {
    mkdirSync(resolve(".test-results"), { recursive: true });
    writeFileSync(
      path,
      toBoundedEvidenceBytes(JSON.stringify(report, null, 2)),
    );
  } catch (error) {
    attachEvidenceError(report, `write ${path}`, error);
    reportEvidenceFailure(`write ${path}`, error);
  }
};

export const captureEvidenceSafely = <A>(
  report: Record<string, unknown>,
  label: string,
  capture: () => A,
): A | null => {
  try {
    return capture();
  } catch (error) {
    attachEvidenceError(report, label, error);
    reportEvidenceFailure(label, error);
    return null;
  }
};

export const capturePrimaryFailure = async (run: () => Promise<void>) => {
  p4PrimaryFailure = undefined;
  leaseEvidenceFailures.splice(0);
  try {
    await run();
  } catch (error) {
    p4PrimaryFailure = error;
    throw error;
  }
};
export const leaseFailureState: {
  pending:
    | {
        readonly fixture: ProductionFixture;
        readonly path: string;
        readonly executionId: string;
        readonly report: Record<string, unknown>;
        readonly daemonSnapshots: () => Readonly<Record<string, unknown>>;
      }
    | undefined;
} = { pending: undefined };

export const appendProbeLine = (line: string) => {
  if (
    probeLogFile === undefined ||
    probeLogLinesWritten >= maximumLeaseDiagnosticLines
  ) {
    return;
  }
  try {
    appendFileSync(probeLogFile, `${line}\n`);
    probeLogLinesWritten += 1;
  } catch (error) {
    leaseDiagnosticErrors.push(
      `append probe log: ${evidenceErrorMessage(error)}`,
    );
    reportEvidenceFailure("append probe log", error);
  }
};

export const cleanupLiveLeaseFixtures = async (): Promise<void> => {
  let cleanupError: unknown;
  for (const fixture of fixtures.splice(0)) {
    try {
      await fixture.stop();
    } catch (error) {
      cleanupError =
        cleanupError === undefined
          ? error
          : new AggregateError(
              [cleanupError, error],
              "multiple P4 fixture cleanup failures",
            );
      emitLeaseDiagnosticMarker({
        tag: "P4_CLEANUP_FAILURE",
        operation: "fixture.stop",
        error: evidenceErrorMessage(error),
      });
    } finally {
      const pending = leaseFailureState.pending;
      if (pending?.fixture === fixture) {
        const completedEvidence: Record<string, unknown> = {
          ...pending.report,
          ...(leaseDiagnosticErrors.length > 0
            ? { leaseDiagnosticErrors: [...leaseDiagnosticErrors] }
            : {}),
        };
        if (cleanupError !== undefined) {
          completedEvidence.cleanupError = evidenceErrorMessage(cleanupError);
        }
        completedEvidence.afterStopExecutionSnapshot = captureEvidenceSafely(
          completedEvidence,
          "after-stop database snapshot",
          () => leaseFailureSnapshot(fixture.databaseFile, pending.executionId),
        );
        completedEvidence.afterStopDaemonSnapshots = captureEvidenceSafely(
          completedEvidence,
          "after-stop daemon snapshot",
          pending.daemonSnapshots,
        );
        writeEvidenceSafely(pending.path, completedEvidence);
        leaseFailureState.pending = undefined;
      }
    }
  }

  const evidenceErrors = [...leaseEvidenceFailures];
  if (p4PrimaryFailure instanceof Error) {
    if (cleanupError !== undefined) {
      Object.defineProperty(p4PrimaryFailure, "cleanupError", {
        configurable: true,
        enumerable: true,
        value: cleanupError,
      });
    }
    if (evidenceErrors.length > 0) {
      Object.defineProperty(p4PrimaryFailure, "evidenceError", {
        configurable: true,
        enumerable: true,
        value: evidenceErrors,
      });
    }
    const suppressedDiagnostics = [
      ...(cleanupError === undefined ? [] : [cleanupError]),
      ...evidenceErrors,
    ];
    if (suppressedDiagnostics.length > 0) {
      Object.defineProperty(p4PrimaryFailure, "suppressedDiagnostics", {
        configurable: true,
        enumerable: true,
        value: suppressedDiagnostics,
      });
      throw p4PrimaryFailure;
    }
    return;
  }
  if (p4PrimaryFailure !== undefined) {
    const errors = [
      p4PrimaryFailure,
      ...(cleanupError === undefined ? [] : [cleanupError]),
      ...evidenceErrors,
    ];
    throw new AggregateError(errors, "P4 test and fixture cleanup failed");
  }
  const finalizationErrors = [
    ...(cleanupError === undefined ? [] : [cleanupError]),
    ...evidenceErrors,
  ];
  if (finalizationErrors.length > 0) {
    throw new AggregateError(
      finalizationErrors,
      "P4 fixture cleanup or failure evidence capture failed",
    );
  }
};

export const recordProbe = (events: LeaseProbe[], line: string) => {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed.tag === "P4_SCHEDULER_PROBE") {
      if (schedulerDiagnosticLines.length < 64) {
        const safe = JSON.stringify(parsed);
        schedulerDiagnosticLines.push(safe);
        appendProbeLine(safe);
      }
      return;
    }
    const probe = parsed as unknown as LeaseProbe;
    if (probe.tag === "P4_FENCE_PROBE") {
      if (events.length < maximumLeaseDiagnosticLines) events.push(probe);
      if (
        probe.boundary === "AH7AfterToolEffectBeforeSettlement" &&
        probe.executionId === leaseRuntimeState.workExecutionId
      ) {
        leaseRuntimeState.effectObserved = true;
      }
      appendProbeLine(JSON.stringify(probe));
    }
  } catch {
    // Keep non-probe daemon output in ProductionFixture diagnostics.
  }
};

export const executionRows = (databaseFile: string, executionId: string) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return {
      lease: db
        .prepare(
          "SELECT execution_id, worker_id, worker_incarnation_id, generation, expires_at FROM execution_leases WHERE execution_id = ?",
        )
        .get(executionId) as LeaseRow | undefined,
      invocations: db
        .prepare(
          "SELECT invocation_id, settled_at, settlement_kind FROM tool_invocations WHERE execution_id = ? ORDER BY intent_at",
        )
        .all(executionId) as unknown as InvocationRow[],
      execution: db
        .prepare(
          "SELECT settled_at, settlement_kind FROM executions WHERE execution_id = ?",
        )
        .get(executionId) as ExecutionRow | undefined,
      providerTurnCount: Number(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS turn_count FROM provider_turns WHERE execution_id = ?",
            )
            .get(executionId) as { readonly turn_count: number } | undefined
        )?.turn_count ?? 0,
      ),
      providerAttempts: db
        .prepare(
          `SELECT pt.provider_turn_id, pa.attempt_no, pa.outcome
             FROM provider_turns pt
             JOIN provider_attempts pa USING (provider_turn_id)
            WHERE pt.execution_id = ?
            ORDER BY pt.started_at, pa.attempt_no`,
        )
        .all(executionId) as Array<{
        readonly provider_turn_id: string;
        readonly attempt_no: number;
        readonly outcome: string;
      }>,
    };
  } finally {
    db.close();
  }
};

export const leaseFailureSnapshot = (
  databaseFile: string,
  executionId: string,
) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return {
      execution: db
        .prepare(
          `SELECT execution_id, workspace_id, binding_kind, episode_kind,
                  episode_ref, episode_revision, settled_at, settlement_kind
             FROM executions WHERE execution_id = ?`,
        )
        .get(executionId),
      workspace: db
        .prepare(
          `SELECT workspace_id, lifecycle, current_work_id, revision
             FROM workspaces
            WHERE workspace_id = (
              SELECT workspace_id FROM executions WHERE execution_id = ?
            )`,
        )
        .get(executionId),
      work: db
        .prepare(
          `SELECT work_id, workspace_id, lifecycle, revision
             FROM works
            WHERE work_id = (
              SELECT episode_ref FROM executions
               WHERE execution_id = ? AND episode_kind = 'WorkEpisode'
            )`,
        )
        .get(executionId),
      lease: db
        .prepare(
          `SELECT execution_id, worker_id, worker_incarnation_id, generation,
                  expires_at FROM execution_leases WHERE execution_id = ?`,
        )
        .get(executionId),
      steps: db
        .prepare(
          `SELECT logical_step_no, repair_attempt, provider_turn_id, state,
                  next_action_index, revision, updated_at
             FROM agent_loop_steps WHERE execution_id = ?
            ORDER BY logical_step_no, repair_attempt`,
        )
        .all(executionId),
      actions: db
        .prepare(
          `SELECT logical_step_no, repair_attempt, action_index,
                  logical_action_id, call_ref, route_kind, action_kind,
                  input_hash, state, observation_source_ref, revision, updated_at
             FROM agent_loop_step_actions WHERE execution_id = ?
            ORDER BY logical_step_no, repair_attempt, action_index`,
        )
        .all(executionId),
      invocations: db
        .prepare(
          `SELECT invocation_id, tool_name, tool_version, side_effect_semantics,
                  arguments_json, resolved_regions_json, approval_id,
                  effect_admission_state, intent_at, settled_at,
                  settlement_kind, settlement_json, result_ref
             FROM tool_invocations WHERE execution_id = ? ORDER BY intent_at`,
        )
        .all(executionId),
      providerAttempts: db
        .prepare(
          `SELECT pt.provider_turn_id, pa.attempt_no, pa.outcome,
                  pa.provider_error_kind, pa.settled_at
             FROM provider_turns pt
             JOIN provider_attempts pa USING (provider_turn_id)
            WHERE pt.execution_id = ?
            ORDER BY pt.started_at, pa.attempt_no`,
        )
        .all(executionId),
      providerTurns: db
        .prepare(
          `SELECT provider_turn_id, started_at, settled_at, finish_reason
             FROM provider_turns WHERE execution_id = ? ORDER BY started_at`,
        )
        .all(executionId),
      sessionTimeline: db
        .prepare(
          `SELECT se.sequence, se.item_type, se.source_kind, se.source_ref,
                  se.payload_json, se.content_hash, se.created_at
             FROM session_entries se
             JOIN executions e ON e.session_id = se.session_id
            WHERE e.execution_id = ?
            ORDER BY se.sequence`,
        )
        .all(executionId),
      executableApprovals: db
        .prepare(
          `SELECT approval_id, route_kind, project_id, workspace_id,
                  execution_id, subject_ref, stable_action_id, action_version,
                  side_effect_semantics, action_digest, arguments_json,
                  target_ref, target_resource_space_ids_json,
                  control_basis_digest, state, revision, requested_at,
                  expires_at, decided_at, decided_by, decision_reason,
                  consumed_at, consumed_by, binding_proven, source_state,
                  logical_step_no, repair_attempt, action_index,
                  logical_action_id, call_ref, tool_invocation_id,
                  cancelled_at, cancelled_by, cancellation_reason
             FROM action_approvals
            WHERE execution_id = ? AND route_kind = 'Executable'
            ORDER BY requested_at`,
        )
        .all(executionId),
      projectToolRegistryRows: db
        .prepare(
          `SELECT project_id, plugin_id, plugin_version, content_hash,
                  definitions_json, registered_at
             FROM project_tool_registry
            WHERE project_id = (
              SELECT project_id FROM executions WHERE execution_id = ?
            )
            ORDER BY registered_at, plugin_id, plugin_version, content_hash`,
        )
        .all(executionId),
    };
  } finally {
    db.close();
  }
};

export const deriveCatalogSnapshot = (
  executionSnapshot: ReturnType<typeof leaseFailureSnapshot>,
  builtinCatalog: LeaseProbe | undefined,
) => {
  type CatalogDefinition = {
    readonly name: string;
    readonly version: string;
    readonly hash: string;
    readonly sideEffectSemantics?: string;
    readonly source?: string;
  };
  const builtinDefinitions = builtinCatalog?.definitions ?? [];
  const registeredDefinitions = (
    executionSnapshot.projectToolRegistryRows as Array<{
      readonly definitions_json: string;
    }>
  ).flatMap(
    (row) => JSON.parse(row.definitions_json) as Array<CatalogDefinition>,
  );
  const visibleRefs = [...builtinDefinitions, ...registeredDefinitions].map(
    ({ name, version, hash }) => ({ name, version, hash }),
  );
  return {
    source: "BUILTIN_TOOLS plus project_tool_registry definitions_json",
    visibleRefCount: visibleRefs.length,
    visibleRefs: visibleRefs.slice(0, 32),
    visibleRefsTruncated: visibleRefs.length > 32,
  };
};

export const pendingExecutableApproval = (
  databaseFile: string,
  approvalId: string,
): PendingExecutableApprovalRow | undefined => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT ap.approval_id, ap.project_id, ap.workspace_id,
                ap.execution_id, ap.subject_ref, ap.stable_action_id,
                ap.action_version, ap.action_digest, ap.arguments_json,
                ap.target_ref, ap.target_resource_space_ids_json,
                ap.control_basis_digest, ap.binding_proven,
                e.workspace_id AS execution_workspace_id,
                e.episode_kind, e.episode_ref, ap.logical_step_no,
                ap.repair_attempt,
                ap.action_index, ap.logical_action_id, ap.call_ref,
                ap.tool_invocation_id, ap.side_effect_semantics, ap.state,
                ap.revision, ap.decided_at, ap.consumed_at, ap.consumed_by,
                s.provider_turn_id,
                s.logical_step_no AS bound_logical_step_no,
                s.repair_attempt AS bound_repair_attempt,
                s.state AS step_state,
                a.action_index AS bound_action_index,
                a.logical_action_id AS action_logical_action_id,
                a.state AS action_state, a.call_ref AS action_call_ref
           FROM action_approvals ap
           JOIN executions e ON e.execution_id = ap.execution_id
           JOIN agent_loop_steps s
             ON s.execution_id = ap.execution_id
            AND s.logical_step_no = ap.logical_step_no
            AND s.repair_attempt = ap.repair_attempt
           JOIN agent_loop_step_actions a
             ON a.execution_id = ap.execution_id
            AND a.logical_step_no = ap.logical_step_no
            AND a.repair_attempt = ap.repair_attempt
            AND (
              (
                a.route_kind = 'Executable'
                AND a.action_index = ap.action_index
                AND a.logical_action_id = ap.logical_action_id
                AND a.call_ref = ap.call_ref
              )
              OR (
                a.route_kind = 'Control'
                AND a.action_kind = 'dispatch_executor'
                AND ap.action_index >= 1000
                AND a.action_index = (ap.action_index / 1000) - 1
                AND instr(ap.logical_action_id, ':ex:') > 1
                AND a.logical_action_id = substr(ap.logical_action_id, 1, instr(ap.logical_action_id, ':ex:') - 1)
                AND instr(ap.call_ref, ':ex:') > 1
                AND a.call_ref = substr(ap.call_ref, 1, instr(ap.call_ref, ':ex:') - 1)
              )
            )
          WHERE ap.approval_id = ? AND ap.route_kind = 'Executable'
            AND ap.binding_proven = 1`,
      )
      .get(approvalId) as PendingExecutableApprovalRow | undefined;
  } finally {
    db.close();
  }
};

export const consumedExecutableApprovalSnapshot = (
  databaseFile: string,
  approvalId: string,
): PendingExecutableApprovalRow | undefined => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    db.exec("BEGIN");
    const row = db
      .prepare(
        `SELECT ap.approval_id, ap.project_id, ap.workspace_id,
                ap.execution_id, ap.subject_ref, ap.stable_action_id,
                ap.action_version, ap.action_digest, ap.arguments_json,
                ap.target_ref, ap.target_resource_space_ids_json,
                ap.control_basis_digest, ap.binding_proven,
                e.workspace_id AS execution_workspace_id,
                e.episode_kind, e.episode_ref, ap.logical_step_no,
                ap.repair_attempt, ap.action_index, ap.logical_action_id,
                ap.call_ref, ap.tool_invocation_id, ap.side_effect_semantics,
                ap.state, ap.revision, ap.decided_at, ap.consumed_at,
                ap.consumed_by, s.provider_turn_id,
                s.logical_step_no AS bound_logical_step_no,
                s.repair_attempt AS bound_repair_attempt,
                s.state AS step_state,
                a.action_index AS bound_action_index,
                a.logical_action_id AS action_logical_action_id,
                a.state AS action_state, a.call_ref AS action_call_ref
           FROM action_approvals ap
           JOIN executions e ON e.execution_id = ap.execution_id
           JOIN agent_loop_steps s
             ON s.execution_id = ap.execution_id
            AND s.logical_step_no = ap.logical_step_no
            AND s.repair_attempt = ap.repair_attempt
           JOIN agent_loop_step_actions a
             ON a.execution_id = ap.execution_id
            AND a.logical_step_no = ap.logical_step_no
            AND a.repair_attempt = ap.repair_attempt
            AND (
              (
                a.route_kind = 'Executable'
                AND a.action_index = ap.action_index
                AND a.logical_action_id = ap.logical_action_id
                AND a.call_ref = ap.call_ref
              )
              OR (
                a.route_kind = 'Control'
                AND a.action_kind = 'dispatch_executor'
                AND ap.action_index >= 1000
                AND a.action_index = (ap.action_index / 1000) - 1
                AND instr(ap.logical_action_id, ':ex:') > 1
                AND a.logical_action_id = substr(ap.logical_action_id, 1, instr(ap.logical_action_id, ':ex:') - 1)
                AND instr(ap.call_ref, ':ex:') > 1
                AND a.call_ref = substr(ap.call_ref, 1, instr(ap.call_ref, ':ex:') - 1)
              )
            )
          WHERE ap.approval_id = ? AND ap.route_kind = 'Executable'
            AND ap.binding_proven = 1`,
      )
      .get(approvalId) as PendingExecutableApprovalRow | undefined;
    db.exec("COMMIT");
    return row;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the original read failure.
    }
    throw error;
  } finally {
    db.close();
  }
};

export const exactExecutableApprovalBinding = (
  approval: PendingExecutableApprovalRow,
) => ({
  approval_id: approval.approval_id,
  project_id: approval.project_id,
  workspace_id: approval.workspace_id,
  execution_id: approval.execution_id,
  execution_workspace_id: approval.execution_workspace_id,
  episode_kind: approval.episode_kind,
  episode_ref: approval.episode_ref,
  subject_ref: approval.subject_ref,
  stable_action_id: approval.stable_action_id,
  action_version: approval.action_version,
  action_digest: approval.action_digest,
  arguments_json: approval.arguments_json,
  target_ref: approval.target_ref,
  target_resource_space_ids_json: approval.target_resource_space_ids_json,
  control_basis_digest: approval.control_basis_digest,
  binding_proven: approval.binding_proven,
  logical_step_no: approval.logical_step_no,
  repair_attempt: approval.repair_attempt,
  action_index: approval.action_index,
  logical_action_id: approval.logical_action_id,
  call_ref: approval.call_ref,
  tool_invocation_id: approval.tool_invocation_id,
  provider_turn_id: approval.provider_turn_id,
  bound_logical_step_no: approval.bound_logical_step_no,
  bound_repair_attempt: approval.bound_repair_attempt,
  bound_action_index: approval.bound_action_index,
  action_logical_action_id: approval.action_logical_action_id,
  action_call_ref: approval.action_call_ref,
});

export const resetProbeLogFile = (path: string | undefined): void => {
  probeLogFile = path;
  probeLogLinesWritten = 0;
};
