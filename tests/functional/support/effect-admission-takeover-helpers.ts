import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import type { ProductionFixture } from "./production-fixture.js";
import { waitForPublic } from "./public-client.js";

export interface Probe {
  readonly tag: "P4_FENCE_PROBE";
  readonly role: "old" | "new";
  readonly boundary: string;
  readonly executionId?: string;
  readonly invocationId?: string;
  readonly callRef?: string;
  readonly fencingGeneration?: number;
  readonly outcomeTag?: string;
  readonly definition?: {
    readonly version?: string;
    readonly hash?: string;
    readonly sideEffectSemantics?: string;
  };
  readonly registered?: boolean;
  readonly profile?: {
    readonly toolName?: string;
    readonly toolVersion?: string;
    readonly toolDefinitionHash?: string;
    readonly profileId?: string;
    readonly profileVersion?: string;
    readonly profileHash?: string;
    readonly profileProtocol?: string;
    readonly effectKey?: string;
  };
}

export interface ExecutableApprovalRow {
  readonly approval_id: string;
  readonly route_kind: string;
  readonly project_id: string;
  readonly workspace_id: string;
  readonly execution_id: string;
  readonly execution_workspace_id: string;
  readonly episode_kind: string;
  readonly episode_ref: string;
  readonly subject_ref: string;
  readonly stable_action_id: string;
  readonly action_version: string;
  readonly side_effect_semantics: string;
  readonly action_digest: string;
  readonly control_basis_digest: string;
  readonly arguments_json: string;
  readonly target_ref: string;
  readonly target_resource_space_ids_json: string;
  readonly state: string;
  readonly revision: number;
  readonly decided_at: string | null;
  readonly consumed_at: string | null;
  readonly consumed_by: string | null;
  readonly binding_proven: number;
  readonly tool_invocation_id: string;
  readonly logical_action_id: string;
  readonly call_ref: string;
  readonly action_kind: string;
  readonly action_route_kind: string;
  readonly action_state: string;
  readonly action_call_ref: string;
}

export interface RecoveryBindingRow {
  readonly binding_version: number;
  readonly canonical_binding_json: string;
  readonly binding_sha256: string;
}

export interface AdmissionRows {
  readonly lease:
    | { readonly execution_id: string; readonly generation: number }
    | undefined;
  readonly invocation:
    | {
        readonly invocation_id: string;
        readonly execution_id: string;
        readonly workspace_id: string;
        readonly tool_name: string;
        readonly tool_version: string;
        readonly arguments_json: string;
        readonly resolved_regions_json: string;
        readonly side_effect_semantics: string;
        readonly approval_id: string | null;
        readonly effect_admission_state: string;
        readonly settled_at: string | null;
        readonly settlement_kind: string | null;
      }
    | undefined;
  readonly execution:
    | {
        readonly settlement_kind: string | null;
        readonly settlement_json: string | null;
        readonly settled_at: string | null;
      }
    | undefined;
  readonly step:
    | {
        readonly logical_step_no: number;
        readonly repair_attempt: number;
        readonly provider_turn_id: string;
        readonly state: string;
        readonly next_action_index: number;
        readonly decoded_output_hash: string | null;
        readonly model_output_session_sequence: number | null;
      }
    | undefined;
  readonly steps: ReadonlyArray<{
    readonly logical_step_no: number;
    readonly repair_attempt: number;
    readonly provider_turn_id: string;
    readonly state: string;
    readonly next_action_index: number;
    readonly decoded_output_hash: string | null;
    readonly model_output_session_sequence: number | null;
  }>;
  readonly providerTurns: ReadonlyArray<{
    readonly provider_turn_id: string;
    readonly settled_at: string | null;
    readonly finish_reason: string | null;
  }>;
  readonly providerAttempts: ReadonlyArray<{
    readonly provider_turn_id: string;
    readonly attempt_no: number;
    readonly outcome: string;
    readonly settled_at: string | null;
  }>;
  readonly modelOutputSources: ReadonlyArray<{
    readonly sequence: number;
    readonly source_ref: string;
    readonly content_hash: string;
  }>;
  readonly action:
    | {
        readonly logical_action_id: string;
        readonly call_ref: string;
        readonly action_kind: string;
        readonly state: string;
        readonly disposition_json: string | null;
        readonly observation_source_ref: string | null;
      }
    | undefined;
  readonly toolResults: ReadonlyArray<{
    readonly source_kind: string | null;
    readonly source_ref: string;
    readonly payload_json: string;
  }>;
  readonly shellInvocationCount: number;
  readonly observations: ReadonlyArray<{
    readonly source_ref: string;
    readonly payload_json: string;
  }>;
  readonly workApproval:
    | { readonly route_kind: string; readonly state: string }
    | undefined;
  readonly executableApprovalCount: number;
  readonly executableApproval: ExecutableApprovalRow | undefined;
  readonly recoveryBinding: RecoveryBindingRow | undefined;
}

export const fnvDigest = (input: string): string => {
  let value = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    value ^= input.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, "0");
};

export const actionDigestOfInvocation = (input: {
  readonly toolName: string;
  readonly toolVersion: string;
  readonly argumentsJson: string;
}): string =>
  fnvDigest(`${input.toolName}@${input.toolVersion}:${input.argumentsJson}`);

export const fixtures: ProductionFixture[] = [];
export const EXECUTABLE_APPROVAL_ENTRY_KEY = /^eap:(.+):(\d+)$/u;
export const fenceChild = resolve(
  "tests/functional/support/tool-lease-fencing-child.mjs",
);

export const parentStepKeyOf = (value: string): string => {
  const idx = value.indexOf(":ex:");
  return idx > 0 ? value.slice(0, idx) : value;
};

const APPROVAL_ACTION_JOIN_SQL = `JOIN agent_loop_step_actions a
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
              )`;

export const readRows = (
  databaseFile: string,
  executionId: string,
  invocationId: string,
  callRef: string,
  workApprovalId: string,
  executableApprovalId: string,
): AdmissionRows => {
  const stepCallRef = parentStepKeyOf(callRef);
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    // Keep Invocation, Approval, lease and Execution in one SQLite view; the
    // recovery handoff updates them across adjacent transaction boundaries.
    db.exec("BEGIN");
    return {
      lease: db
        .prepare(
          "SELECT execution_id, generation FROM execution_leases WHERE execution_id = ?",
        )
        .get(executionId) as AdmissionRows["lease"],
      invocation: db
        .prepare(
          `SELECT invocation_id, execution_id, workspace_id, tool_name,
                  tool_version, arguments_json, resolved_regions_json,
                  side_effect_semantics,
                  approval_id, effect_admission_state,
                  settled_at, settlement_kind
             FROM tool_invocations WHERE invocation_id = ?`,
        )
        .get(invocationId) as AdmissionRows["invocation"],
      execution: db
        .prepare(
          "SELECT settlement_kind, settlement_json, settled_at FROM executions WHERE execution_id = ?",
        )
        .get(executionId) as AdmissionRows["execution"],
      step: db
        .prepare(
          `SELECT s.logical_step_no, s.repair_attempt, s.provider_turn_id,
                  s.state, s.next_action_index, s.decoded_output_hash,
                  s.model_output_session_sequence
             FROM agent_loop_steps s
             JOIN agent_loop_step_actions a
               ON a.execution_id = s.execution_id
              AND a.logical_step_no = s.logical_step_no
              AND a.repair_attempt = s.repair_attempt
            WHERE a.execution_id = ? AND a.call_ref = ?`,
        )
        .get(executionId, stepCallRef) as AdmissionRows["step"],
      steps: db
        .prepare(
          `SELECT logical_step_no, repair_attempt, provider_turn_id, state,
                  next_action_index, decoded_output_hash,
                  model_output_session_sequence
             FROM agent_loop_steps
            WHERE execution_id = ?
            ORDER BY logical_step_no, repair_attempt`,
        )
        .all(executionId)
        .map((row) => ({
          logical_step_no: Number(row.logical_step_no),
          repair_attempt: Number(row.repair_attempt),
          provider_turn_id: String(row.provider_turn_id),
          state: String(row.state),
          next_action_index: Number(row.next_action_index),
          decoded_output_hash:
            row.decoded_output_hash === null
              ? null
              : String(row.decoded_output_hash),
          model_output_session_sequence:
            row.model_output_session_sequence === null
              ? null
              : Number(row.model_output_session_sequence),
        })),
      providerTurns: db
        .prepare(
          `SELECT provider_turn_id, settled_at, finish_reason
             FROM provider_turns WHERE execution_id = ?
            ORDER BY provider_turn_id`,
        )
        .all(executionId)
        .map((row) => ({
          provider_turn_id: String(row.provider_turn_id),
          settled_at: row.settled_at === null ? null : String(row.settled_at),
          finish_reason:
            row.finish_reason === null ? null : String(row.finish_reason),
        })),
      providerAttempts: db
        .prepare(
          `SELECT a.provider_turn_id, a.attempt_no, a.outcome, a.settled_at
             FROM provider_attempts a
             JOIN provider_turns t USING (provider_turn_id)
            WHERE t.execution_id = ?
            ORDER BY a.provider_turn_id, a.attempt_no`,
        )
        .all(executionId)
        .map((row) => ({
          provider_turn_id: String(row.provider_turn_id),
          attempt_no: Number(row.attempt_no),
          outcome: String(row.outcome),
          settled_at: row.settled_at === null ? null : String(row.settled_at),
        })),
      modelOutputSources: db
        .prepare(
          `SELECT sequence, source_ref, content_hash
             FROM session_entries
            WHERE session_id = (
                    SELECT session_id FROM executions WHERE execution_id = ?
                  )
              AND item_type = 'AssistantMessage'
              AND source_kind = 'ProviderTurn'
            ORDER BY sequence`,
        )
        .all(executionId)
        .map((row) => ({
          sequence: Number(row.sequence),
          source_ref: String(row.source_ref),
          content_hash: String(row.content_hash),
        })),
      action: db
        .prepare(
          `SELECT logical_action_id, call_ref, action_kind, state,
                  disposition_json,
                  observation_source_ref
             FROM agent_loop_step_actions
            WHERE execution_id = ? AND call_ref = ?`,
        )
        .get(executionId, stepCallRef) as AdmissionRows["action"],
      toolResults: db
        .prepare(
          `SELECT se.source_kind, se.source_ref, se.payload_json
             FROM session_entries se
             JOIN executions e ON e.session_id = se.session_id
            WHERE e.execution_id = ?
              AND se.item_type IN ('ToolResult', 'ControlResult')
              AND json_extract(se.payload_json, '$.callRef') IN (?, ?)`,
        )
        .all(executionId, callRef, stepCallRef)
        .map((row) => {
          if (typeof row.payload_json !== "string") {
            throw new Error("ToolResult payload_json was not text");
          }
          return {
            source_kind:
              row.source_kind === null ? null : String(row.source_kind),
            source_ref: String(row.source_ref),
            payload_json: row.payload_json,
          };
        }),
      shellInvocationCount: (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM tool_invocations WHERE execution_id = ? AND tool_name = 'shell'",
          )
          .get(executionId) as { readonly count: number }
      ).count,
      observations: db
        .prepare(
          `SELECT se.source_ref, se.payload_json
             FROM session_entries se
             JOIN executions e ON e.session_id = se.session_id
            WHERE e.execution_id = ?
              AND se.source_kind = 'AgentLoopAction'
              AND se.entry_kind = 'Observation'
            ORDER BY se.sequence`,
        )
        .all(executionId)
        .map((row) => ({
          source_ref: String(row.source_ref),
          payload_json: String(row.payload_json),
        })),
      workApproval: db
        .prepare(
          "SELECT route_kind, state FROM action_approvals WHERE approval_id = ?",
        )
        .get(workApprovalId) as AdmissionRows["workApproval"],
      executableApprovalCount: (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM action_approvals WHERE route_kind = 'Executable' AND execution_id = ?",
          )
          .get(executionId) as { readonly count: number }
      ).count,
      executableApproval: db
        .prepare(
          `SELECT ap.approval_id, ap.route_kind, ap.project_id,
                  ap.workspace_id, ap.execution_id,
                  e.workspace_id AS execution_workspace_id,
                  e.episode_kind, e.episode_ref, ap.subject_ref,
                  ap.stable_action_id, ap.action_version,
                  ap.side_effect_semantics, ap.action_digest,
                  ap.control_basis_digest,
                  ap.arguments_json, ap.target_ref,
                  ap.target_resource_space_ids_json, ap.state, ap.revision,
                  ap.decided_at, ap.consumed_at, ap.consumed_by,
                  ap.binding_proven, ap.tool_invocation_id,
                  ap.logical_action_id, ap.call_ref,
                  a.action_kind, a.route_kind AS action_route_kind,
                  a.state AS action_state, a.call_ref AS action_call_ref
             FROM action_approvals ap
             JOIN executions e ON e.execution_id = ap.execution_id
             ${APPROVAL_ACTION_JOIN_SQL}
            WHERE ap.approval_id = ? AND ap.route_kind = 'Executable'`,
        )
        .get(executableApprovalId) as AdmissionRows["executableApproval"],
      recoveryBinding: db
        .prepare(
          `SELECT binding_version, canonical_binding_json, binding_sha256
             FROM tool_invocation_recovery_bindings WHERE invocation_id = ?`,
        )
        .get(invocationId) as AdmissionRows["recoveryBinding"],
    };
  } finally {
    db.close();
  }
};

export const readExecutableApprovalBinding = (
  databaseFile: string,
  approvalId: string,
): ExecutableApprovalRow | undefined => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT ap.approval_id, ap.route_kind, ap.project_id,
                ap.workspace_id, ap.execution_id,
                e.workspace_id AS execution_workspace_id,
                e.episode_kind, e.episode_ref, ap.subject_ref,
                ap.stable_action_id, ap.action_version,
                ap.side_effect_semantics, ap.action_digest,
                ap.control_basis_digest,
                ap.arguments_json, ap.target_ref,
                ap.target_resource_space_ids_json, ap.state, ap.revision,
                ap.decided_at, ap.consumed_at, ap.consumed_by,
                ap.binding_proven, ap.tool_invocation_id,
                ap.logical_action_id, ap.call_ref,
                a.action_kind, a.route_kind AS action_route_kind,
                a.state AS action_state, a.call_ref AS action_call_ref
           FROM action_approvals ap
           JOIN executions e ON e.execution_id = ap.execution_id
           ${APPROVAL_ACTION_JOIN_SQL}
          WHERE ap.approval_id = ? AND ap.route_kind = 'Executable'
            AND ap.binding_proven = 1`,
      )
      .get(approvalId) as ExecutableApprovalRow | undefined;
  } finally {
    db.close();
  }
};

export const recordProbe = (events: Probe[], line: string) => {
  try {
    const parsed = JSON.parse(line) as Probe;
    if (parsed.tag === "P4_FENCE_PROBE") events.push(parsed);
  } catch {
    // Preserve daemon diagnostics separately; unrelated output is not a probe.
  }
};

export const shellProfileEnvironment = (
  semantics: "Reconcilable" | "NonIdempotent",
): Record<string, string> =>
  semantics === "Reconcilable"
    ? { ARBOR_P4_FENCE_RECONCILABLE: "1" }
    : { ARBOR_P4_FENCE_NON_IDEMPOTENT: "1" };

export const assertShellProfileSnapshot = async (
  events: Probe[],
  role: "old" | "new",
  semantics: "Reconcilable" | "NonIdempotent",
): Promise<void> => {
  const snapshot = await waitForPublic(
    async () =>
      events.find(
        (event) =>
          event.role === role && event.boundary === "P4ShellDefinitionSnapshot",
      ),
    (event) => event !== undefined,
    20_000,
  );
  expect(snapshot?.definition).toMatchObject({
    version: "3",
    hash:
      semantics === "Reconcilable"
        ? "shell-v3-p4-fence-test-reconcilable"
        : "shell-v2-p4-lease-fencing",
    sideEffectSemantics: semantics,
  });
  const registrySnapshot = await waitForPublic(
    async () =>
      events.find(
        (event) =>
          event.role === role &&
          event.boundary === "P4TestReconciliationRegistrySnapshot",
      ),
    (event) => event !== undefined,
    20_000,
  );
  expect(registrySnapshot?.registered).toBe(semantics === "Reconcilable");
  if (semantics === "Reconcilable") {
    expect(registrySnapshot?.profile).toEqual({
      toolName: "shell",
      toolVersion: "3",
      toolDefinitionHash: "shell-v3-p4-fence-test-reconcilable",
      profileId: "p4-fence-test-reconciliation",
      profileVersion: "1",
      profileHash: createHash("sha256")
        .update("arbor-p4-fence-test-reconciliation-v1")
        .digest("hex"),
      profileProtocol: "p4-fence-test-reconciliation-v1",
      effectKey: "p4-fence-test:tinv_p4_fence_profile_probe",
    });
  } else {
    expect(registrySnapshot?.profile).toBeUndefined();
  }
};
