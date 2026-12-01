import {
  ExecutionId,
  ProjectId,
  parse,
  ToolInvocationId,
  WorkspaceId,
} from "@arbor/domain";
import {
  canonicalArgumentsDigestV1,
  canonicalizeRecoveryBindingV1,
  type RecoveryBindingV1,
  recoveryBindingV1Digest,
  sha256Hex,
  targetResourceIdentityDigestV1,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import type { SqlClient as SqlClientService } from "effect/unstable/sql/SqlClient";
import {
  layer,
  SandboxPolicyRequirementReadPortLive,
  TransactionPortLive,
} from "../src/index.js";

export const projectId = parse(ProjectId)(
  "prj_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const invocationId = parse(ToolInvocationId)(
  "tin_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const providerTurnId =
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1" as never;
export const logicalActionId = "action-sandbox-policy-required";
export const callRef = "call-sandbox-policy-required";
export const intentAt = "2026-10-19T10:00:00.000Z";
export const argumentsJson = '{"command":"pwd"}';
export const regions: ReadonlyArray<
  import("@arbor/domain").CanonicalResourceRegion
> = [];
export const episode = {
  _tag: "WorkEpisode" as const,
  workId: "wrk_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
  targetWorkRevision: 5 as never,
};
export const binding: RecoveryBindingV1 = {
  bindingVersion: 1,
  digestAlgorithm: "SHA-256",
  executionId,
  invocationId,
  providerTurnId,
  logicalStepNo: 2,
  repairAttempt: 0,
  logicalActionId,
  actionIndex: 1,
  callRef,
  toolName: "shell",
  toolVersion: "shell-v1",
  toolDefinitionHash: "a".repeat(64),
  sideEffectSemantics: "NonIdempotent",
  canonicalArgumentsDigest: canonicalArgumentsDigestV1(
    JSON.parse(argumentsJson),
  ),
  targetResourceIdentityDigest: targetResourceIdentityDigestV1(regions),
  resourceBoundaryRevision: 7,
  environmentRevision: "env-5",
  authoritySourceRevision: null,
  principalId: "user:operator",
  capability: null,
  permissionGrantRevisions: [],
  workspacePolicyRevision: 0,
  projectPolicyRevision: 0,
  controlBasisDigest: "b".repeat(64),
  approvalId: null,
  approvalSubject: null,
  approvalPreConsumeRevision: null,
  approvalConsumedRevision: null,
  approvalExpiresAt: null,
  approvalTargetDigest: null,
  approvalActionDigest: null,
  approvalConsumedBy: null,
  profileId: "sandbox-provider",
  profileVersion: "1",
  profileHash: "c".repeat(64),
  profileProtocol: "native-v1",
  effectKey: "effect-sandbox-policy-required",
};
export const bindingJson = canonicalizeRecoveryBindingV1(binding);
export const bindingDigest = recoveryBindingV1Digest(binding);
export const episodeJson = JSON.stringify(episode);

export const makeApp = () => {
  const infra = layer({ filename: ":memory:" });
  return Layer.mergeAll(
    infra,
    Layer.provide(TransactionPortLive, infra),
    Layer.provide(SandboxPolicyRequirementReadPortLive, infra),
  );
};

export const preIntentStaleMutations = [
  {
    name: "Action projectId",
    sql: "UPDATE executions SET project_id = 'prj-changed' WHERE execution_id = ?",
    params: [executionId],
    field: "ActionRevision",
  },
  {
    name: "Action workspaceId",
    sql: "UPDATE executions SET workspace_id = 'ws-changed' WHERE execution_id = ?",
    params: [executionId],
    field: "ActionRevision",
  },
  {
    name: "Action EpisodeBinding",
    sql: "UPDATE agent_execution_state SET episode_json = ? WHERE execution_id = ?",
    params: [
      JSON.stringify({
        ...episode,
        workId: "wrk_018f2b3c-4d5e-7abc-8def-0123456789a2",
      }),
      executionId,
    ],
    field: "ActionRevision",
  },
  {
    name: "Action logicalActionId",
    sql: "UPDATE agent_loop_step_actions SET logical_action_id = 'action-changed' WHERE logical_action_id = ?",
    params: [logicalActionId],
    field: "ActionRevision",
  },
  {
    name: "Action callRef",
    sql: "UPDATE agent_loop_step_actions SET call_ref = 'call-changed' WHERE logical_action_id = ?",
    params: [logicalActionId],
    field: "ActionRevision",
  },
  {
    name: "Action routeKind",
    sql: "UPDATE agent_loop_step_actions SET route_kind = 'Control' WHERE logical_action_id = ?",
    params: [logicalActionId],
    field: "ActionRevision",
  },
  {
    name: "Action toolName",
    sql: "UPDATE agent_loop_step_actions SET action_kind = 'read' WHERE logical_action_id = ?",
    params: [logicalActionId],
    field: "ActionRevision",
  },
  {
    name: "Action inputHash",
    sql: "UPDATE agent_loop_step_actions SET input_hash = ? WHERE logical_action_id = ?",
    params: ["f".repeat(64), logicalActionId],
    field: "ActionRevision",
  },
  {
    name: "Action revision",
    sql: "UPDATE agent_loop_step_actions SET revision = revision + 1 WHERE logical_action_id = ?",
    params: [logicalActionId],
    field: "ActionRevision",
  },
  {
    name: "Action state",
    sql: "UPDATE agent_loop_step_actions SET state = 'Applied' WHERE logical_action_id = ?",
    params: [logicalActionId],
    field: "ActionRevision",
  },
  {
    name: "Action ProviderTurnId",
    sql: "UPDATE agent_loop_steps SET provider_turn_id = ? WHERE execution_id = ?",
    params: [`ptn_${executionId}_1`, executionId],
    field: "ActionRevision",
  },
  {
    name: "Action step state",
    sql: "UPDATE agent_loop_steps SET state = 'OutputAccepted' WHERE execution_id = ?",
    params: [executionId],
    field: "ActionRevision",
  },
  {
    name: "Action cursor",
    sql: "UPDATE agent_loop_steps SET next_action_index = 2 WHERE execution_id = ?",
    params: [executionId],
    field: "ActionRevision",
  },
  {
    name: "Approval identity",
    sql: "UPDATE action_approvals SET approval_id = 'approval-changed' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval routeKind",
    sql: "UPDATE action_approvals SET route_kind = 'Control' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval projectId",
    sql: "UPDATE action_approvals SET project_id = 'prj-changed' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval workspaceId",
    sql: "UPDATE action_approvals SET workspace_id = 'ws-changed' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval ExecutionId",
    sql: "UPDATE action_approvals SET execution_id = 'exe-changed' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval actionIndex",
    sql: "UPDATE action_approvals SET action_index = 2 WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval logicalActionId",
    sql: "UPDATE action_approvals SET logical_action_id = 'action-changed' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval callRef",
    sql: "UPDATE action_approvals SET call_ref = 'call-changed' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval toolName",
    sql: "UPDATE action_approvals SET stable_action_id = 'read' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval toolVersion",
    sql: "UPDATE action_approvals SET action_version = 'shell-v2' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval arguments hash binding",
    sql: 'UPDATE action_approvals SET arguments_json = \'{"command":"different"}\' WHERE approval_id = ?',
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval state",
    sql: "UPDATE action_approvals SET state = 'Approved' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval revision",
    sql: "UPDATE action_approvals SET revision = revision + 1 WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval consumedBy",
    sql: "UPDATE action_approvals SET consumed_by = 'tin_018f2b3c-4d5e-7abc-8def-0123456789a2' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
  {
    name: "Approval expiresAt",
    sql: "UPDATE action_approvals SET expires_at = '2026-10-21T12:30:00.000Z' WHERE approval_id = ?",
    params: ["approval-exact"],
    field: "ExecutableApprovalRevision",
  },
] as const;

export const seedSchema = (sql: SqlClientService) =>
  Effect.gen(function* () {
    yield* sql.unsafe(`CREATE TABLE action_approvals (
      approval_id TEXT NOT NULL, route_kind TEXT NOT NULL,
      project_id TEXT, workspace_id TEXT, execution_id TEXT,
      logical_step_no INTEGER, repair_attempt INTEGER, action_index INTEGER,
      logical_action_id TEXT, call_ref TEXT, tool_invocation_id TEXT,
      stable_action_id TEXT, action_version TEXT, arguments_json TEXT,
      binding_proven INTEGER, state TEXT, revision INTEGER,
      expires_at TEXT, consumed_by TEXT
    )`);
    yield* sql.unsafe(`CREATE TABLE executions (
      project_id TEXT NOT NULL, execution_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL, episode_revision INTEGER NOT NULL,
      settled_at TEXT, stop_requested_at TEXT
    )`);
    yield* sql.unsafe(`CREATE TABLE agent_execution_state (
      execution_id TEXT NOT NULL, episode_json TEXT NOT NULL
    )`);
    yield* sql.unsafe(`CREATE TABLE tool_invocations (
      invocation_id TEXT NOT NULL, execution_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL, intent_at TEXT NOT NULL,
      recovery_binding_state TEXT NOT NULL, recovery_binding_sha256 TEXT,
      effect_admission_state TEXT NOT NULL, settled_at TEXT,
      tool_name TEXT NOT NULL, tool_version TEXT NOT NULL,
      side_effect_semantics TEXT NOT NULL, arguments_json TEXT NOT NULL,
      resolved_regions_json TEXT NOT NULL
    )`);
    yield* sql.unsafe(`CREATE TABLE tool_invocation_recovery_bindings (
      invocation_id TEXT NOT NULL, binding_version INTEGER NOT NULL,
      canonical_binding_json TEXT NOT NULL, binding_sha256 TEXT NOT NULL
    )`);
    yield* sql.unsafe(`CREATE TABLE tool_invocation_effect_attempts (
      invocation_id TEXT NOT NULL, attempt_no INTEGER NOT NULL,
      admission_state TEXT NOT NULL, side_effect_semantics TEXT NOT NULL,
      profile_id TEXT, profile_version TEXT, profile_hash TEXT,
      profile_protocol TEXT, effect_key TEXT, binding_sha256 TEXT
    )`);
    yield* sql.unsafe(`CREATE TABLE agent_loop_step_actions (
      execution_id TEXT NOT NULL, logical_step_no INTEGER NOT NULL,
      repair_attempt INTEGER NOT NULL, action_index INTEGER NOT NULL,
      logical_action_id TEXT NOT NULL, call_ref TEXT NOT NULL,
      route_kind TEXT NOT NULL, action_kind TEXT NOT NULL,
      input_hash TEXT NOT NULL, state TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0
    )`);
    yield* sql.unsafe(`CREATE TABLE agent_loop_steps (
      execution_id TEXT NOT NULL, logical_step_no INTEGER NOT NULL,
      repair_attempt INTEGER NOT NULL, provider_turn_id TEXT NOT NULL,
      state TEXT NOT NULL, next_action_index INTEGER NOT NULL
    )`);
    yield* sql.unsafe(`CREATE TABLE verifications (
      verification_id TEXT PRIMARY KEY, state TEXT NOT NULL
    )`);
    yield* sql.unsafe(`CREATE TABLE verification_executions (
      verification_id TEXT NOT NULL, execution_id TEXT NOT NULL
    )`);
    yield* sql.unsafe(`INSERT INTO executions VALUES (?,?,?,?,NULL,NULL)`, [
      projectId,
      executionId,
      workspaceId,
      6,
    ]);
    yield* sql.unsafe(`INSERT INTO agent_execution_state VALUES (?,?)`, [
      executionId,
      episodeJson,
    ]);
    yield* sql.unsafe(
      `INSERT INTO tool_invocations VALUES (?,?,?,?,?,?,?,NULL,?,?,?,?,?)`,
      [
        invocationId,
        executionId,
        workspaceId,
        intentAt,
        "Bound",
        bindingDigest,
        "NotAdmitted",
        "shell",
        "shell-v1",
        "NonIdempotent",
        argumentsJson,
        JSON.stringify(regions),
      ],
    );
    yield* sql.unsafe(
      `INSERT INTO tool_invocation_recovery_bindings VALUES (?,1,?,?)`,
      [invocationId, bindingJson, bindingDigest],
    );
    yield* sql.unsafe(
      `INSERT INTO tool_invocation_effect_attempts VALUES (?,0,'NotAdmitted','NonIdempotent',NULL,NULL,NULL,NULL,NULL,NULL)`,
      [invocationId],
    );
    yield* sql.unsafe(
      `INSERT INTO agent_loop_steps VALUES (?,?,?,?,'ActionsInProgress',1)`,
      [
        executionId,
        binding.logicalStepNo,
        binding.repairAttempt,
        providerTurnId,
      ],
    );
    yield* sql.unsafe(
      `INSERT INTO agent_loop_step_actions VALUES (?,?,?,?,?,?,'Executable','shell',?,'Pending',0)`,
      [
        executionId,
        binding.logicalStepNo,
        binding.repairAttempt,
        binding.actionIndex,
        logicalActionId,
        callRef,
        sha256Hex(argumentsJson),
      ],
    );
  });

export const seedPreIntentSchema = (sql: SqlClientService) =>
  Effect.gen(function* () {
    yield* sql.unsafe(`CREATE TABLE executions (
      project_id TEXT NOT NULL, execution_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL, episode_revision INTEGER NOT NULL,
      settled_at TEXT, stop_requested_at TEXT
    )`);
    yield* sql.unsafe(`CREATE TABLE agent_execution_state (
      execution_id TEXT NOT NULL, episode_json TEXT NOT NULL
    )`);
    yield* sql.unsafe(`CREATE TABLE agent_loop_steps (
      execution_id TEXT NOT NULL, logical_step_no INTEGER NOT NULL,
      repair_attempt INTEGER NOT NULL, provider_turn_id TEXT NOT NULL,
      state TEXT NOT NULL, next_action_index INTEGER NOT NULL
    )`);
    yield* sql.unsafe(`CREATE TABLE agent_loop_step_actions (
      execution_id TEXT NOT NULL, logical_step_no INTEGER NOT NULL,
      repair_attempt INTEGER NOT NULL, action_index INTEGER NOT NULL,
      logical_action_id TEXT NOT NULL, call_ref TEXT NOT NULL,
      route_kind TEXT NOT NULL, action_kind TEXT NOT NULL,
      input_hash TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL
    )`);
    yield* sql.unsafe(`CREATE TABLE action_approvals (
      approval_id TEXT NOT NULL, route_kind TEXT NOT NULL,
      project_id TEXT, workspace_id TEXT, execution_id TEXT,
      logical_step_no INTEGER, repair_attempt INTEGER, action_index INTEGER,
      logical_action_id TEXT, call_ref TEXT, tool_invocation_id TEXT,
      stable_action_id TEXT, action_version TEXT, arguments_json TEXT,
      binding_proven INTEGER, state TEXT, revision INTEGER,
      expires_at TEXT, consumed_by TEXT
    )`);
    yield* sql.unsafe(`CREATE TABLE tool_invocations (
      invocation_id TEXT NOT NULL, execution_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL, intent_at TEXT NOT NULL,
      recovery_binding_state TEXT NOT NULL, recovery_binding_sha256 TEXT,
      effect_admission_state TEXT NOT NULL, settled_at TEXT,
      tool_name TEXT NOT NULL, tool_version TEXT NOT NULL,
      side_effect_semantics TEXT NOT NULL, arguments_json TEXT NOT NULL,
      resolved_regions_json TEXT NOT NULL
    )`);
    yield* sql.unsafe(`CREATE TABLE tool_invocation_recovery_bindings (
      invocation_id TEXT NOT NULL, binding_version INTEGER NOT NULL,
      canonical_binding_json TEXT NOT NULL, binding_sha256 TEXT NOT NULL
    )`);
    yield* sql.unsafe(`CREATE TABLE tool_invocation_effect_attempts (
      invocation_id TEXT NOT NULL, attempt_no INTEGER NOT NULL,
      admission_state TEXT NOT NULL, side_effect_semantics TEXT NOT NULL,
      profile_id TEXT, profile_version TEXT, profile_hash TEXT,
      profile_protocol TEXT, effect_key TEXT, binding_sha256 TEXT
    )`);
    yield* sql.unsafe(`INSERT INTO executions VALUES (?,?,?,?,NULL,NULL)`, [
      projectId,
      executionId,
      workspaceId,
      6,
    ]);
    yield* sql.unsafe(`INSERT INTO agent_execution_state VALUES (?,?)`, [
      executionId,
      episodeJson,
    ]);
    yield* sql.unsafe(
      `INSERT INTO agent_loop_steps VALUES (?,?,?,?,'ActionsInProgress',1)`,
      [executionId, 2, 0, providerTurnId],
    );
    yield* sql.unsafe(
      `INSERT INTO agent_loop_step_actions VALUES (?,?,?,?,?,?,?,?,?,'Pending',3)`,
      [
        executionId,
        2,
        0,
        1,
        logicalActionId,
        callRef,
        "Executable",
        "shell",
        sha256Hex(argumentsJson),
      ],
    );
    yield* sql.unsafe(
      `INSERT INTO action_approvals VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,'Pending',0,?,NULL)`,
      [
        "approval-exact",
        "Executable",
        projectId,
        workspaceId,
        executionId,
        2,
        0,
        1,
        logicalActionId,
        callRef,
        invocationId,
        "shell",
        "shell-v1",
        argumentsJson,
        "2026-10-21T12:00:00.000Z",
      ],
    );
  });
