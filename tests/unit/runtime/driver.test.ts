import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  runMigrations,
  V12_MIGRATIONS,
} from "../../../adapters/persistence-sqlite/src/index.js";
import {
  ExecutionId,
  parse,
  providerTurnInferenceId,
  type SandboxPolicyDecision,
} from "../../../packages/domain/dist/index.js";
import { runExecution } from "../../../packages/execution-runtime/src/index.js";
import {
  AgentLoopStepStore,
  AttentionProjectionStore,
  CurrentSandboxAuthoritySnapshotPort,
  type ExecutionDriveOutcome,
  RecoveryEvidenceStore,
  RuntimeSafetyGate,
  SandboxPolicyDecisionStore,
  SandboxPolicyRequirementReadPort,
  type SandboxProviderUnavailableFactV1,
  SandboxProviderUnavailableStore,
} from "../../../packages/ports/dist/index.js";
import { registerDriverMatrixTests } from "../../support/driver-matrix-cases.js";
import {
  admit,
  executionId,
  makeApp,
  principal,
  projectId,
  run,
  seed,
  workId,
  workspaceId,
} from "../../support/driver-test-support.js";
import {
  workEpisode,
  yieldedSettlement,
} from "../../support/execution-episode-fixtures.js";

describe("driver / dispatch / safety", () => {
  it("settles the driver's proposal through the command pipeline", async () => {
    const app = makeApp(yieldedSettlement);
    const program = Effect.gen(function* () {
      yield* runMigrations(V12_MIGRATIONS);
      yield* seed;
      yield* admit;
      const settlement = yield* runExecution(
        executionId,
        { _tag: "Recovery" },
        principal,
      );
      const sql = yield* SqlClient;
      const rows = yield* sql.unsafe<{
        settlement_kind: string | null;
        settled_at: string | null;
      }>(
        "SELECT settlement_kind, settled_at FROM executions WHERE execution_id = ?",
        [executionId],
      );
      return {
        settlement,
        kind: rows[0]?.settlement_kind,
        settledAt: rows[0]?.settled_at,
      };
    });
    const r = await run(program, app.layer);
    expect((r as { settlement: { _tag: string } }).settlement._tag).toBe(
      "Completed",
    );
    expect((r as { kind: string | null }).kind).toBe("Completed");
    const settledAt = (r as { settledAt: string | null }).settledAt;
    expect(settledAt).not.toBe("t");
    expect(Number.isNaN(Date.parse(settledAt ?? ""))).toBe(false);
  });

  it("stops repeated action fingerprints at the safety gate", async () => {
    const app = makeApp(yieldedSettlement);
    const program = Effect.gen(function* () {
      yield* runMigrations(V12_MIGRATIONS);
      const gate = yield* RuntimeSafetyGate;
      const decisions: string[] = [];
      for (let index = 0; index < 4; index += 1) {
        decisions.push(
          yield* gate.admitActivity(executionId, {
            _tag: "ToolInvocation",
            fingerprint: "fp",
          }),
        );
      }
      return decisions;
    });
    const decisions = await run(program, app.layer);
    expect(decisions).toEqual(["Continue", "Continue", "Continue", "Stop"]);
  });

  it("keeps a Pending executable approval paused before dispatch and lease acquisition", async () => {
    const calls = { dispatch: 0, drive: 0 };
    const app = makeApp(yieldedSettlement, {
      calls,
      pendingApproval: {
        approvalId: "eap_p2_pending_gate",
        routeKind: "Executable",
        executionId,
        logicalStepNo: 0,
        repairAttempt: 0,
        actionIndex: 0,
        logicalActionId: "lac_p2_pending_gate",
        projectId,
        workspaceId,
        subject: principal,
        callRef: "call_pending_gate",
        toolInvocationId: "tin_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
        toolName: "read",
        toolVersion: "1",
        sideEffectSemantics: "Idempotent",
        argumentsJson: "{}",
        actionDigest: "digest-pending-gate",
        targetResourceSpaceIds: [],
        controlBasisDigest: "basis-pending-gate",
        revision: 0,
        requestedAt: "2026-10-11T00:00:00.000Z",
        expiresAt: "2026-10-12T00:00:00.000Z",
        state: "Pending",
        decidedAt: null,
        decidedBy: null,
        decisionReason: null,
        cancelledAt: null,
        cancelledBy: null,
        cancellationReason: null,
        consumedAt: null,
        consumedBy: null,
      },
    });
    const program = Effect.gen(function* () {
      yield* runMigrations(V12_MIGRATIONS);
      yield* seed;
      yield* admit;
      const result = yield* runExecution(
        executionId,
        { _tag: "Recovery" },
        principal,
      );
      const sql = yield* SqlClient;
      const leases = yield* sql.unsafe<{ count: number }>(
        "SELECT COUNT(*) AS count FROM execution_leases WHERE execution_id = ?",
        [executionId],
      );
      return { result, leases: leases[0]?.count ?? -1 };
    });
    const result = await run(program, app.layer);
    expect(result.result).toEqual({
      _tag: "ApprovalRequired",
      approvalId: "eap_p2_pending_gate",
      revision: 0,
    });
    expect(calls).toEqual({ dispatch: 0, drive: 0 });
    expect(result.leases).toBe(0);
  });

  it("keeps a Pending CAPA Control approval paused before dispatch and lease acquisition", async () => {
    const calls = { dispatch: 0, drive: 0 };
    const app = makeApp(yieldedSettlement, {
      calls,
      pendingControlApproval: {
        approvalId: "cap_p2_pending_gate",
        projectId,
        workspaceId,
        executionId,
        stableActionId: "select_current_work",
        actionDigest: "digest-control-pending-gate",
        argumentsJson: "{}",
        targetRef: "work:test",
        controlBasisDigest: "basis-control-pending-gate",
        state: "Pending",
        revision: 3,
        requestedAt: "2026-10-11T00:00:00.000Z",
        expiresAt: "2026-10-12T00:00:00.000Z",
        decidedAt: null,
        decidedBy: null,
        decisionReason: null,
        consumedAt: null,
        bindingProven: true,
        consumedBy: null,
      },
    });
    const program = Effect.gen(function* () {
      yield* runMigrations(V12_MIGRATIONS);
      yield* seed;
      yield* admit;
      const result = yield* runExecution(
        executionId,
        { _tag: "Recovery" },
        principal,
      );
      const sql = yield* SqlClient;
      const leases = yield* sql.unsafe<{ count: number }>(
        "SELECT COUNT(*) AS count FROM execution_leases WHERE execution_id = ?",
        [executionId],
      );
      return { result, leases: leases[0]?.count ?? -1 };
    });
    const result = await run(program, app.layer);
    expect(result.result).toEqual({
      _tag: "ApprovalRequired",
      approvalId: "cap_p2_pending_gate",
      revision: 3,
    });
    expect(calls).toEqual({ dispatch: 0, drive: 0 });
    expect(result.leases).toBe(0);
  });

  it("fails closed before dispatch when the approval store is missing", async () => {
    const calls = { dispatch: 0, drive: 0 };
    const app = makeApp(yieldedSettlement, {
      calls,
      omitExecutableApprovalStore: true,
    });
    const program = Effect.gen(function* () {
      yield* runMigrations(V12_MIGRATIONS);
      yield* seed;
      yield* admit;
      const exit = yield* Effect.exit(
        runExecution(executionId, { _tag: "Recovery" }, principal),
      );
      const sql = yield* SqlClient;
      const leases = yield* sql.unsafe<{ count: number }>(
        "SELECT COUNT(*) AS count FROM execution_leases WHERE execution_id = ?",
        [executionId],
      );
      return { exit, leases: leases[0]?.count ?? -1 };
    });
    const result = await run(program, app.layer);
    expect(result.exit._tag).toBe("Failure");
    expect(calls).toEqual({ dispatch: 0, drive: 0 });
    expect(result.leases).toBe(0);
  });

  it("fails closed before dispatch when the Control approval store is missing", async () => {
    const calls = { dispatch: 0, drive: 0 };
    const app = makeApp(yieldedSettlement, {
      calls,
      omitControlApprovalStore: true,
    });
    const program = Effect.gen(function* () {
      yield* runMigrations(V12_MIGRATIONS);
      yield* seed;
      yield* admit;
      const exit = yield* Effect.exit(
        runExecution(executionId, { _tag: "Recovery" }, principal),
      );
      const sql = yield* SqlClient;
      const leases = yield* sql.unsafe<{ count: number }>(
        "SELECT COUNT(*) AS count FROM execution_leases WHERE execution_id = ?",
        [executionId],
      );
      return { exit, leases: leases[0]?.count ?? -1 };
    });
    const result = await run(program, app.layer);
    expect(result.exit._tag).toBe("Failure");
    expect(calls).toEqual({ dispatch: 0, drive: 0 });
    expect(result.leases).toBe(0);
  });

  it("startup-scans exact pending sandbox policy work before dispatch or lease", async () => {
    const calls = { dispatch: 0, drive: 0 };
    const app = makeApp(yieldedSettlement, { calls });
    const attention = Layer.succeed(AttentionProjectionStore, {
      listSandboxPolicyDecisionRequired: () =>
        Effect.succeed([
          {
            projectId,
            executionId,
            invocationId: "tin_pending_policy",
            workspaceId,
            attentionFactId: "sandbox-policy-decision-required:pending",
            intentAt: "2026-10-19T00:00:00.000Z",
          },
        ]),
    } as never);
    const recoveryEvidence = Layer.succeed(RecoveryEvidenceStore, {} as never);
    const program = Effect.gen(function* () {
      yield* runMigrations(V12_MIGRATIONS);
      yield* seed;
      yield* admit;
      const result = yield* runExecution(
        executionId,
        { _tag: "Recovery" },
        principal,
      );
      const sql = yield* SqlClient;
      const leases = yield* sql.unsafe<{ count: number }>(
        "SELECT COUNT(*) AS count FROM execution_leases WHERE execution_id = ?",
        [executionId],
      );
      return { result, leases: leases[0]?.count ?? -1 };
    });
    const result = await run(
      program,
      Layer.mergeAll(app.layer, attention, recoveryEvidence),
    );
    expect(result.result._tag).toBe("RecoveryBlocked");
    expect(result.leases).toBe(0);
    expect(calls).toEqual({ dispatch: 0, drive: 0 });
  });

  registerDriverMatrixTests();

  it("does not load or audit P5 authority when there is no pending requirement", async () => {
    const calls = { dispatch: 0, drive: 0 };
    const app = makeApp(yieldedSettlement, { calls });
    let requirementReads = 0;
    let authorityReads = 0;
    const requirementPort = Layer.succeed(SandboxPolicyRequirementReadPort, {
      findPendingByExecution: () => {
        requirementReads += 1;
        return Effect.succeed(Option.none());
      },
      comparePreIntentSource: () => Effect.succeed(undefined),
    });
    const currentAuthorityPort = Layer.succeed(
      CurrentSandboxAuthoritySnapshotPort,
      {
        loadCurrentVerifiedV2: () => {
          authorityReads += 1;
          return Effect.succeed({
            _tag: "Unavailable",
            failure: "SourceUnreadable",
          });
        },
      },
    );
    const program = Effect.gen(function* () {
      yield* runMigrations(V12_MIGRATIONS);
      yield* seed;
      yield* admit;
      return yield* runExecution(executionId, { _tag: "Recovery" }, principal);
    });
    const outcome = await run(
      program,
      Layer.mergeAll(app.layer, requirementPort, currentAuthorityPort),
    );
    expect(outcome._tag).not.toBe("RecoveryBlocked");
    expect(requirementReads).toBe(1);
    expect(authorityReads).toBe(0);
    expect(calls).toEqual({ dispatch: 1, drive: 1 });
  });

  it("persists typed provider unavailability and blocks exact-policy reprobe after restart", async () => {
    const calls = { dispatch: 0, drive: 0 };
    const policyDigest = "a".repeat(64);
    const outcome = {
      _tag: "SandboxProviderUnavailable" as const,
      outcome: {
        _tag: "SandboxProviderUnavailable" as const,
        projectId,
        workspaceId,
        executionId,
        episodeBinding: workEpisode(workId),
        policyRevision: 1,
        policyDigest,
        profileId: "ReadOnly" as const,
        providerId: "bwrap",
        providerVersion: "bwrap-v1",
        capabilityRevision: "1",
        probeEvidenceRef: "probe-ref",
        failureCode: "ProviderUnavailable",
        actionBinding: {
          identity: { executionId, logicalStepNo: 0, repairAttempt: 0 },
          providerTurnId: providerTurnInferenceId(
            parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789a1"),
            0,
          ),
          logicalActionId: "lac_p50_driver",
          actionIndex: 0,
          callRef: "call_p50_driver",
          invocationId: "tin_p50_driver" as never,
        },
      },
    } satisfies ExecutionDriveOutcome;
    const policy = {
      projectId,
      workspaceId,
      executionId,
      episodeBinding: workEpisode(workId),
      policyRevision: 1,
      expectedExecutionRevision: 0,
      expectedPolicyRevision: 0,
      profile: "ReadOnly",
      providerId: "bwrap",
      networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
      policyDigest,
      permissionGrantId: "pgr_p50_test",
      grantPermissionCommandId: "cmd_p50_test",
      grantIssuerPrincipal: "user:operator",
      operatorConfigRevision: 1,
      operatorConfigDigest: "b".repeat(64),
      actorPrincipal: "user:operator",
      decisionCommandId: "cmd_p50_decision",
      issuedAt: "2026-10-19T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
    } as unknown as SandboxPolicyDecision;
    let persisted: SandboxProviderUnavailableFactV1 | undefined;
    const unavailableFacts = Layer.succeed(SandboxProviderUnavailableStore, {
      record: (
        input: import("../../../packages/ports/src/index.js").RecordSandboxProviderUnavailableInput,
      ) =>
        Effect.sync(() => {
          persisted = {
            attentionFactId: "att_p50_driver",
            eventId: "evt_p50_driver" as never,
            ...input.outcome,
            firstDetectedAt: input.firstDetectedAt,
          } as SandboxProviderUnavailableFactV1;
          return persisted;
        }),
      findByExecutionAndRevision: () => Effect.succeed(persisted),
      findByEventId: () => Effect.succeed(undefined),
      list: () => Effect.succeed(persisted === undefined ? [] : [persisted]),
    } as never);
    const sandboxDecisions = Layer.succeed(SandboxPolicyDecisionStore, {
      findExact: () =>
        Effect.succeed(
          Option.some({
            decision: policy,
            result: {
              effectivePolicySnapshot: {
                kind: "OsEnforced",
                projectId,
                workspaceId,
                executionId,
                episodeBinding: workEpisode(workId),
                workspaceRevision: 1,
                resourceBoundaryRevision: 1,
                resourceBoundaryDigest: "c".repeat(64),
                sandboxEnvironmentBasisDigest: "d".repeat(64),
                policyRevision: 1,
                expiresAt: policy.expiresAt,
                profile: "ReadOnly",
                providerId: "bwrap",
                providerVersion: "bwrap-v1",
                capabilityRevision: 1,
                osFamily: "Linux",
                osBuild: "test-build",
                qualificationEvidenceRef: `blob:sha256:${"e".repeat(64)}`,
                networkPolicy: {
                  version: 1,
                  mode: "Disabled",
                  destinations: [],
                },
                networkPolicyDigest: "f".repeat(64),
                networkBrokerControls: {
                  version: 1,
                  egress: "BrokerOnly",
                  dns: "BrokerResolveAndPin",
                  addressPolicy: "SandboxPublicInternetDenyV1",
                  redirectMaxHops: 5,
                  tlsIdentity: "OriginCertificateSniHostMatch",
                },
                providerRegistryRevision: 1,
                providerRegistryDigest: "1".repeat(64),
                sandboxHandleBindingDigest: "2".repeat(64),
                mounts: [],
                environmentAllowlist: [],
                limits: {
                  wallTimeMs: 1,
                  stdoutBytes: 1,
                  stderrBytes: 1,
                  processCount: 1,
                  memoryBytes: 1,
                  cpuTimeMs: 1,
                },
                auditRefs: [],
                authorityBundleRevision: 1,
                authorityBundleDigest: "3".repeat(64),
                operatorConfigRevision: 1,
                operatorConfigDigest: "b".repeat(64),
                version: 1,
              },
            },
          } as never),
        ),
      findCurrentForExecution: () =>
        Effect.succeed(
          Option.some({
            decision: policy,
            result: {
              effectivePolicySnapshot: {
                kind: "OsEnforced",
                projectId,
                workspaceId,
                executionId,
                episodeBinding: workEpisode(workId),
                workspaceRevision: 1,
                resourceBoundaryRevision: 1,
                resourceBoundaryDigest: "c".repeat(64),
                sandboxEnvironmentBasisDigest: "d".repeat(64),
                policyRevision: 1,
                expiresAt: policy.expiresAt,
                profile: "ReadOnly",
                providerId: "bwrap",
                providerVersion: "bwrap-v1",
                capabilityRevision: 1,
                osFamily: "Linux",
                osBuild: "test-build",
                qualificationEvidenceRef: `blob:sha256:${"e".repeat(64)}`,
                networkPolicy: {
                  version: 1,
                  mode: "Disabled",
                  destinations: [],
                },
                networkPolicyDigest: "f".repeat(64),
                networkBrokerControls: {
                  version: 1,
                  egress: "BrokerOnly",
                  dns: "BrokerResolveAndPin",
                  addressPolicy: "SandboxPublicInternetDenyV1",
                  redirectMaxHops: 5,
                  tlsIdentity: "OriginCertificateSniHostMatch",
                },
                providerRegistryRevision: 1,
                providerRegistryDigest: "1".repeat(64),
                sandboxHandleBindingDigest: "2".repeat(64),
                mounts: [],
                environmentAllowlist: [],
                limits: {
                  wallTimeMs: 1,
                  stdoutBytes: 1,
                  stderrBytes: 1,
                  processCount: 1,
                  memoryBytes: 1,
                  cpuTimeMs: 1,
                },
                auditRefs: [],
                authorityBundleRevision: 1,
                authorityBundleDigest: "3".repeat(64),
                operatorConfigRevision: 1,
                operatorConfigDigest: "b".repeat(64),
                version: 1,
              },
            },
          } as never),
        ),
      insertCommitted: () => Effect.void,
    } as never);
    const actionBinding =
      outcome._tag === "SandboxProviderUnavailable"
        ? outcome.outcome.actionBinding
        : undefined;
    const stepRecord =
      actionBinding === undefined
        ? undefined
        : {
            identity: actionBinding.identity,
            providerTurnId: actionBinding.providerTurnId,
            state: "ActionsInProgress" as const,
            nextActionIndex: actionBinding.actionIndex,
            revision: 1,
            updatedAt: "2026-10-19T00:00:00.000Z",
          };
    let persistedStep:
      | import("../../../packages/ports/src/index.js").AgentLoopStepRecord
      | undefined = stepRecord;
    const actionRecord =
      actionBinding === undefined
        ? undefined
        : {
            identity: actionBinding.identity,
            actionIndex: actionBinding.actionIndex,
            logicalActionId: actionBinding.logicalActionId,
            callRef: actionBinding.callRef,
            routeKind: "Executable" as const,
            actionKind: "shell",
            inputHash: "b".repeat(64),
            state: "Pending" as const,
            revision: 0,
            updatedAt: "2026-10-19T00:00:00.000Z",
          };
    let persistedAction:
      | import("../../../packages/ports/src/index.js").AgentLoopStepActionRecord
      | undefined = actionRecord;
    const loopStepStore = Layer.succeed(AgentLoopStepStore, {
      find: () =>
        Effect.succeed(
          persistedStep === undefined
            ? Option.none()
            : Option.some(persistedStep),
        ),
      listActions: () =>
        Effect.succeed(persistedAction === undefined ? [] : [persistedAction]),
      transitionAction: (input: {
        readonly next: import("../../../packages/ports/src/index.js").AgentLoopStepActionRecord;
      }) =>
        Effect.sync(() => {
          persistedAction = input.next;
          return input.next;
        }),
      transition: (input: {
        readonly next: import("../../../packages/ports/src/index.js").AgentLoopStepRecord;
      }) =>
        Effect.sync(() => {
          persistedStep = input.next;
          return input.next;
        }),
    } as never);
    const app = makeApp(outcome, { calls });
    const program = Effect.gen(function* () {
      yield* runMigrations(V12_MIGRATIONS);
      yield* seed;
      yield* admit;
      const first = yield* runExecution(
        executionId,
        { _tag: "Recovery" },
        principal,
      );
      const second = yield* runExecution(
        executionId,
        { _tag: "Recovery" },
        principal,
      );
      const sql = yield* SqlClient;
      const executionRows = yield* sql.unsafe<{
        readonly settlement_kind: string | null;
        readonly settled_at: string | null;
      }>(
        `SELECT settlement_kind, settled_at FROM executions WHERE execution_id = ?`,
        [executionId],
      );
      return { first, second, execution: executionRows[0] };
    });
    const result = await run(
      program,
      Layer.mergeAll(
        app.layer,
        unavailableFacts,
        sandboxDecisions,
        loopStepStore,
      ),
    );
    expect(result.first._tag).toBe("RecoveryBlocked");
    expect(result.second._tag).toBe("RecoveryBlocked");
    expect(calls).toEqual({ dispatch: 1, drive: 1 });
    expect(persisted?.failureCode).toBe("ProviderUnavailable");
    expect(persistedAction).toMatchObject({
      state: "TerminalRejected",
      disposition: {
        _tag: "SandboxUnavailableV1",
        attentionFactId: persisted?.attentionFactId,
        invocationId: "tin_p50_driver",
      },
    });
    expect(persistedStep).toMatchObject({
      state: "StepEffectsCommitted",
      nextActionIndex: 1,
    });
    expect(result.execution).toEqual({
      settlement_kind: null,
      settled_at: null,
    });
  });
});
