import {
  ExecutionId,
  type LeaseGeneration,
  ProjectId,
  parse,
  SessionId,
  ToolInvocationId,
  WorkspaceId,
} from "@arbor/domain";
import {
  canonicalizeRecoveryBindingV1,
  type RecoveryBindingV1,
  recoveryBindingV1Digest,
  type ToolExecutionContext,
  type ToolInvocationIntent,
  verifyRecoveryBindingV1,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  layer,
  ToolInvocationStoreLive,
  ToolObservationEvidenceStoreLive,
  TransactionPortLive,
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
export const invocationId = parse(ToolInvocationId)(
  "tin_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const artifactId = "art_018f2b3c-4d5e-7abc-8def-0123456789a2";
export const workerId = "worker:p40";
export const incarnationId = "incarnation:p40";
export const now = "2026-10-11T00:00:01.000Z";

export const fence = {
  executionId,
  workerId,
  workerIncarnationId: incarnationId,
  fencingGeneration: 0 as LeaseGeneration,
} as NonNullable<ToolExecutionContext["executionFence"]>;

export const intent: ToolInvocationIntent = {
  invocationId,
  executionId,
  workspaceId,
  toolName: "write_once",
  toolVersion: "1",
  sideEffectSemantics: "Idempotent",
  argumentsJson: "{}",
  resolvedRegions: [],
  approvalId: null,
  intentAt: now,
};

export const authenticatedRnoEvidence = (factId: string) => {
  const binding: RecoveryBindingV1 = {
    bindingVersion: 1,
    digestAlgorithm: "SHA-256",
    executionId,
    invocationId,
    providerTurnId: "ptn_00000000-0000-7000-8000-000000000003" as never,
    logicalStepNo: 0,
    repairAttempt: 0,
    logicalActionId: "action-1",
    actionIndex: 0,
    callRef: "call-1",
    toolName: "patch",
    toolVersion: intent.toolVersion,
    toolDefinitionHash: "a".repeat(64),
    sideEffectSemantics: "Idempotent",
    canonicalArgumentsDigest: "b".repeat(64),
    targetResourceIdentityDigest: "c".repeat(64),
    resourceBoundaryRevision: 2,
    environmentRevision: "0",
    authoritySourceRevision: "authority-source",
    principalId: "user-1",
    capability: ["fs:write"],
    permissionGrantRevisions: [["pgr_1", 3]],
    workspacePolicyRevision: 4,
    projectPolicyRevision: 5,
    controlBasisDigest: "d".repeat(64),
    approvalId: null,
    approvalSubject: null,
    approvalPreConsumeRevision: null,
    approvalConsumedRevision: null,
    approvalExpiresAt: null,
    approvalTargetDigest: null,
    approvalActionDigest: null,
    approvalConsumedBy: null,
    profileId: "profile-1",
    profileVersion: "1",
    profileHash: "e".repeat(64),
    profileProtocol: "reconcile-v1",
    effectKey: "effect-key",
  };
  const canonicalJson = canonicalizeRecoveryBindingV1(binding);
  const bindingSha = recoveryBindingV1Digest(binding);
  const verifiedBinding = verifyRecoveryBindingV1({
    invocationId,
    canonicalJson,
    bindingSha256: bindingSha,
  });
  if (verifiedBinding === null)
    throw new Error("invalid recovery test binding");
  return {
    binding: verifiedBinding,
    attempt: {
      invocationId,
      attemptNo: 1 as const,
      admissionState: "MayHaveStarted" as const,
      bindingSha256: bindingSha,
      toolDefinitionHash: binding.toolDefinitionHash,
      sideEffectSemantics: binding.sideEffectSemantics,
      profileId: binding.profileId,
      profileVersion: binding.profileVersion,
      profileHash: binding.profileHash,
      profileProtocol: binding.profileProtocol,
      effectKey: binding.effectKey,
      admittedAt: now,
      admissionSource: "P39Admission" as const,
      admissionTimePrecision: "TransactionTimestamp" as const,
    },
    fact: {
      factId,
      invocationId,
      attemptNo: 1 as const,
      bindingSha256: bindingSha,
      profileHash: binding.profileHash,
      effectKey: binding.effectKey,
      factOrigin: "ProfileReconciliation" as const,
      legacyReason: null,
      factDisposition: "RecoveryInput" as const,
      outcome: "NotOccurred" as const,
      reasonCode: null,
      evidenceRef: "art_018f2b3c-4d5e-7abc-8def-0123456789a3",
      evidenceSha256: "c".repeat(64),
      resultRef: null,
      observedAt: now,
    },
  };
};

export const makeApp = (filename = ":memory:") => {
  const sqlite = layer({ filename });
  return Layer.mergeAll(
    sqlite,
    Layer.provide(TransactionPortLive, sqlite),
    Layer.provide(ToolInvocationStoreLive, sqlite),
    Layer.provide(ToolObservationEvidenceStoreLive, sqlite),
  );
};

export const bindIntent = (
  evidence = authenticatedRnoEvidence("f".repeat(64)),
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      `INSERT INTO tool_invocation_recovery_bindings (
      invocation_id, binding_version, canonical_binding_json,
      binding_sha256, created_at
    ) VALUES (?, 1, ?, ?, ?)`,
      [
        invocationId,
        evidence.binding.canonicalJson,
        evidence.binding.bindingSha256,
        now,
      ],
    );
    yield* sql.unsafe(
      `UPDATE tool_invocations
        SET recovery_binding_state = 'Bound', recovery_binding_sha256 = ?
      WHERE invocation_id = ?`,
      [evidence.binding.bindingSha256, invocationId],
    );
  });

export const seedWorkspaceExecution = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(
        `INSERT INTO projects (
      project_id, name, root_workspace_id, project_policy,
      project_policy_revision, default_configuration, environment_ref,
      lifecycle, revision, created_at, updated_at
    ) VALUES (?, 'P40', ?, '{}', 0, '{}', 'local', 'Open', 0, 't0', 't0')`,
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
        [executionId, workerId, incarnationId],
      );
    }),
  );
});
