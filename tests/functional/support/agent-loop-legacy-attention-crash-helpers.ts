import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { decodeTurn } from "../../../packages/model-context/src/decode.js";
import {
  canonicalArgumentsDigestV1,
  canonicalizeRecoveryBindingV1,
  recoveryBindingV1Digest,
} from "../../../packages/ports/src/index.js";
import { expireExecutionLeaseAfterOwnerExitForQualification } from "./lease-qualification.js";
import type {
  CapturedProviderCall,
  ProductionFixture,
  ProviderResponseGate,
} from "./production-fixture.js";

export const boundaries = [
  "AH14BeforeLegacyAdoptionAttentionCommit",
  "AH14AfterLegacyAdoptionAttentionCommit",
] as const;

export const resolutionBoundaries = [
  "AH14BeforeLegacyAdoptionResolutionCommit",
  "AH14AfterLegacyAdoptionResolutionCommit",
] as const;

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export const seedExactActionDenial = (
  databaseFile: string,
  providerTurnId: string,
  executionId: string,
) => {
  const db = new DatabaseSync(databaseFile);
  try {
    const attempt = db
      .prepare(
        "SELECT canonical_event_prefix_json FROM provider_attempts WHERE provider_turn_id = ? AND outcome = 'Success' ORDER BY attempt_no DESC LIMIT 1",
      )
      .get(providerTurnId) as
      | { canonical_event_prefix_json?: string }
      | undefined;
    const turn = db
      .prepare(
        "SELECT manifest_json FROM model_context_manifests WHERE provider_turn_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(providerTurnId) as { manifest_json?: string } | undefined;
    if (
      attempt?.canonical_event_prefix_json === undefined ||
      turn?.manifest_json === undefined
    ) {
      throw new Error(
        "AH14 exact P4 seed lacks Provider event or manifest evidence",
      );
    }
    const decoded = decodeTurn(
      JSON.parse(attempt.canonical_event_prefix_json) as never,
    );
    if (!decoded.ok || decoded.output.toolInvocations.length !== 1) {
      throw new Error(
        "AH14 exact P4 seed requires one uniquely decoded tool action",
      );
    }
    const invocation = decoded.output.toolInvocations[0];
    if (invocation === undefined)
      throw new Error("AH14 decoded action is missing");
    const manifest = JSON.parse(turn.manifest_json) as {
      readonly toolRoutes?: ReadonlyArray<{
        readonly name: string;
        readonly route: string;
        readonly version?: string;
        readonly hash?: string;
      }>;
      readonly controlBasis?: unknown;
    };
    const matching =
      manifest.toolRoutes?.filter(
        (route) =>
          route.name === invocation.toolName && route.route === "Executable",
      ) ?? [];
    const route = matching[0];
    if (matching.length !== 1 || route?.version === undefined) {
      throw new Error("AH14 exact P4 seed lacks one executable route version");
    }
    const logicalActionId = `lac_${hash(
      JSON.stringify({
        executionId,
        providerTurnId,
        callRef: invocation.callRef,
        routeKind: route.route,
        actionKind: invocation.toolName,
      }),
    )}`;
    const invocationId = `tin_018f2b3c-4d5e-7abc-8def-${hash(
      JSON.stringify({ executionId, callRef: invocation.callRef }),
    ).slice(0, 12)}`;
    const binding = {
      bindingVersion: 1 as const,
      digestAlgorithm: "SHA-256" as const,
      executionId,
      invocationId,
      providerTurnId,
      logicalStepNo: 0,
      repairAttempt: 0,
      logicalActionId,
      actionIndex: 0,
      callRef: invocation.callRef,
      toolName: invocation.toolName,
      toolVersion: route.version,
      toolDefinitionHash: hash(route.hash ?? route.version),
      sideEffectSemantics: "ReadOnly" as const,
      canonicalArgumentsDigest: canonicalArgumentsDigestV1(
        JSON.parse(invocation.argumentsJson) as unknown,
      ),
      targetResourceIdentityDigest: "c".repeat(64),
      resourceBoundaryRevision: 0,
      environmentRevision: "0",
      authoritySourceRevision: null,
      principalId: "runtime:ah14-test",
      capability: null,
      permissionGrantRevisions: [],
      workspacePolicyRevision: 0,
      projectPolicyRevision: 0,
      controlBasisDigest: hash(JSON.stringify(manifest.controlBasis ?? {})),
      approvalId: null,
      approvalSubject: null,
      approvalPreConsumeRevision: null,
      approvalConsumedRevision: null,
      approvalExpiresAt: null,
      approvalTargetDigest: null,
      approvalActionDigest: null,
      approvalConsumedBy: null,
      profileId: null,
      profileVersion: null,
      profileHash: null,
      profileProtocol: null,
      effectKey: null,
    };
    const canonicalBindingJson = canonicalizeRecoveryBindingV1(
      binding as never,
    );
    const bindingSha256 = recoveryBindingV1Digest(binding as never);
    const argsSha256 = hash(invocation.argumentsJson);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `INSERT INTO tool_invocations (
           invocation_id, execution_id, workspace_id, tool_name, tool_version,
           side_effect_semantics, arguments_json, resolved_regions_json,
           approval_id, effect_admission_state, recovery_binding_state,
           recovery_binding_sha256, settlement_provenance,
           selected_attempt_no, selected_fact_id, intent_at, settled_at,
           settlement_kind, settlement_json, result_ref
         ) SELECT ?, ?, workspace_id, ?, ?, 'ReadOnly', ?, '[]', NULL,
                  'NotAdmitted', 'LegacyBindingUnproven', NULL, NULL, NULL,
                  NULL, '2026-10-17T00:00:00.000Z', NULL, NULL, NULL, NULL
             FROM executions WHERE execution_id = ?`,
      ).run(
        invocationId,
        executionId,
        invocation.toolName,
        route.version,
        invocation.argumentsJson,
        executionId,
      );
      db.prepare(
        `INSERT INTO tool_invocation_recovery_bindings (
           invocation_id, binding_version, canonical_binding_json,
           binding_sha256, created_at
         ) VALUES (?, 1, ?, ?, '2026-10-17T00:00:00.000Z')`,
      ).run(invocationId, canonicalBindingJson, bindingSha256);
      db.prepare(
        `UPDATE tool_invocations
            SET recovery_binding_state = 'Bound', recovery_binding_sha256 = ?
          WHERE invocation_id = ?`,
      ).run(bindingSha256, invocationId);
      db.prepare(
        `UPDATE tool_invocations
            SET settled_at = '2026-10-17T00:00:01.000Z',
                settlement_kind = 'Denied',
                settlement_json = '{"_tag":"Denied","projectionVersion":1,"reasonCode":"InvocationAuthorityDenied"}',
                settlement_provenance = 'Ordinary'
          WHERE invocation_id = ?`,
      ).run(invocationId);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return {
      invocationId,
      callRef: invocation.callRef,
      logicalActionId,
      argsSha256,
    };
  } finally {
    db.close();
  }
};

export const holdFirstWorkRead = (
  marker: string,
): {
  readonly beforeResponse: ProviderResponseGate;
  readonly waitUntilEntered: () => Promise<CapturedProviderCall>;
  readonly abort: () => void;
} => {
  let enteredResolve!: (call: CapturedProviderCall) => void;
  const entered = new Promise<CapturedProviderCall>((resolveEntered) => {
    enteredResolve = resolveEntered;
  });
  let abortResolve!: () => void;
  const aborted = new Promise<void>((resolveAbort) => {
    abortResolve = resolveAbort;
  });
  let held = false;
  return {
    beforeResponse: async (call) => {
      const tools = new Set(
        call.tools
          .map((tool) => tool.function?.name)
          .filter((name): name is string => name !== undefined),
      );
      if (
        !held &&
        tools.has("claim_completion") &&
        tools.has("read") &&
        JSON.stringify(call.messages).includes(marker)
      ) {
        held = true;
        enteredResolve(call);
        await aborted;
        return "abort";
      }
      return "respond";
    },
    waitUntilEntered: () => entered,
    abort: () => abortResolve(),
  };
};

export interface AttentionSnapshot {
  readonly step: ReadonlyArray<Record<string, unknown>>;
  readonly attempts: ReadonlyArray<Record<string, unknown>>;
  readonly actions: ReadonlyArray<Record<string, unknown>>;
  readonly p4Invocations: ReadonlyArray<Record<string, unknown>>;
  readonly outputs: ReadonlyArray<Record<string, unknown>>;
  readonly settlements: ReadonlyArray<Record<string, unknown>>;
  readonly facts: ReadonlyArray<Record<string, unknown>>;
  readonly failureEvents: ReadonlyArray<Record<string, unknown>>;
  readonly resolutionFacts: ReadonlyArray<Record<string, unknown>>;
  readonly resolutionEvents: ReadonlyArray<Record<string, unknown>>;
  readonly markers: ReadonlyArray<Record<string, unknown>>;
}

export const activeExecutionId = (
  databaseFile: string,
  workspaceId: string,
): string => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const row = db
      .prepare(
        "SELECT execution_id FROM executions WHERE workspace_id = ? AND settled_at IS NULL ORDER BY admitted_at DESC LIMIT 1",
      )
      .get(workspaceId) as { execution_id?: string } | undefined;
    if (row?.execution_id === undefined) {
      throw new Error(
        `AH14 active Work execution is missing for workspace ${workspaceId}`,
      );
    }
    return row.execution_id;
  } finally {
    db.close();
  }
};

export const expireLeaseAfterCrash = async (
  fixture: ProductionFixture,
  executionId: string,
) =>
  expireExecutionLeaseAfterOwnerExitForQualification({
    databaseFile: fixture.databaseFile,
    executionId,
    daemon: {
      crash: fixture.crash,
      snapshot: fixture.daemonProcessSnapshot,
    },
  });

export const snapshot = (
  databaseFile: string,
  providerTurnId: string,
  executionId: string,
): AttentionSnapshot => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return {
      step: db
        .prepare(
          "SELECT execution_id, logical_step_no, repair_attempt, provider_turn_id, state, revision, migration_provenance_json FROM agent_loop_steps WHERE provider_turn_id = ?",
        )
        .all(providerTurnId) as ReadonlyArray<Record<string, unknown>>,
      attempts: db
        .prepare(
          "SELECT provider_turn_id, attempt_no, outcome, success_evidence_version FROM provider_attempts WHERE provider_turn_id = ?",
        )
        .all(providerTurnId) as ReadonlyArray<Record<string, unknown>>,
      actions: db
        .prepare(
          "SELECT * FROM agent_loop_step_actions WHERE execution_id = ? ORDER BY action_index",
        )
        .all(executionId) as ReadonlyArray<Record<string, unknown>>,
      p4Invocations: db
        .prepare(
          "SELECT invocation_id, execution_id, effect_admission_state, settled_at FROM tool_invocations WHERE execution_id = ?",
        )
        .all(executionId) as ReadonlyArray<Record<string, unknown>>,
      outputs: db
        .prepare(
          "SELECT session_id, sequence, entry_kind, source_kind, source_ref FROM session_entries WHERE source_kind = 'ProviderTurn' AND source_ref = ?",
        )
        .all(providerTurnId) as ReadonlyArray<Record<string, unknown>>,
      settlements: db
        .prepare(
          "SELECT execution_id, settlement_kind, settled_at FROM executions WHERE execution_id = ?",
        )
        .all(executionId) as ReadonlyArray<Record<string, unknown>>,
      facts: db
        .prepare(
          "SELECT attention_fact_id, event_id, project_id, execution_id, workspace_id, provider_turn_id, logical_step_no, repair_attempt, failure_code, evidence_sha256, first_detected_at FROM legacy_adoption_attention_facts WHERE execution_id = ?",
        )
        .all(executionId) as ReadonlyArray<Record<string, unknown>>,
      failureEvents: db
        .prepare(
          "SELECT event_id, event_type, event_version, project_id, aggregate_ref, actor, caused_by_command_id, caused_by_event_id, correlation_ref, payload_json, occurred_at FROM domain_events WHERE event_type = 'LegacyAdoptionEvidenceEscalated' AND aggregate_ref = ?",
        )
        .all(executionId) as ReadonlyArray<Record<string, unknown>>,
      resolutionFacts: db
        .prepare(
          "SELECT resolution_fact_id, attention_fact_id, event_id, resolution_evidence_sha256, resolution_code, resolved_at FROM legacy_adoption_attention_resolution_facts WHERE execution_id = ?",
        )
        .all(executionId) as ReadonlyArray<Record<string, unknown>>,
      resolutionEvents: db
        .prepare(
          "SELECT event_id, event_type, event_version FROM domain_events WHERE event_type = 'LegacyAdoptionEvidenceResolved' AND aggregate_ref = ?",
        )
        .all(executionId) as ReadonlyArray<Record<string, unknown>>,
      markers: db
        .prepare(
          "SELECT project_id, attention_fact_id, workspace_id FROM legacy_adoption_attention_rows WHERE attention_fact_id IN (SELECT attention_fact_id FROM legacy_adoption_attention_facts WHERE execution_id = ?)",
        )
        .all(executionId) as ReadonlyArray<Record<string, unknown>>,
    };
  } finally {
    db.close();
  }
};
