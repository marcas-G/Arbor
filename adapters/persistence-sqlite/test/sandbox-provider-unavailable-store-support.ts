import {
  encodeEffectivePolicySummaryV1,
  encodeNetworkPolicyV1,
  encodeSandboxPolicyDecisionCommittedInternalV1,
  networkBrokerControlsV1ForMode,
} from "@arbor/domain";
import { sha256Hex, TransactionPort } from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  AttentionProjectionStoreLive,
  DomainEventJournalLive,
  IdGeneratorLive,
  layer,
  P50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_MIGRATION,
  SandboxProviderUnavailableAttentionQueueLive,
  SandboxProviderUnavailableStoreLive,
  splitStatements,
  TransactionPortLive,
} from "../src/index.js";

export const projectId = "prj_018f2b3c-4d5e-7abc-8def-0123456789a1" as never;
export const workspaceId = "ws_018f2b3c-4d5e-7abc-8def-0123456789a1" as never;
export const executionId = "exe_018f2b3c-4d5e-7abc-8def-0123456789a1" as never;
export const workspaceId2 = "ws_018f2b3c-4d5e-7abc-8def-0123456789a2" as never;
export const executionId2 = "exe_018f2b3c-4d5e-7abc-8def-0123456789a2" as never;
export const workerId = "worker-p50";
export const workerIncarnationId = "inc-p50";
export const now = "2026-10-19T10:00:00.000Z";
export const episodeBinding = {
  _tag: "WorkEpisode" as const,
  workId: "wrk_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
  targetWorkRevision: 1 as never,
};
export const episodeJson = JSON.stringify(episodeBinding);
export const episodeBinding2 = {
  _tag: "WorkEpisode" as const,
  workId: "wrk_018f2b3c-4d5e-7abc-8def-0123456789a2" as never,
  targetWorkRevision: 1 as never,
};
export const episodeJson2 = JSON.stringify(episodeBinding2);

export const resultFor = (
  commandId: string,
  execution: string,
  workspace: string,
  episode: typeof episodeBinding,
): string => {
  const effectivePolicySnapshot = {
    version: 1,
    kind: "OsEnforced",
    projectId,
    workspaceId: workspace as never,
    executionId: execution as never,
    episodeBinding: episode,
    workspaceRevision: 4,
    resourceBoundaryRevision: 2,
    resourceBoundaryDigest: "c".repeat(64),
    sandboxEnvironmentBasisDigest: "d".repeat(64),
    policyRevision: 1,
    expiresAt: "2026-10-20T00:00:00.000Z",
    profile: "ReadOnly",
    providerId: "bwrap",
    providerVersion: "0.8.0",
    capabilityRevision: 1,
    osFamily: "Linux",
    osBuild: "linux-6.8",
    qualificationEvidenceRef: `blob:sha256:${"e".repeat(64)}`,
    networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
    networkPolicyDigest: sha256Hex(
      encodeNetworkPolicyV1({
        version: 1,
        mode: "Disabled",
        destinations: [],
      }),
    ),
    networkBrokerControls: networkBrokerControlsV1ForMode("Disabled"),
    providerRegistryRevision: 5,
    providerRegistryDigest: "1".repeat(64),
    sandboxHandleBindingDigest: "2".repeat(64),
    mounts: [
      {
        mountId: "mount_workspace",
        targetRef: {
          version: 1 as const,
          kind: "RegionDigest" as const,
          resourceSpace: "filesystem" as const,
          regionIdentityDigest: "9".repeat(64),
        },
        targetIdentityDigest: "d".repeat(64),
        access: "ReadOnly" as const,
      },
    ],
    environmentAllowlist: ["HOME", "PATH"],
    limits: {
      wallTimeMs: 60_000,
      stdoutBytes: 1024,
      stderrBytes: 1024,
      processCount: 8,
      memoryBytes: 64 * 1024 * 1024,
      cpuTimeMs: 30_000,
    },
    auditRefs: ["audit:decision"],
    authorityBundleRevision: 1,
    authorityBundleDigest: "3".repeat(64),
    operatorConfigRevision: 1,
    operatorConfigDigest: "b".repeat(64),
  } as const;
  return encodeSandboxPolicyDecisionCommittedInternalV1({
    version: 1,
    commandId: commandId as never,
    projectId,
    workspaceId: workspace as never,
    executionId: execution as never,
    episodeBinding: episode,
    policyRevision: 1,
    policyDigest: sha256Hex(
      encodeEffectivePolicySummaryV1(effectivePolicySnapshot),
    ),
    effectivePolicySnapshot,
  });
};

export const policyDigest = (
  JSON.parse(
    resultFor(
      "cmd_018f2b3c-4d5e-7abc-8def-0123456789a1",
      executionId,
      workspaceId,
      episodeBinding,
    ),
  ) as { readonly policyDigest: string }
).policyDigest;
export const policyDigest2 = (
  JSON.parse(
    resultFor(
      "cmd_018f2b3c-4d5e-7abc-8def-0123456789a2",
      executionId2,
      workspaceId2,
      episodeBinding2,
    ),
  ) as { readonly policyDigest: string }
).policyDigest;

export const setupSql = `
CREATE TABLE executions (
  execution_id TEXT NOT NULL, project_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  settled_at TEXT, stop_requested_at TEXT,
  UNIQUE(execution_id, project_id, workspace_id)
);
CREATE TABLE execution_leases (
  execution_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL,
  worker_incarnation_id TEXT NOT NULL, generation INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE agent_execution_state (
  execution_id TEXT PRIMARY KEY, episode_json TEXT NOT NULL
);
CREATE TABLE agent_loop_steps (
  execution_id TEXT NOT NULL, logical_step_no INTEGER NOT NULL,
  repair_attempt INTEGER NOT NULL, state TEXT NOT NULL,
  next_action_index INTEGER NOT NULL,
  PRIMARY KEY(execution_id, logical_step_no, repair_attempt)
);
CREATE TABLE agent_loop_step_actions (
  execution_id TEXT NOT NULL, logical_step_no INTEGER NOT NULL,
  repair_attempt INTEGER NOT NULL, action_index INTEGER NOT NULL,
  state TEXT NOT NULL, disposition_json TEXT
);
CREATE TABLE sandbox_policy_decisions (
  project_id TEXT NOT NULL, workspace_id TEXT NOT NULL, execution_id TEXT NOT NULL,
  episode_binding_json TEXT NOT NULL, policy_revision INTEGER NOT NULL,
  policy_digest TEXT NOT NULL, profile_id TEXT NOT NULL, provider_id TEXT NOT NULL,
  expires_at TEXT NOT NULL, decision_command_id TEXT NOT NULL,
  PRIMARY KEY(project_id, workspace_id, execution_id, episode_binding_json, policy_revision),
  UNIQUE(execution_id, policy_revision)
);
CREATE TABLE commands (
  command_id TEXT NOT NULL, resolution TEXT NOT NULL, schema_version TEXT NOT NULL,
  result_json TEXT NOT NULL, project_id TEXT NOT NULL
);
CREATE TABLE project_event_sequences (project_id TEXT PRIMARY KEY, last_sequence INTEGER NOT NULL);
CREATE TABLE domain_events (
  event_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL, event_version INTEGER NOT NULL, occurred_at TEXT NOT NULL,
  aggregate_ref TEXT NOT NULL, actor TEXT NOT NULL, caused_by_command_id TEXT,
  caused_by_event_id TEXT, correlation_ref TEXT, payload_json TEXT NOT NULL,
  UNIQUE(project_id, sequence)
);
CREATE TABLE attention_projection_rows (
  project_id TEXT NOT NULL, dedup_key TEXT NOT NULL, PRIMARY KEY(project_id, dedup_key)
);
CREATE TABLE deliver_replay_attention_facts (
  attention_fact_id TEXT NOT NULL, project_id TEXT NOT NULL,
  execution_id TEXT NOT NULL, target_workspace_id TEXT NOT NULL
);
CREATE TABLE deliver_replay_attention_rows (
  project_id TEXT NOT NULL, attention_fact_id TEXT NOT NULL
);
`;

export const makeApp = (filename = ":memory:") => {
  const sqlite = layer({ filename });
  const journal = Layer.provide(
    DomainEventJournalLive,
    Layer.merge(sqlite, IdGeneratorLive),
  );
  const store = Layer.provide(
    SandboxProviderUnavailableStoreLive,
    Layer.mergeAll(sqlite, journal, IdGeneratorLive),
  );
  const queue = Layer.provide(
    SandboxProviderUnavailableAttentionQueueLive,
    Layer.merge(sqlite, IdGeneratorLive),
  );
  return Layer.mergeAll(
    sqlite,
    IdGeneratorLive,
    journal,
    Layer.provide(TransactionPortLive, sqlite),
    store,
    queue,
    Layer.provide(AttentionProjectionStoreLive, sqlite),
  );
};

export const seed = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const tx = yield* TransactionPort;
  const statements = splitStatements(setupSql);
  for (const statement of statements) yield* sql.unsafe(statement);
  for (const statement of splitStatements(
    P50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_MIGRATION.sql,
  )) {
    yield* sql.unsafe(statement);
  }
  yield* sql.unsafe(
    `CREATE TRIGGER sandbox_provider_unavailable_wake_requires_sources
       BEFORE INSERT ON domain_events
       WHEN NEW.event_type = 'SandboxProviderUnavailable'
        AND (
          NOT EXISTS (
            SELECT 1 FROM sandbox_provider_unavailable_facts
             WHERE attention_fact_id = json_extract(NEW.payload_json, '$.attentionFactId')
          )
          OR NOT EXISTS (
            SELECT 1 FROM sandbox_provider_unavailable_attention_queue
             WHERE attention_fact_id = json_extract(NEW.payload_json, '$.attentionFactId')
          )
        )
       BEGIN SELECT RAISE(ABORT, 'wake must follow fact and queue'); END`,
  );
  yield* sql.unsafe(`INSERT INTO executions VALUES (?, ?, ?, NULL, NULL)`, [
    executionId,
    projectId,
    workspaceId,
  ]);
  yield* sql.unsafe(
    `INSERT INTO execution_leases VALUES (?, ?, ?, 1, '2099-01-01T00:00:00.000Z')`,
    [executionId, workerId, workerIncarnationId],
  );
  yield* sql.unsafe(`INSERT INTO agent_execution_state VALUES (?, ?)`, [
    executionId,
    episodeJson,
  ]);
  const policyCommandId = "cmd_018f2b3c-4d5e-7abc-8def-0123456789a1";
  yield* sql.unsafe(
    `INSERT INTO sandbox_policy_decisions VALUES (?, ?, ?, ?, 1, ?, 'ReadOnly', 'bwrap', '2099-01-01T00:00:00.000Z', ?)`,
    [
      projectId,
      workspaceId,
      executionId,
      episodeJson,
      policyDigest,
      policyCommandId,
    ],
  );
  yield* sql.unsafe(`INSERT INTO commands VALUES (?, 'Committed', '1', ?, ?)`, [
    policyCommandId,
    resultFor(policyCommandId, executionId, workspaceId, episodeBinding),
    projectId,
  ]);
  yield* sql.unsafe(`INSERT INTO executions VALUES (?, ?, ?, NULL, NULL)`, [
    executionId2,
    projectId,
    workspaceId2,
  ]);
  yield* sql.unsafe(
    `INSERT INTO execution_leases VALUES (?, ?, ?, 1, '2099-01-01T00:00:00.000Z')`,
    [executionId2, workerId, workerIncarnationId],
  );
  yield* sql.unsafe(`INSERT INTO agent_execution_state VALUES (?, ?)`, [
    executionId2,
    episodeJson2,
  ]);
  const policyCommandId2 = "cmd_018f2b3c-4d5e-7abc-8def-0123456789a2";
  yield* sql.unsafe(
    `INSERT INTO sandbox_policy_decisions VALUES (?, ?, ?, ?, 1, ?, 'ReadOnly', 'bwrap', '2099-01-01T00:00:00.000Z', ?)`,
    [
      projectId,
      workspaceId2,
      executionId2,
      episodeJson2,
      policyDigest2,
      policyCommandId2,
    ],
  );
  yield* sql.unsafe(`INSERT INTO commands VALUES (?, 'Committed', '1', ?, ?)`, [
    policyCommandId2,
    resultFor(policyCommandId2, executionId2, workspaceId2, episodeBinding2),
    projectId,
  ]);
  yield* tx.transact(Effect.void);
});

export const factInput = (failureCode = "ProviderUnavailable") => ({
  outcome: {
    _tag: "SandboxProviderUnavailable" as const,
    projectId,
    workspaceId,
    executionId,
    episodeBinding,
    policyRevision: 1,
    policyDigest,
    profileId: "ReadOnly" as const,
    providerId: "bwrap",
    providerVersion: "0.8.0",
    capabilityRevision: "1",
    probeEvidenceRef: `probe:sha256:${"b".repeat(64)}`,
    failureCode,
    actionBinding: {
      identity: { executionId, logicalStepNo: 0, repairAttempt: 0 },
      providerTurnId: `ptn_${executionId}_0` as never,
      logicalActionId: "lac_p50_test",
      actionIndex: 0,
      callRef: "call_p50_test",
      invocationId: "tin_p50_test" as never,
    },
  },
  fence: {
    executionId,
    workerId,
    workerIncarnationId,
    fencingGeneration: 1 as never,
  },
  firstDetectedAt: now,
});

export const factInput2 = () => ({
  ...factInput(),
  outcome: {
    ...factInput().outcome,
    executionId: executionId2,
    workspaceId: workspaceId2,
    episodeBinding: episodeBinding2,
    policyDigest: policyDigest2,
    actionBinding: {
      ...factInput().outcome.actionBinding,
      identity: {
        executionId: executionId2,
        logicalStepNo: 0,
        repairAttempt: 0,
      },
    },
  },
  fence: { ...factInput().fence, executionId: executionId2 },
});

export const sqlQueueState = (projectId: unknown, attentionFactId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{
      readonly state: string;
      readonly attempt_count: number;
      readonly enqueued_at: string;
    }>(
      `SELECT state, attempt_count, enqueued_at
         FROM sandbox_provider_unavailable_attention_queue
        WHERE project_id = ? AND attention_fact_id = ?`,
      [projectId, attentionFactId],
    );
    return rows[0];
  });

export const sqlMarkerCount = (projectId: unknown, attentionFactId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ readonly count: number }>(
      `SELECT COUNT(*) AS count FROM sandbox_provider_unavailable_attention_rows
        WHERE project_id = ? AND attention_fact_id = ?`,
      [projectId, attentionFactId],
    );
    return rows[0]?.count ?? 0;
  });
