import { createHash } from "node:crypto";
import {
  type CommandHandler,
  CommandHandlerRegistryLive,
  type DecideSandboxPolicyPayload,
  type DecideSandboxPolicyPreparation,
  makeCommandGatewayLive,
  makeDecideSandboxPolicyHandler as makeDecisionHandler,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  ExecutionId,
  encodeEffectivePolicySummaryV1,
  encodeNetworkPolicyV1,
  encodeSandboxAuthorityBundleV2,
  encodeSandboxAuthorityHighWaterV2,
  encodeSandboxOperatorPolicyConfigV1,
  encodeSandboxPolicyDecisionCommittedInternalV1,
  encodeSandboxPolicyGrantIssuerConfigV1,
  encodeSandboxProviderQualificationRegistryV1,
  networkBrokerControlsV1ForMode,
  type PermissionGrant,
  PermissionGrantId,
  Principal,
  ProjectId,
  parse,
  type SandboxAuthorityBundleSnapshotV2,
  type SandboxAuthorityBundleV2,
  SemanticRequestFingerprint,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  ClockLive,
  CommandStoreLive,
  CURRENT_MIGRATIONS,
  DomainEventJournalLive,
  ExecutionRepositoryLive,
  IdGeneratorLive,
  layer,
  P39_MAINTENANCE_MIGRATIONS,
  PermissionGrantRepositoryLive,
  ProjectRepositoryLive,
  ResourceOwnershipRepositoryLive,
  runMigrations,
  SandboxPolicyDecisionStoreLive,
  SandboxPolicyRequirementReadPortLive,
  splitStatements,
  TransactionPortLive,
  WorkspaceRepositoryLive,
  WorktreeStoreLive,
} from "@arbor/persistence-sqlite";
import {
  Clock,
  CommandStore,
  DomainEventJournal,
  type DomainEventJournalService,
  EnvironmentResolverPort,
  ExecutionRepository,
  PermissionGrantRepository,
  ResourceOwnershipRepository,
  SandboxPolicyDecisionStore,
  SandboxPolicyRequirementReadPort,
  TransactionPort,
  WorkspaceRepository,
  WorktreeStore,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { FenceStopCheckInertLive } from "../../../packages/testkit/src/index.js";
import { makeSandboxPolicyDecisionPreparation } from "../src/sandbox/sandbox-policy-decision-preparation.js";

export const projectId = parse(ProjectId)(
  "prj_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const commandId = parse(CommandId)(
  "cmd_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const grantId = parse(PermissionGrantId)(
  "pgr_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const grantCommandId = parse(CommandId)(
  "cmd_018f2b3c-4d5e-7abc-8def-0123456789a2",
);
export const sessionId = "ses_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const workId = "wrk_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const operator = parse(Principal)("user:operator");
export const principal = parse(Principal)("user:subject");
export const actor = parse(Actor)(String(principal));
export const now = "2026-10-19T00:00:00.000Z";
export const episodeBinding = {
  _tag: "WorkEpisode" as const,
  workId: parse(WorkId)(workId),
  targetWorkRevision: 2 as never,
};
export const grant: PermissionGrant = {
  permissionGrantId: grantId,
  scope: `DecideSandboxPolicy@${executionId}`,
  issuer: operator,
  lifetime: "Bounded",
  subject: { _tag: "HumanPrincipal", principal },
  capability: "DecideSandboxPolicy",
  target: executionId,
  validFrom: "2026-10-18T00:00:00.000Z",
  expiresAt: "2099-10-20T00:00:00.000Z",
  revision: 1,
  state: "Active",
};
export const provenance = {
  permissionGrantId: grantId,
  grantPermissionCommandId: grantCommandId,
  issuerPrincipal: operator,
  operatorConfigRevision: 4,
  operatorConfigDigest: "f".repeat(64),
};
export const networkPolicy = {
  version: 1 as const,
  mode: "Disabled" as const,
  destinations: [],
};
export const networkPolicyDigest = createHash("sha256")
  .update(encodeNetworkPolicyV1(networkPolicy))
  .digest("hex");
export const limits = {
  wallTimeMs: 60_000,
  stdoutBytes: 8192,
  stderrBytes: 8192,
  processCount: 16,
  memoryBytes: 268_435_456,
  cpuTimeMs: 30_000,
};
export const payload = {
  projectId,
  workspaceId,
  executionId,
  episodeBinding,
  expectedEpisodeRevision: 2,
  expectedPolicyRevision: 0,
  expectedWorkspaceRevision: 3,
  expectedResourceBoundaryRevision: 1,
  expectedSandboxHandleBindingDigest: "c".repeat(64),
  expectedAuthorityBundleRevision: 4,
  expectedAuthorityBundleDigest: "e".repeat(64),
  expectedOperatorConfigRevision: 4,
  expectedOperatorConfigDigest: "f".repeat(64),
  expectedProviderRegistryRevision: 3,
  expectedProviderRegistryDigest: "2".repeat(64),
  profile: "ReadOnly",
  providerId: "bwrap",
  providerVersion: "0.8.0",
  capabilityRevision: 1,
  networkPolicy: { kind: "OsEnforced", policy: networkPolicy },
  decisionExpiresAt: "2099-10-19T12:00:00.000Z",
} satisfies DecideSandboxPolicyPayload;
export const snapshot = {
  version: 1 as const,
  kind: "OsEnforced" as const,
  projectId,
  workspaceId,
  executionId,
  episodeBinding,
  workspaceRevision: 3,
  resourceBoundaryRevision: 1,
  resourceBoundaryDigest: "a".repeat(64),
  sandboxEnvironmentBasisDigest: "b".repeat(64),
  policyRevision: 1,
  expiresAt: payload.decisionExpiresAt,
  profile: "ReadOnly" as const,
  providerId: "bwrap",
  providerVersion: "0.8.0",
  capabilityRevision: 1,
  osFamily: "Linux" as const,
  osBuild: "linux-6.8",
  qualificationEvidenceRef: `blob:sha256:${"1".repeat(64)}`,
  networkPolicy,
  networkPolicyDigest,
  networkBrokerControls: networkBrokerControlsV1ForMode("Disabled"),
  providerRegistryRevision: 3,
  providerRegistryDigest: "2".repeat(64),
  sandboxHandleBindingDigest: payload.expectedSandboxHandleBindingDigest,
  mounts: [
    {
      mountId: "workspace",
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
  environmentAllowlist: ["PATH"],
  limits,
  auditRefs: ["audit:decision"],
  authorityBundleRevision: 4,
  authorityBundleDigest: "e".repeat(64),
  operatorConfigRevision: 4,
  operatorConfigDigest: "f".repeat(64),
};
export const committedResultJson = (id: CommandId = commandId) => {
  const policyDigest = createHash("sha256")
    .update(encodeEffectivePolicySummaryV1(snapshot), "utf8")
    .digest("hex");
  return encodeSandboxPolicyDecisionCommittedInternalV1({
    version: 1,
    commandId: id,
    projectId,
    workspaceId,
    executionId,
    episodeBinding,
    policyRevision: snapshot.policyRevision,
    policyDigest,
    effectivePolicySnapshot: snapshot,
  });
};

export const trustedAuthoritySnapshot: SandboxAuthorityBundleSnapshotV2 = {
  bundle: {
    version: 2,
    sourceIdentity: "host:gateway-fixture",
    bundleRevision: 4,
    issuerConfigRevision: 1,
    issuerConfigDigest: "1".repeat(64),
    issuerConfig: {
      version: 1,
      revision: 1,
      issuers: [operator],
    },
    operatorConfigRevision: 4,
    operatorConfigDigest: "f".repeat(64),
    operatorConfig: {
      version: 1,
      revision: 4,
      environmentAllowlist: ["PATH"],
      limitsByProfile: [
        { profile: "ReadOnly", limits },
        { profile: "WorkspaceWrite", limits },
        { profile: "FullAccess", limits },
      ],
      trustedLocalRuntimeVersion: "builtin-v1",
    },
    providerRegistryRevision: 3,
    providerRegistryDigest: "2".repeat(64),
    providerRegistry: { version: 1, revision: 3, entries: [] },
  },
  bundleDigest: "e".repeat(64),
  canonicalJson: "{}",
};

export const makeTrustedAuthoritySource = () => {
  const issuerConfig = {
    version: 1 as const,
    revision: 1,
    issuers: [operator],
  };
  const operatorConfig = {
    version: 1 as const,
    revision: 4,
    environmentAllowlist: ["PATH"],
    limitsByProfile: [
      { profile: "ReadOnly" as const, limits },
      { profile: "WorkspaceWrite" as const, limits },
      { profile: "FullAccess" as const, limits },
    ],
    trustedLocalRuntimeVersion: "builtin-v1" as const,
  };
  const providerRegistry = { version: 1 as const, revision: 3, entries: [] };
  const hash = (value: string) =>
    createHash("sha256").update(value, "utf8").digest("hex");
  const issuerConfigDigest = hash(
    encodeSandboxPolicyGrantIssuerConfigV1(issuerConfig),
  );
  const operatorConfigDigest = hash(
    encodeSandboxOperatorPolicyConfigV1(operatorConfig),
  );
  const providerRegistryDigest = hash(
    encodeSandboxProviderQualificationRegistryV1(providerRegistry),
  );
  const bundle: SandboxAuthorityBundleV2 = {
    version: 2,
    sourceIdentity: "host:gateway-test",
    bundleRevision: 4,
    issuerConfigRevision: issuerConfig.revision,
    issuerConfigDigest,
    issuerConfig,
    operatorConfigRevision: operatorConfig.revision,
    operatorConfigDigest,
    operatorConfig,
    providerRegistryRevision: providerRegistry.revision,
    providerRegistryDigest,
    providerRegistry,
  };
  const bundleJson = encodeSandboxAuthorityBundleV2(bundle);
  const bundleDigest = hash(bundleJson);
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
    operatorConfigDigest,
    source: {
      readVerifiedSandboxAuthorityBundle: () =>
        Effect.succeed({
          sourceIdentity: bundle.sourceIdentity,
          canonicalJson: bundleJson,
        }),
      readSandboxAuthorityHighWater: () => Effect.succeed(highWaterJson),
      commitSandboxAuthorityHighWater: () => Effect.succeed(false),
      appendSandboxAuthorityAudit: () => Effect.succeed(true),
    },
  };
};

const environmentResolverTestLayer = Layer.succeed(EnvironmentResolverPort, {
  observe: (projectId, addresses) => {
    const entries = addresses.map((address) => {
      if (address._tag !== "GitWorktree" && address._tag !== "FileTree")
        throw new Error("test resolver only supports filesystem addresses");
      const resolved =
        address._tag === "GitWorktree"
          ? {
              resourceSpaceId: "filesystem",
              normalizedRegion: { kind: "GitWorktree", path: address.path },
            }
          : {
              resourceSpaceId: "filesystem",
              normalizedRegion: { kind: "FileTree", path: address.path },
            };
      return { address, resolved, probe: {} as never };
    });
    return Effect.succeed({
      projectId,
      observedRevision: "0",
      fingerprint: "9".repeat(64) as never,
      snapshotBlobRef: `blob:sha256:${"9".repeat(64)}`,
      changedRegions: entries.map((entry) => entry.resolved),
      entries,
    });
  },
});

export const makeTestStack = (
  options: {
    readonly failDecisionEventOnce?: boolean;
    readonly staleWorkspaceRevision?: boolean;
    readonly staleHandleBindingDigest?: boolean;
    readonly preIntentSourceStaleField?:
      | "ActionRevision"
      | "ExecutableApprovalRevision";
    readonly productionPreparation?: boolean;
    readonly authoritySnapshot?: SandboxAuthorityBundleSnapshotV2;
  } = {},
  databaseFile = ":memory:",
) => {
  let failed = false;
  let preparationCalls = 0;
  let preIntentSourceChecks = 0;
  let latestPolicyRevision = 0;
  const base = layer({ filename: databaseFile });
  const infra = Layer.mergeAll(base, ClockLive, IdGeneratorLive);
  const realJournal = Layer.provide(DomainEventJournalLive, infra);
  const journal = Layer.provide(
    Layer.effect(
      DomainEventJournal,
      Effect.gen(function* () {
        const underlying = yield* DomainEventJournal;
        const service: DomainEventJournalService = {
          ...underlying,
          append: (events) => {
            if (
              options.failDecisionEventOnce === true &&
              !failed &&
              events.some(
                (event) => event.eventType === "SandboxPolicyDecisionRecorded",
              )
            ) {
              failed = true;
              return Effect.fail({
                _tag: "PersistenceUnavailable" as const,
                repository: "DomainEventJournal" as const,
                operation: "sandbox-decision-test-failure",
                retryDisposition: "retryable" as const,
                sourceTag: "InjectedFailure",
                cause: "decision event failure before transaction commit",
              });
            }
            return underlying.append(events);
          },
        };
        return service;
      }),
    ),
    realJournal,
  );
  const transaction = Layer.provide(TransactionPortLive, infra);
  const commands = Layer.provide(CommandStoreLive, infra);
  const decisions = Layer.provide(SandboxPolicyDecisionStoreLive, infra);
  const sandboxPolicyRequirements = Layer.provide(
    SandboxPolicyRequirementReadPortLive,
    infra,
  );
  const projects = Layer.provide(ProjectRepositoryLive, infra);
  const workspaces = Layer.provide(WorkspaceRepositoryLive, infra);
  const ownership = Layer.provide(ResourceOwnershipRepositoryLive, infra);
  const worktrees = Layer.provide(WorktreeStoreLive, infra);
  const executions = Layer.provide(ExecutionRepositoryLive, infra);
  const grantRepository = Layer.provide(PermissionGrantRepositoryLive, infra);
  const repos = Layer.mergeAll(
    transaction,
    commands,
    decisions,
    sandboxPolicyRequirements,
    journal,
    projects,
    workspaces,
    ownership,
    worktrees,
    executions,
    grantRepository,
    environmentResolverTestLayer,
  );
  const registry = Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const grants = yield* PermissionGrantRepository;
        const executionRepository = yield* ExecutionRepository;
        const decisionStore = yield* SandboxPolicyDecisionStore;
        const requirementRead = yield* SandboxPolicyRequirementReadPort;
        const clock = yield* Clock;
        let preparation: DecideSandboxPolicyPreparation = {
          prepare: () =>
            Effect.sync(() => {
              preparationCalls += 1;
              return snapshot;
            }),
          currentPreconditions: () =>
            Effect.succeed({
              kind: "OsEnforced" as const,
              expectedEpisodeRevision: 2,
              latestCommittedPolicyRevision: latestPolicyRevision,
              episodeBinding,
              workspaceRevision:
                options.staleWorkspaceRevision === true ? 4 : 3,
              resourceBoundaryRevision: 1,
              sandboxHandleBindingDigest:
                options.staleHandleBindingDigest === true
                  ? "0".repeat(64)
                  : payload.expectedSandboxHandleBindingDigest,
              authorityBundleRevision: 4,
              authorityBundleDigest: "e".repeat(64),
              operatorConfigRevision: 4,
              operatorConfigDigest: "f".repeat(64),
              providerRegistryRevision: 3,
              providerRegistryDigest: "2".repeat(64),
            }),
          preIntentSourceStaleField: () =>
            Effect.sync(() => {
              preIntentSourceChecks += 1;
              return options.preIntentSourceStaleField;
            }),
        };
        if (options.productionPreparation === true) {
          preparation = makeSandboxPolicyDecisionPreparation({
            transaction: yield* TransactionPort,
            workspaces: yield* WorkspaceRepository,
            executions: executionRepository,
            decisions: decisionStore,
            requirements: requirementRead,
            ownership: yield* ResourceOwnershipRepository,
            worktrees: yield* WorktreeStore,
            environmentResolver: yield* EnvironmentResolverPort,
            clock,
            authoritySnapshot:
              options.authoritySnapshot ?? trustedAuthoritySnapshot,
          });
        }
        const handler = makeDecisionHandler({
          grants,
          executions: executionRepository,
          decisions: decisionStore,
          preparation,
          clock,
        }) as unknown as CommandHandler<unknown, unknown>;
        return CommandHandlerRegistryLive([handler]);
      }),
    ),
    Layer.mergeAll(infra, repos),
  );
  const app = Layer.mergeAll(
    infra,
    repos,
    registry,
    FenceStopCheckInertLive,
    Layer.provide(
      makeCommandGatewayLive(),
      Layer.mergeAll(infra, repos, registry, FenceStopCheckInertLive),
    ),
  );
  return {
    app,
    preparationCalls: () => preparationCalls,
    preIntentSourceChecks: () => preIntentSourceChecks,
    setLatestPolicyRevision: (revision: number) => {
      latestPolicyRevision = revision;
    },
  };
};

export const envelope = (
  id: CommandId = commandId,
  commandPayload: DecideSandboxPolicyPayload = payload,
) => ({
  commandType: "DecideSandboxPolicy",
  commandId: id,
  projectId,
  actor,
  issuedAt: "1999-01-01T00:00:00.000Z",
  payload: commandPayload,
});

export const seedSchema50AndGrant = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* runMigrations(
    CURRENT_MIGRATIONS.filter((migration) => migration.id < 39),
  );
  const p39 = P39_MAINTENANCE_MIGRATIONS.find(
    (migration) => migration.id === 39,
  );
  if (p39 === undefined) throw new Error("P39 test fixture migration missing");
  yield* sql.unsafe("PRAGMA foreign_keys = OFF");
  yield* sql.unsafe("PRAGMA legacy_alter_table = ON");
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const statement of splitStatements(p39.sql)) {
        yield* sql.unsafe(statement);
      }
      yield* sql.unsafe("PRAGMA user_version = 39");
    }),
  );
  yield* sql.unsafe("PRAGMA legacy_alter_table = OFF");
  yield* sql.unsafe("PRAGMA foreign_keys = ON");
  yield* runMigrations(CURRENT_MIGRATIONS, { allowOfflineOnly: true });
  const tx = yield* TransactionPort;
  yield* tx.transact(seed(sql));
  const grants = yield* PermissionGrantRepository;
  const commandStore = yield* CommandStore;
  yield* tx.transact(
    Effect.gen(function* () {
      yield* commandStore.insertCommitted(
        grantCommandId,
        projectId,
        parse(SemanticRequestFingerprint)("g".repeat(64)),
        "1",
        1,
        JSON.stringify({ permissionGrantId: grantId, state: "Active" }),
      );
      yield* grants.put(grant, projectId);
      yield* grants.insertSandboxPolicyGrantIssuerProvenance(provenance);
    }),
  );
});

export const makeAuthority = (
  fingerprint: ReturnType<typeof semanticRequestFingerprint>,
  id = commandId,
) => ({
  _tag: "SandboxPolicyDecisionAuthority" as const,
  principal,
  commandId: id,
  semanticRequestFingerprint: fingerprint,
  projectId,
  workspaceId,
  executionId,
  episodeBinding,
  episodeRevision: 2,
  permissionGrant: grant,
  issuerProvenance: provenance,
  authorityBundleRevision: 4,
  authorityBundleDigest: "e".repeat(64),
  providerRegistryRevision: 3,
  providerRegistryDigest: "2".repeat(64),
  operatorConfigRevision: 4,
  operatorConfigDigest: "f".repeat(64),
});

const seed = (sql: SqlClient) =>
  Effect.gen(function* () {
    yield* sql.unsafe(
      `INSERT INTO projects (project_id, name, root_workspace_id, project_policy,
        project_policy_revision, default_configuration, environment_ref, lifecycle,
        revision, created_at, updated_at)
       VALUES (?, 'sandbox-test', ?, '{}', 0, '{}', 'env:test', 'Open', 1, ?, ?)`,
      [projectId, workspaceId, now, now],
    );
    yield* sql.unsafe(
      `INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id,
        context_epoch, created_at)
       VALUES (?, 'WorkspacePrimary', ?, NULL, 0, ?)`,
      [sessionId, workspaceId, now],
    );
    yield* sql.unsafe(
      `INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name,
        responsibility_definition, responsibility_revision, resource_boundary,
        resource_boundary_revision, agent_binding, primary_session_id, current_work_id,
        workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at)
       VALUES (?, ?, NULL, 'sandbox-test', ?, 1, ?, 1, ?, ?, NULL, '{}', 0, 3, 'Active', ?, ?)`,
      [
        workspaceId,
        projectId,
        JSON.stringify({
          purpose: "test",
          ownedResponsibilities: [],
          obligations: [],
          includes: [],
          excludes: [],
          interfaces: [],
        }),
        JSON.stringify({ basisResponsibilityRevision: 1, addresses: [] }),
        JSON.stringify({
          _tag: "ResponsibilityBoundAgentBinding",
          workspaceId,
        }),
        sessionId,
        now,
        now,
      ],
    );
    yield* sql.unsafe(
      `INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id,
        episode_kind, episode_ref, episode_revision, parent_execution_id, mission,
        session_id, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at)
       VALUES (?, ?, 'workspace', ?, 'WorkEpisode', ?, 2, NULL, NULL, ?, ?, NULL, NULL, NULL, NULL)`,
      [executionId, projectId, workspaceId, workId, sessionId, now],
    );
  });

export const seedManagedWorktree = (sql: SqlClient, path: string) =>
  Effect.gen(function* () {
    const resourceBoundary = {
      basisResponsibilityRevision: 1,
      addresses: [{ _tag: "GitWorktree", path }],
    };
    yield* sql.unsafe(
      "UPDATE workspaces SET resource_boundary = ?, resource_boundary_revision = 1, responsibility_revision = 1 WHERE workspace_id = ?",
      [JSON.stringify(resourceBoundary), workspaceId],
    );
    yield* sql.unsafe(
      `INSERT INTO worktrees (
        worktree_id, project_id, workspace_id, path, repository_ref, branch,
        state, created_at, retired_at
      ) VALUES (?, ?, ?, ?, NULL, NULL, 'Active', ?, NULL)`,
      ["wt_sandbox_policy", projectId, workspaceId, path, now],
    );
  });

export const executionCounts = (sql: SqlClient, id: CommandId) =>
  sql.unsafe<{
    decisions: number;
    receipts: number;
    events: number;
  }>(
    `SELECT
      (SELECT COUNT(*) FROM sandbox_policy_decisions WHERE decision_command_id = ?) AS decisions,
      (SELECT COUNT(*) FROM commands WHERE command_id = ?) AS receipts,
      (SELECT COUNT(*) FROM domain_events WHERE event_type = 'SandboxPolicyDecisionRecorded') AS events`,
    [id, id],
  );

export const decisionFingerprint = (
  commandPayload: DecideSandboxPolicyPayload = payload,
) =>
  semanticRequestFingerprint({
    commandType: "DecideSandboxPolicy",
    projectId,
    actor,
    schemaVersion: "2",
    payload: commandPayload,
  });
