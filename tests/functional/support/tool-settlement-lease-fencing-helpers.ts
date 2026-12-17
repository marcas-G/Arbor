import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface FenceProbe {
  readonly tag: "P4_FENCE_PROBE";
  readonly role: "old" | "new";
  readonly boundary: string;
  readonly executionId: string;
  readonly invocationId?: string;
  readonly callRef?: string;
  readonly fencingGeneration?: number;
  readonly logicalActionId?: string;
  readonly actionIndex?: number;
  readonly providerTurnId?: string;
  readonly errorTag?: string;
}

export interface LeaseRow {
  readonly execution_id: string;
  readonly generation: number;
  readonly expires_at: string;
}

export interface InvocationRow {
  readonly invocation_id: string;
  readonly execution_id: string;
  readonly approval_id: string | null;
  readonly tool_name: string;
  readonly tool_version: string;
  readonly side_effect_semantics: string;
  readonly arguments_json: string;
  readonly resolved_regions_json: string;
  readonly result_ref: string | null;
  readonly effect_admission_state: string;
  readonly settlement_json: string | null;
  readonly settled_at: string | null;
  readonly settlement_kind: string | null;
  readonly observation_format_version: string | null;
  readonly observation_json: Uint8Array | null;
  readonly observation_sha256: string | null;
}

export interface ToolResultRow {
  readonly payload_json: string;
  readonly source_kind: string | null;
  readonly source_ref: string | null;
}

export interface ActionRow {
  readonly call_ref: string;
  readonly state: string;
  readonly observation_source_ref: string | null;
}

export interface ExecutableApprovalBindingRow {
  readonly approval_id: string;
  readonly route_kind: string;
  readonly project_id: string;
  readonly workspace_id: string;
  readonly execution_id: string;
  readonly subject_ref: string;
  readonly stable_action_id: string;
  readonly action_version: string;
  readonly side_effect_semantics: string;
  readonly arguments_json: string;
  readonly target_resource_space_ids_json: string;
  readonly control_basis_digest: string;
  readonly state: string;
  readonly revision: number;
  readonly binding_proven: number;
  readonly logical_step_no: number;
  readonly repair_attempt: number;
  readonly action_index: number;
  readonly logical_action_id: string;
  readonly call_ref: string;
  readonly tool_invocation_id: string;
  readonly episode_kind: string | null;
  readonly episode_ref: string | null;
  readonly episode_revision: number | null;
  readonly provider_turn_id: string;
  readonly action_state: string;
  readonly action_kind: string;
  readonly action_call_ref: string;
}

export const fenceChild = resolve(
  "tests/functional/support/tool-lease-fencing-child.mjs",
);

export const recordProbe = (events: FenceProbe[], line: string) => {
  try {
    const probe = JSON.parse(line) as FenceProbe;
    if (probe.tag === "P4_FENCE_PROBE") events.push(probe);
  } catch {
    // Daemon diagnostics remain available from ProductionFixture on failure.
  }
};

export const parentStepKeyOf = (value: string): string => {
  const idx = value.indexOf(":ex:");
  return idx > 0 ? value.slice(0, idx) : value;
};

export const toolResultsForCall = (
  rows: ReadonlyArray<ToolResultRow>,
  callRef: string,
) => {
  const parentRef = parentStepKeyOf(callRef);
  return rows.flatMap((row) => {
    try {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      return payload.callRef === callRef || payload.callRef === parentRef
        ? [{ row, payload }]
        : [];
    } catch {
      return [];
    }
  });
};

export const rowsFor = (
  databaseFile: string,
  executionId: string,
  invocationId: string,
) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return {
      lease: db
        .prepare(
          "SELECT execution_id, generation, expires_at FROM execution_leases WHERE execution_id = ?",
        )
        .get(executionId) as LeaseRow | undefined,
      invocation: db
        .prepare(
          `SELECT invocation_id, execution_id, approval_id, tool_name,
                  tool_version, side_effect_semantics, arguments_json,
                  resolved_regions_json, result_ref, effect_admission_state,
                  settlement_json, settled_at, settlement_kind,
                  observation_format_version, observation_json, observation_sha256
             FROM tool_invocations WHERE execution_id = ?
            ORDER BY intent_at DESC LIMIT 1`,
        )
        .get(executionId) as InvocationRow | undefined,
      execution: db
        .prepare(
          "SELECT settlement_kind, settlement_json, settled_at FROM executions WHERE execution_id = ?",
        )
        .get(executionId) as
        | {
            settlement_kind: string | null;
            settlement_json: string | null;
            settled_at: string | null;
          }
        | undefined,
      action: db
        .prepare(
          `SELECT call_ref, state, observation_source_ref
             FROM agent_loop_step_actions
            WHERE execution_id = ? ORDER BY action_index DESC LIMIT 1`,
        )
        .get(executionId) as ActionRow | undefined,
      toolResults: db
        .prepare(
          `SELECT se.payload_json, se.source_kind, se.source_ref
             FROM session_entries se
             JOIN executions e ON e.session_id = se.session_id
            WHERE e.execution_id = ?
              AND se.item_type IN ('ToolResult', 'ControlResult')
            ORDER BY se.sequence`,
        )
        .all(executionId) as unknown as Array<ToolResultRow>,
      successfulObservations: db
        .prepare(
          `SELECT payload_json FROM session_entries
            WHERE source_kind = 'AgentLoopAction'
              AND item_type = 'ToolResult'
              AND json_extract(payload_json, '$.invocationId') = ?
              AND json_extract(payload_json, '$.status') = 'Succeeded'`,
        )
        .all(invocationId) as Array<{ readonly payload_json: string }>,
    };
  } finally {
    db.close();
  }
};

export const readExecutableApprovalBinding = (
  databaseFile: string,
  approvalId: string,
) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT a.approval_id, a.route_kind, a.project_id, a.workspace_id,
                a.execution_id, a.subject_ref, a.stable_action_id,
                a.action_version, a.side_effect_semantics, a.arguments_json,
                a.target_resource_space_ids_json, a.control_basis_digest,
                a.state, a.revision, a.binding_proven, a.logical_step_no,
                a.repair_attempt, a.action_index, a.logical_action_id,
                a.call_ref, a.tool_invocation_id, e.episode_kind, e.episode_ref,
                e.episode_revision, s.provider_turn_id,
                x.state AS action_state,
                x.action_kind, x.call_ref AS action_call_ref
           FROM action_approvals a
           JOIN executions e ON e.execution_id = a.execution_id
           JOIN agent_loop_step_actions x
             ON x.execution_id = a.execution_id
            AND x.logical_step_no = a.logical_step_no
            AND x.repair_attempt = a.repair_attempt
            AND (
              (
                x.route_kind = 'Executable'
                AND x.action_index = a.action_index
                AND x.logical_action_id = a.logical_action_id
                AND x.call_ref = a.call_ref
              )
              OR (
                x.route_kind = 'Control'
                AND x.action_kind = 'dispatch_executor'
                AND a.action_index >= 1000
                AND x.action_index = (a.action_index / 1000) - 1
                AND instr(a.logical_action_id, ':ex:') > 1
                AND x.logical_action_id = substr(a.logical_action_id, 1, instr(a.logical_action_id, ':ex:') - 1)
                AND instr(a.call_ref, ':ex:') > 1
                AND x.call_ref = substr(a.call_ref, 1, instr(a.call_ref, ':ex:') - 1)
              )
            )
           JOIN agent_loop_steps s
             ON s.execution_id = a.execution_id
            AND s.logical_step_no = a.logical_step_no
            AND s.repair_attempt = a.repair_attempt
          WHERE a.approval_id = ? AND a.route_kind = 'Executable'
            AND a.binding_proven = 1`,
      )
      .get(approvalId) as ExecutableApprovalBindingRow | undefined;
    if (row === undefined) {
      throw new Error(`P4 fence Executable approval ${approvalId} is absent`);
    }
    const executableApprovalCount = Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM action_approvals
              WHERE execution_id = ? AND route_kind = 'Executable'
                AND binding_proven = 1`,
          )
          .get(row.execution_id) as { readonly count: number }
      ).count,
    );
    return { row, executableApprovalCount };
  } finally {
    db.close();
  }
};

export const readApprovalSubjectRoute = (
  databaseFile: string,
  approvalId: string,
) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT route_kind, state, consumed_by, control_basis_digest
           FROM action_approvals WHERE approval_id = ?`,
      )
      .get(approvalId) as
      | {
          readonly route_kind: string;
          readonly state: string;
          readonly consumed_by: string | null;
          readonly control_basis_digest: string;
        }
      | undefined;
  } finally {
    db.close();
  }
};

export const readBindingForInvocation = (
  databaseFile: string,
  invocationId: string,
) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT canonical_binding_json, binding_sha256
           FROM tool_invocation_recovery_bindings WHERE invocation_id = ?`,
      )
      .get(invocationId) as
      | {
          readonly canonical_binding_json: string;
          readonly binding_sha256: string;
        }
      | undefined;
  } finally {
    db.close();
  }
};
