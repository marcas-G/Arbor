import { createHash } from "node:crypto";
import {
  type AssignWorkPayload,
  type CreateProjectPayload,
  type GatewayEnvelope,
  semanticRequestFingerprint,
  type VerifiedCommandAuthority,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  type CommandSubmissionContext,
  ContextEpochNumber,
  ExecutionId,
  encodeSandboxAuthorityBundleV2,
  encodeSandboxAuthorityHighWaterV2,
  encodeSandboxOperatorPolicyConfigV1,
  makeProjectPolicy,
  makeWorkspacePolicy,
  PermissionGrantId,
  Principal,
  ProjectId,
  parse,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";

export const projectId = parse(ProjectId)(
  "prj_018f2b3c-4d5e-7abc-8def-0123456789ab",
);
export const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789ab",
);
export const sessionId = parse(SessionId)(
  "ses_018f2b3c-4d5e-7abc-8def-0123456789ab",
);
export const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789ab");
export const exe1 = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const exe2 = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a2",
);
export const actor = parse(Actor)("user:test");
export const principal = parse(Principal)("user:test");
export const context: CommandSubmissionContext = {
  _tag: "System",
  principal,
  causationRef: "c",
};
export const sandboxDecisionPrincipal = parse(Principal)(
  "user:sandbox-decider",
);
export const sandboxDecisionActor = parse(Actor)(
  String(sandboxDecisionPrincipal),
);
export const sandboxGrantId = parse(PermissionGrantId)(
  "pgr_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const shellGrantId = parse(PermissionGrantId)(
  "pgr_018f2b3c-4d5e-7abc-8def-0123456789a2",
);

export const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

export const sandboxAuthorityFixture = (() => {
  const issuerConfig = {
    version: 1 as const,
    revision: 1,
    issuers: [principal],
  };
  const issuerConfigJson = JSON.stringify(issuerConfig);
  const operatorConfig = {
    version: 1 as const,
    revision: 1,
    environmentAllowlist: ["PATH"],
    limitsByProfile: (
      ["ReadOnly", "WorkspaceWrite", "FullAccess"] as const
    ).map((profile) => ({
      profile,
      limits: {
        wallTimeMs: 60_000,
        stdoutBytes: 8192,
        stderrBytes: 8192,
        processCount: 8,
        memoryBytes: 134_217_728,
        cpuTimeMs: 30_000,
      },
    })),
    trustedLocalRuntimeVersion: "builtin-v1" as const,
  };
  const operatorConfigJson =
    encodeSandboxOperatorPolicyConfigV1(operatorConfig);
  const providerRegistry = { version: 1 as const, revision: 1, entries: [] };
  const providerRegistryJson = JSON.stringify(providerRegistry);
  const bundle = {
    version: 2 as const,
    sourceIdentity: "host:p5-slice-current-schema",
    bundleRevision: 1,
    issuerConfigRevision: issuerConfig.revision,
    issuerConfigDigest: sha256(issuerConfigJson),
    issuerConfig,
    operatorConfigRevision: operatorConfig.revision,
    operatorConfigDigest: sha256(operatorConfigJson),
    operatorConfig,
    providerRegistryRevision: providerRegistry.revision,
    providerRegistryDigest: sha256(providerRegistryJson),
    providerRegistry,
  };
  const canonicalJson = encodeSandboxAuthorityBundleV2(bundle);
  const bundleDigest = sha256(canonicalJson);
  const highWaterJson = encodeSandboxAuthorityHighWaterV2({
    version: 2,
    sourceIdentity: bundle.sourceIdentity,
    bundleRevision: bundle.bundleRevision,
    bundleDigest,
    issuerConfigRevision: bundle.issuerConfigRevision,
    issuerConfigDigest: bundle.issuerConfigDigest,
    operatorConfigRevision: bundle.operatorConfigRevision,
    operatorConfigDigest: bundle.operatorConfigDigest,
    providerRegistryRevision: bundle.providerRegistryRevision,
    providerRegistryDigest: bundle.providerRegistryDigest,
  });
  return {
    bundle,
    bundleDigest,
    source: {
      readVerifiedSandboxAuthorityBundle: () =>
        Effect.succeed({
          sourceIdentity: bundle.sourceIdentity,
          canonicalJson,
        }),
      readSandboxAuthorityHighWater: () => Effect.succeed(highWaterJson),
      commitSandboxAuthorityHighWater: () => Effect.succeed(false),
      appendSandboxAuthorityAudit: () => Effect.succeed(true),
    },
  };
})();

const definition = {
  purpose: "p",
  ownedResponsibilities: [],
  obligations: [],
  includes: [],
  excludes: [],
  interfaces: [],
};

export const projectPayload = (
  resourceSelection: CreateProjectPayload["rootWorkspace"]["resourceSelection"],
): CreateProjectPayload => ({
  name: "Arbor",
  revision: parse(Revision)(0),
  projectPolicy: makeProjectPolicy(),
  projectPolicyRevision: parse(Revision)(0),
  defaultConfiguration: {},
  environmentRef: "local",
  rootWorkspaceId: workspaceId,
  primarySession: {
    sessionId,
    contextEpoch: parse(ContextEpochNumber)(0),
  },
  rootWorkspace: {
    name: "root",
    responsibilityDefinition: definition,
    responsibilityRevision: parse(ResponsibilityRevision)(0),
    resourceSelection,
    agentBinding: responsibilityBound(workspaceId),
    workspacePolicy: makeWorkspacePolicy(),
    workspacePolicyRevision: parse(Revision)(0),
    revision: parse(Revision)(0),
  },
});

export const workPayload: AssignWorkPayload = {
  workId,
  workspaceId,
  expectedWorkspaceRevision: parse(Revision)(0),
  objective: "ship the slice",
  why: "P5",
  constraints: [],
  completionExpectation: "done",
  verificationMission: { goal: "g", criteria: [], riskRequirements: [] },
  provenance: { predecessorWorkId: null, reason: "initial" },
  revision: parse(WorkRevision)(0),
};

export const commandId = (suffix: string) =>
  parse(CommandId)(`cmd_018f2b3c-4d5e-7abc-8def-0123456789a${suffix}`);

export const sliceAuthority = (
  tag: "CreateProjectAuthority" | "AssignWorkAuthority",
  payload: CreateProjectPayload | AssignWorkPayload,
  id: CommandId,
): VerifiedCommandAuthority =>
  ({
    _tag: tag,
    principal,
    commandId: id,
    semanticRequestFingerprint: semanticRequestFingerprint({
      commandType:
        tag === "CreateProjectAuthority" ? "CreateProject" : "AssignWork",
      projectId,
      actor,
      schemaVersion: tag === "CreateProjectAuthority" ? "2" : "1",
      payload,
    }),
    projectId,
    ...(tag === "AssignWorkAuthority"
      ? { targetWorkspaceId: workspaceId }
      : {}),
  }) as VerifiedCommandAuthority;

export const envelope = <P>(
  commandType: string,
  payload: P,
  id: CommandId,
): GatewayEnvelope<P> => ({
  commandType,
  commandId: id,
  projectId,
  actor,
  issuedAt: "t",
  payload,
});

const wait = (reason: string) => [
  {
    _tag: "ToolCallProposed" as const,
    callRef: "c",
    toolName: "wait",
    argumentsJson: JSON.stringify({
      reason,
      waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
    }),
  },
  { _tag: "TurnCompleted" as const, finishReason: "ToolCall" as const },
];

export const turns = [
  [
    {
      _tag: "ToolCallProposed" as const,
      callRef: "d1",
      toolName: "dispatch_executor",
      argumentsJson: JSON.stringify({
        mode: "WarmMain",
        goal: "Run `echo hello` in the workspace and report exitCode",
      }),
    },
    { _tag: "TurnCompleted" as const, finishReason: "ToolCall" as const },
  ],
  [
    {
      _tag: "ToolCallProposed" as const,
      callRef: "c1",
      toolName: "shell",
      argumentsJson: JSON.stringify({
        command: "echo hello",
        cwd: { mount: "workspace", path: "." },
      }),
    },
    { _tag: "TurnCompleted" as const, finishReason: "ToolCall" as const },
  ],
  [
    {
      _tag: "ToolCallProposed" as const,
      callRef: "c1",
      toolName: "shell",
      argumentsJson: JSON.stringify({
        command: "echo hello",
        cwd: { mount: "workspace", path: "." },
      }),
    },
    { _tag: "TurnCompleted" as const, finishReason: "ToolCall" as const },
  ],
  [
    {
      _tag: "TextDelta" as const,
      text: 'Ran echo hello with {"exitCode":0,"stdout":"hello\\n"}',
    },
    { _tag: "TurnCompleted" as const, finishReason: "Stop" as const },
  ],
  wait("wait for the first wake"),
  wait("wait for the second wake"),
];

export interface SliceAcceptanceResult {
  created: string;
  assigned: string;
  selections: ReadonlyArray<string>;
  focus: string;
  decision: string;
  firstAdmit: string;
  conflict: string;
  firstSettlement: { _tag: string; result?: { _tag: string } };
  secondSettlement: { _tag: string; result?: { _tag: string } };
  invocations: ReadonlyArray<{
    tool_name: string;
    arguments_json: string;
    resolved_regions_json: string;
    settlement_kind: string | null;
  }>;
  toolEvidenceRows: ReadonlyArray<{
    tool_name: string;
    effect_admission_state: string;
    recovery_binding_state: string;
    settlement_kind: string | null;
    settlement_tag: string | null;
    observation_format_version: string | null;
    observation_tag: string | null;
    observation_storage_type: string | null;
    observation_json_bytes: number | null;
    observation_sha_length: number | null;
    observation_sha_is_lower_hex: number;
    binding_tool_definition_hash_length: number | null;
    binding_tool_definition_hash_is_lower_hex: number | null;
  }>;
  waitsAfterYield: number;
  woken: string;
  waitsAfterWake: number;
  works: ReadonlyArray<{ lifecycle: string }>;
  executions: ReadonlyArray<{
    execution_id: string;
    session_id: string;
    settlement_kind: string | null;
  }>;
  entries: ReadonlyArray<{ entry_kind: string; payload_json: string }>;
  verificationTables: ReadonlyArray<string>;
}

export const readFirstExecutionDiagnostics = Effect.fn(
  "readFirstExecutionDiagnostics",
)(function* (
  executionId: ExecutionId,
  firstSettlement: { _tag: string; result?: { _tag: string } },
) {
  const sql = yield* SqlClient;
  const settlementRows = yield* sql.unsafe<{
    settlement_kind: string | null;
    settlement_tag: string | null;
    reconciliation_tag: string | null;
    invocation_ref_count: number | null;
  }>(
    `SELECT settlement_kind,
            json_extract(settlement_json, '$._tag') AS settlement_tag,
            json_extract(settlement_json, '$.reconciliation._tag') AS reconciliation_tag,
            json_array_length(settlement_json, '$.reconciliation.invocationRefs') AS invocation_ref_count
       FROM executions WHERE execution_id = ?`,
    [executionId],
  );
  const toolEvidenceRows = yield* sql.unsafe<{
    tool_name: string;
    effect_admission_state: string;
    recovery_binding_state: string;
    settlement_kind: string | null;
    settlement_tag: string | null;
    observation_format_version: string | null;
    observation_tag: string | null;
    observation_storage_type: string | null;
    observation_json_bytes: number | null;
    observation_sha_length: number | null;
    observation_sha_is_lower_hex: number | null;
    binding_tool_definition_hash_length: number | null;
    binding_tool_definition_hash_is_lower_hex: number | null;
  }>(
    `SELECT tool_name, effect_admission_state, recovery_binding_state,
            settlement_kind,
            json_extract(settlement_json, '$._tag') AS settlement_tag,
            observation_format_version,
            json_extract(CAST(observation_json AS TEXT), '$._tag') AS observation_tag,
            typeof(observation_json) AS observation_storage_type,
            length(observation_json) AS observation_json_bytes,
            length(observation_sha256) AS observation_sha_length,
            observation_sha256 NOT GLOB '*[^0-9a-f]*' AS observation_sha_is_lower_hex,
            (SELECT length(a.tool_definition_hash)
               FROM tool_invocation_effect_attempts AS a
              WHERE a.invocation_id = tool_invocations.invocation_id
                AND a.attempt_no = 0) AS binding_tool_definition_hash_length,
            (SELECT a.tool_definition_hash NOT GLOB '*[^0-9a-f]*'
               FROM tool_invocation_effect_attempts AS a
              WHERE a.invocation_id = tool_invocations.invocation_id
                AND a.attempt_no = 0) AS binding_tool_definition_hash_is_lower_hex
       FROM tool_invocations WHERE execution_id = ? ORDER BY invocation_id`,
    [executionId],
  );
  const sandboxDiagnostic = yield* sql.unsafe<{
    stop_requested_at: string | null;
    action_state: string | null;
    action_disposition: string | null;
    policy_result_json: string | null;
    pending_requirement_count: number;
    unavailable_fact_count: number;
  }>(
    `SELECT e.stop_requested_at,
            a.state AS action_state,
            a.disposition_json AS action_disposition,
            (SELECT c.result_json
               FROM sandbox_policy_decisions AS d
               JOIN commands AS c
                 ON c.command_id = d.decision_command_id
              WHERE d.execution_id = e.execution_id
              ORDER BY d.policy_revision DESC LIMIT 1) AS policy_result_json,
            (SELECT COUNT(*) FROM tool_invocations
              WHERE execution_id = e.execution_id
                AND effect_admission_state = 'NotAdmitted'
                AND settled_at IS NULL) AS pending_requirement_count,
            (SELECT COUNT(*) FROM sandbox_provider_unavailable_facts
              WHERE execution_id = e.execution_id) AS unavailable_fact_count
       FROM executions AS e
       LEFT JOIN agent_loop_step_actions AS a
         ON a.execution_id = e.execution_id AND a.action_index = 0
      WHERE e.execution_id = ?`,
    [executionId],
  );
  const readmissionDiagnostic = {
    firstSettlement: {
      tag: firstSettlement._tag,
      resultTag:
        firstSettlement._tag === "Completed"
          ? (firstSettlement.result?._tag ?? null)
          : null,
    },
    executionSettlement: settlementRows[0] ?? null,
    toolInvocations: toolEvidenceRows,
    sandbox: sandboxDiagnostic[0] ?? null,
  };
  return { toolEvidenceRows, readmissionDiagnostic };
});

export const readFinalSliceTables = Effect.fn("readFinalSliceTables")(
  function* (targetWorkId: WorkId, targetSessionId: SessionId) {
    const sql = yield* SqlClient;
    const works = yield* sql.unsafe<{ lifecycle: string }>(
      "SELECT lifecycle FROM works WHERE work_id = ?",
      [targetWorkId],
    );
    const executions = yield* sql.unsafe<{
      execution_id: string;
      session_id: string;
      settlement_kind: string | null;
    }>(
      "SELECT execution_id, session_id, settlement_kind FROM executions ORDER BY execution_id",
    );
    const entries = yield* sql.unsafe<{
      entry_kind: string;
      payload_json: string;
    }>(
      "SELECT entry_kind, payload_json FROM session_entries WHERE session_id = ? ORDER BY sequence",
      [targetSessionId],
    );
    const verificationTables = yield* sql.unsafe<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%verification%'",
    );
    const invocations = yield* sql.unsafe<{
      tool_name: string;
      arguments_json: string;
      resolved_regions_json: string;
      settlement_kind: string | null;
    }>(
      "SELECT tool_name, arguments_json, resolved_regions_json, settlement_kind FROM tool_invocations ORDER BY invocation_id",
    );
    return {
      works,
      executions,
      entries,
      verificationTables: verificationTables.map((t) => t.name),
      invocations,
    };
  },
);
