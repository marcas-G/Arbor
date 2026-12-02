import {
  ExecutionId,
  type LeaseGeneration,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  type ToolInvocationId,
  WorkspaceId,
} from "@arbor/domain";
import {
  sha256Hex,
  type ToolExecutionContext,
  type ToolInvocationIntent,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  layer,
  runMigrations,
  ToolInvocationStoreLive,
  TransactionPortLive,
  V31_MIGRATIONS,
  V36_MIGRATIONS,
} from "../src/index.js";

export const projectId = parse(ProjectId)(
  "prj_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const sessionId = parse(SessionId)(
  "ses_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const invocationA =
  "tin_018f2b3c-4d5e-7abc-8def-0123456789a1" as ToolInvocationId;
export const invocationB =
  "tin_118f2b3c-4d5e-7abc-8def-0123456789a1" as ToolInvocationId;
export const invocationC =
  "tin_218f2b3c-4d5e-7abc-8def-0123456789a1" as ToolInvocationId;
export const invocationE =
  "tin_318f2b3c-4d5e-7abc-8def-0123456789a1" as ToolInvocationId;
export const invocationF =
  "tin_418f2b3c-4d5e-7abc-8def-0123456789a1" as ToolInvocationId;
export const invocationG =
  "tin_518f2b3c-4d5e-7abc-8def-0123456789a1" as ToolInvocationId;
export const approvalId = "apr_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const executableApprovalId = "eap_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const unprovenExecutableHistoryId =
  "eap_legacy_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const nullSourceConsumedApprovalId =
  "iap_null_source_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const workerId = "worker:ah7-dg03";
export const workerIncarnationId = "incarnation:ah7-dg03";
export const fence = {
  executionId,
  workerId,
  workerIncarnationId,
  fencingGeneration: 0 as LeaseGeneration,
} as NonNullable<ToolExecutionContext["executionFence"]>;
export const fenceNow = "2026-10-11T00:00:01.000Z";
export const intent = (
  id: ToolInvocationId,
  withApproval: boolean,
  approvalRef = approvalId,
  toolName = "write_once",
): ToolInvocationIntent => ({
  invocationId: id,
  executionId,
  workspaceId,
  toolName,
  toolVersion: "1",
  sideEffectSemantics: "NonIdempotent",
  argumentsJson: "{}",
  resolvedRegions: [],
  approvalId: withApproval ? approvalRef : null,
  intentAt: fenceNow,
});

export const nativeSourceIdentity = {
  executionId,
  providerTurnId: parse(ProviderTurnId)(
    "ptn_018f2b3c-4d5e-7abc-8def-0123456789a2",
  ),
  logicalStepNo: 0,
  repairAttempt: 0,
  logicalActionId: "lac_native_process_denial",
  actionIndex: 0,
  callRef: "call_native_process_denial",
};

export const seedNativeAction = (toolName: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      `INSERT INTO agent_loop_steps (
        execution_id, logical_step_no, repair_attempt, provider_turn_id,
        state, revision, updated_at
      ) VALUES (?, 0, 0, ?, 'ActionsInProgress', 0, ?)`,
      [executionId, nativeSourceIdentity.providerTurnId, fenceNow],
    );
    yield* sql.unsafe(
      `INSERT INTO agent_loop_step_actions (
        execution_id, logical_step_no, repair_attempt, action_index,
        logical_action_id, call_ref, route_kind, action_kind, input_hash,
        state, revision, updated_at
      ) VALUES (?, 0, 0, 0, ?, ?, 'Executable', ?, ?, 'Pending', 0, ?)`,
      [
        executionId,
        nativeSourceIdentity.logicalActionId,
        nativeSourceIdentity.callRef,
        toolName,
        sha256Hex("{}"),
        fenceNow,
      ],
    );
  });

export const makeApp = () => {
  const sqlite = layer({ filename: ":memory:" });
  return Layer.mergeAll(
    sqlite,
    Layer.provide(TransactionPortLive, sqlite),
    Layer.provide(ToolInvocationStoreLive, sqlite),
  );
};

export const seedExecution = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(
        `INSERT INTO projects (
          project_id, name, root_workspace_id, project_policy,
          project_policy_revision, default_configuration, environment_ref,
          lifecycle, revision, created_at, updated_at
        ) VALUES (?, 'AH7 DG03', ?, '{}', 0, '{}', 'local', 'Open', 0, 't0', 't0')`,
        [projectId, workspaceId],
      );
      yield* sql.unsafe(
        `INSERT INTO sessions (
          session_id, binding_kind, workspace_id, execution_id,
          context_epoch, created_at
        ) VALUES (?, 'WorkspacePrimary', ?, NULL, 0, 't0')`,
        [sessionId, workspaceId],
      );
      yield* sql.unsafe(
        `INSERT INTO workspaces (
          workspace_id, project_id, parent_workspace_id, name,
          responsibility_definition, responsibility_revision,
          resource_boundary, resource_boundary_revision, agent_binding,
          primary_session_id, current_work_id, workspace_policy,
          workspace_policy_revision, revision, lifecycle, created_at, updated_at
        ) VALUES (?, ?, NULL, 'root', '{}', 0, '{}', 0, '{}', ?, NULL, '{}', 0, 0, 'Active', 't0', 't0')`,
        [workspaceId, projectId, sessionId],
      );
      yield* sql.unsafe(
        `INSERT INTO executions (
          execution_id, project_id, binding_kind, workspace_id,
          episode_kind, episode_ref, episode_revision, parent_execution_id,
          mission, session_id, admitted_at, stop_requested_at,
          settlement_kind, settlement_json, settled_at
        ) VALUES (?, ?, 'execution_bound', ?, NULL, NULL, NULL, NULL,
          'fixture', ?, 't0', NULL, NULL, NULL, NULL)`,
        [executionId, projectId, workspaceId, sessionId],
      );
      yield* sql.unsafe(
        `INSERT INTO execution_leases (
          execution_id, worker_id, worker_incarnation_id, generation,
          expires_at, updated_at
        ) VALUES (?, ?, ?, 0, '2999-01-01T00:00:00.000Z', 't0')`,
        [executionId, workerId, workerIncarnationId],
      );
    }),
  );
});

export const seedApproval = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.unsafe(
    `INSERT INTO invocation_approvals (
      approval_id, tool_name, tool_version, action_digest,
      target_resource_space_ids_json, control_basis_digest, expires_at, consumed_by
    ) VALUES (?, 'write_once', '1', 'digest', '[]', 'basis',
      '2999-01-01T00:00:00.000Z', NULL)`,
    [approvalId],
  );
});

export const seedExecutableApproval = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.unsafe(
    `INSERT INTO action_approvals (
      approval_id, route_kind, project_id, workspace_id, execution_id,
      subject_ref, stable_action_id, action_version, side_effect_semantics,
      action_digest, arguments_json, target_ref, target_resource_space_ids_json,
      control_basis_digest, state, revision, requested_at, expires_at,
      decided_at, decided_by, decision_reason, consumed_at, consumed_by,
      binding_proven, source_state
    ) VALUES (?, 'Executable', ?, ?, ?, 'Execution:exe_ah7_dg03', 'write_once', '1',
      'NonIdempotent', 'digest-eap', '{}', 'workspace', '[]', 'basis-eap',
      'Approved', 1, 't0', '2999-01-01T00:00:00.000Z', 't0', 'human:test',
      NULL, NULL, NULL, 1, 'Approved')`,
    [executableApprovalId, projectId, workspaceId, executionId],
  );
});

export const seedUnprovenExecutableHistory = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.unsafe(
    `INSERT INTO action_approvals (
      approval_id, route_kind, project_id, workspace_id, execution_id,
      subject_ref, stable_action_id, action_version, side_effect_semantics,
      action_digest, arguments_json, target_ref, target_resource_space_ids_json,
      control_basis_digest, state, revision, requested_at, expires_at,
      decided_at, decided_by, decision_reason, consumed_at, consumed_by,
      binding_proven, source_state
    ) VALUES (?, 'Executable', ?, ?, ?, 'Execution:exe_ah7_dg03', 'write_once', '1',
      'NonIdempotent', 'digest-unproven-eap-history', '{}', 'filesystem',
      '["filesystem"]', 'basis-unproven-eap-history', 'Expired', 1,
      't0', '1970-01-01T00:00:00.000Z', NULL, NULL,
      'MigrationUnprovableSubject', NULL, NULL, 0, 'Approved')`,
    [unprovenExecutableHistoryId, projectId, workspaceId, executionId],
  );
});

export const seedNullSourceConsumedApproval = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.unsafe(
    `INSERT INTO action_approvals (
      approval_id, route_kind, project_id, workspace_id, execution_id,
      subject_ref, stable_action_id, action_version, side_effect_semantics,
      action_digest, arguments_json, target_ref, target_resource_space_ids_json,
      control_basis_digest, state, revision, requested_at, expires_at,
      decided_at, decided_by, decision_reason, consumed_at, consumed_by,
      binding_proven, source_state
    ) VALUES (?, 'Executable', NULL, NULL, NULL, 'legacy:unbound',
      'write_once', '1', 'LegacyUnknown', 'digest-null-consumed', '{}', '[]',
      '[]', 'basis-null-consumed', 'Consumed', 2, 't0',
      '2999-01-01T00:00:00.000Z', 't0', 'human:test', NULL, 't0', ?, 0, NULL)`,
    [nullSourceConsumedApprovalId, invocationG],
  );
});

export const earlyMigrations = () => V31_MIGRATIONS;

/** Seed the genuine early-era approval, then apply the full P31→P35→P36 chain. */
export const prepareWithLegacyApproval = Effect.gen(function* () {
  yield* runMigrations(V31_MIGRATIONS);
  yield* seedExecution;
  yield* seedApproval;
  yield* runMigrations(V36_MIGRATIONS);
});
