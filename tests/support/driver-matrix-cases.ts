import { createHash } from "node:crypto";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { expect, it } from "vitest";
import {
  P38_MIGRATIONS,
  runMigrations,
} from "../../adapters/persistence-sqlite/src/index.js";
import {
  CommandId,
  decodeCanonicalSandboxPolicyDecisionCommittedInternalV1,
  type EffectivePolicySummaryV1,
  encodeEffectivePolicySummaryV1,
  encodeNetworkPolicyV1,
  encodeSandboxPolicyDecisionCommittedInternalV1,
  networkBrokerControlsV1ForMode,
  PermissionGrantId,
  Principal,
  ProviderTurnId,
  parse,
  type SandboxAuthorityBundleSnapshotV2,
  type SandboxPolicyDecision,
  type SandboxPolicyDecisionCommittedInternalV1,
  Sha256,
  ToolInvocationId,
} from "../../packages/domain/dist/index.js";
import { runExecution } from "../../packages/execution-runtime/src/index.js";
import {
  CurrentSandboxAuthoritySnapshotPort,
  SandboxPolicyDecisionStore,
  SandboxPolicyRequirementReadPort,
  type SandboxPolicyRequirementV1,
} from "../../packages/ports/dist/index.js";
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
} from "./driver-test-support.js";
import {
  workEpisode,
  yieldedSettlement,
} from "./execution-episode-fixtures.js";

export const registerDriverMatrixTests = (): void => {
  it.each([
    { bundleRevision: 2, bundleDigest: "5".repeat(64), expected: "allowed" },
    { bundleRevision: 1, bundleDigest: "1".repeat(64), expected: "parked" },
  ] as const)(
    "checks a valid TrustedLocal result against the current V2 bundle ($expected)",
    async ({ bundleRevision, bundleDigest, expected }) => {
      const calls = { dispatch: 0, drive: 0 };
      const app = makeApp(yieldedSettlement, { calls });
      const digest = (value: string) =>
        createHash("sha256").update(value, "utf8").digest("hex");
      const decisionCommandId = parse(CommandId)(
        "cmd_018f2b3c-4d5e-7abc-8def-0123456789a2",
      );
      const snapshot: EffectivePolicySummaryV1 = {
        version: 1 as const,
        kind: "TrustedLocalUnconfinedV1" as const,
        projectId,
        workspaceId,
        executionId,
        episodeBinding: workEpisode(workId),
        workspaceRevision: 1,
        resourceBoundaryRevision: 1,
        resourceBoundaryDigest: "d".repeat(64),
        sandboxEnvironmentBasisDigest: "e".repeat(64),
        policyRevision: 3,
        expiresAt: "2099-01-01T00:00:00.000Z",
        trustedRuntimeIdentity: "TrustedLocal" as const,
        trustedRuntimeVersion: "builtin-v1" as const,
        profile: "FullAccess" as const,
        networkBoundary: "Unconfined" as const,
        sandboxHandleBindingDigest: "f".repeat(64),
        mounts: [
          {
            mountId: "mount_workspace",
            targetRef: {
              version: 1,
              kind: "RegionDigest",
              resourceSpace: "filesystem",
              regionIdentityDigest: "6".repeat(64),
            },
            targetIdentityDigest: "7".repeat(64),
            access: "ReadWrite",
          },
        ],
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
        authorityBundleRevision: bundleRevision,
        authorityBundleDigest: bundleDigest,
        operatorConfigRevision: 1,
        operatorConfigDigest: "3".repeat(64),
      };
      const policyDigest = digest(encodeEffectivePolicySummaryV1(snapshot));
      const policy = {
        projectId,
        workspaceId,
        executionId,
        episodeBinding: workEpisode(workId),
        policyRevision: 3,
        expectedExecutionRevision: 0,
        expectedPolicyRevision: 2,
        profile: "FullAccess",
        providerId: "TrustedLocal",
        networkPolicy: { kind: "TrustedLocalUnconfinedV1", version: 1 },
        policyDigest,
        permissionGrantId: parse(PermissionGrantId)(
          "pgr_018f2b3c-4d5e-7abc-8def-0123456789a2",
        ),
        grantPermissionCommandId: decisionCommandId,
        grantIssuerPrincipal: parse(Principal)("user:operator"),
        operatorConfigRevision: 1,
        operatorConfigDigest: "3".repeat(64),
        actorPrincipal: parse(Principal)("user:operator"),
        decisionCommandId,
        issuedAt: "2026-10-19T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
      } satisfies SandboxPolicyDecision;
      const requirement = {
        _tag: "SandboxPolicyRequirementV1",
        projectId,
        workspaceId,
        executionId,
        episodeBinding: workEpisode(workId),
        expectedEpisodeRevision: 0,
        invocationId: parse(ToolInvocationId)(
          "tin_018f2b3c-4d5e-7abc-8def-0123456789b1",
        ),
        providerTurnId: parse(ProviderTurnId)(
          "ptn_018f2b3c-4d5e-7abc-8def-0123456789b1",
        ),
        logicalStepNo: 1,
        repairAttempt: 0,
        logicalActionId: "act_currentness_test",
        actionIndex: 0,
        callRef: "call_currentness_test",
        recoveryBindingDigest: parse(Sha256)("c".repeat(64)),
      } satisfies SandboxPolicyRequirementV1;
      let requirementReads = 0;
      let decisionReads = 0;
      let authorityReads = 0;
      const requirementPort = Layer.succeed(SandboxPolicyRequirementReadPort, {
        findPendingByExecution: () => {
          requirementReads += 1;
          return Effect.succeed(Option.some(requirement));
        },
        comparePreIntentSource: () => Effect.succeed(undefined),
      });
      const encodedResult = encodeSandboxPolicyDecisionCommittedInternalV1({
        version: 1,
        commandId: decisionCommandId,
        projectId,
        workspaceId,
        executionId,
        episodeBinding: workEpisode(workId),
        policyRevision: 3,
        policyDigest,
        effectivePolicySnapshot: snapshot,
      });
      const decodedResult =
        decodeCanonicalSandboxPolicyDecisionCommittedInternalV1(
          encodedResult,
          digest,
        );
      expect(decodedResult).toBeDefined();
      const committed = {
        decision: policy,
        result: decodedResult as SandboxPolicyDecisionCommittedInternalV1,
      };
      const decisions = Layer.succeed(SandboxPolicyDecisionStore, {
        findCurrentForExecution: () => {
          decisionReads += 1;
          return Effect.succeed(Option.some(committed));
        },
      } as never);
      const currentAuthority = {
        bundle: {
          version: 2,
          sourceIdentity: "host-test",
          bundleRevision: 2,
          issuerConfigRevision: 1,
          issuerConfigDigest: "2".repeat(64),
          issuerConfig: { version: 1, revision: 1, issuers: [] },
          operatorConfigRevision: 1,
          operatorConfigDigest: "3".repeat(64),
          operatorConfig: {
            version: 1,
            revision: 1,
            environmentAllowlist: [],
            limitsByProfile: [],
            trustedLocalRuntimeVersion: "builtin-v1",
          },
          providerRegistryRevision: 1,
          providerRegistryDigest: "4".repeat(64),
          providerRegistry: { version: 1, revision: 1, entries: [] },
        },
        bundleDigest: "5".repeat(64),
        canonicalJson: "{}",
      } as SandboxAuthorityBundleSnapshotV2;
      const currentAuthorityPort = Layer.succeed(
        CurrentSandboxAuthoritySnapshotPort,
        {
          loadCurrentVerifiedV2: () => {
            authorityReads += 1;
            return Effect.succeed({
              _tag: "Available",
              snapshot: currentAuthority,
              currentHost: { osFamily: "Linux", osBuild: "test-build" },
            });
          },
        },
      );
      const program = Effect.gen(function* () {
        yield* runMigrations(P38_MIGRATIONS);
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
        Layer.mergeAll(
          app.layer,
          requirementPort,
          decisions,
          currentAuthorityPort,
        ),
      );
      expect(requirementReads).toBe(2);
      expect(decisionReads).toBe(1);
      expect(authorityReads).toBe(1);
      if (expected === "parked") {
        expect(result.result._tag).toBe("RecoveryBlocked");
        expect(result.leases).toBe(0);
        expect(calls).toEqual({ dispatch: 0, drive: 0 });
      } else {
        expect(calls).toEqual({ dispatch: 1, drive: 1 });
      }
    },
  );

  it.each([
    {
      expected: "allowed",
      decisionBundleRevision: 2,
      decisionBundleDigest: "5".repeat(64),
      authorityBundleRevision: 2,
      authorityBundleDigest: "5".repeat(64),
      decisionRegistryRevision: 1,
      decisionRegistryDigest: "4".repeat(64),
      authorityRegistryRevision: 1,
      authorityRegistryDigest: "4".repeat(64),
    },
    {
      expected: "parked",
      decisionBundleRevision: 1,
      decisionBundleDigest: "1".repeat(64),
      authorityBundleRevision: 2,
      authorityBundleDigest: "5".repeat(64),
      decisionRegistryRevision: 1,
      decisionRegistryDigest: "4".repeat(64),
      authorityRegistryRevision: 2,
      authorityRegistryDigest: "6".repeat(64),
    },
  ] as const)(
    "checks exact OsEnforced result and registry binding against the V2 bundle ($expected)",
    async (fixture) => {
      const calls = { dispatch: 0, drive: 0 };
      const app = makeApp(yieldedSettlement, { calls });
      const digest = (value: string) =>
        createHash("sha256").update(value, "utf8").digest("hex");
      const decisionCommandId = parse(CommandId)(
        "cmd_018f2b3c-4d5e-7abc-8def-0123456789a3",
      );
      const networkPolicy = {
        version: 1 as const,
        mode: "Disabled" as const,
        destinations: [],
      };
      const snapshot = {
        version: 1 as const,
        kind: "OsEnforced" as const,
        projectId,
        workspaceId,
        executionId,
        episodeBinding: workEpisode(workId),
        workspaceRevision: 1,
        resourceBoundaryRevision: 1,
        resourceBoundaryDigest: "d".repeat(64),
        sandboxEnvironmentBasisDigest: "e".repeat(64),
        policyRevision: 3,
        expiresAt: "2099-01-01T00:00:00.000Z",
        profile: "ReadOnly" as const,
        providerId: "bwrap",
        providerVersion: "bwrap-v1",
        capabilityRevision: 1,
        osFamily: "Linux" as const,
        osBuild: "test-build",
        qualificationEvidenceRef: `blob:sha256:${"8".repeat(64)}`,
        networkPolicy,
        networkPolicyDigest: digest(encodeNetworkPolicyV1(networkPolicy)),
        networkBrokerControls: networkBrokerControlsV1ForMode("Disabled"),
        providerRegistryRevision: fixture.decisionRegistryRevision,
        providerRegistryDigest: fixture.decisionRegistryDigest,
        sandboxHandleBindingDigest: "f".repeat(64),
        mounts: [
          {
            mountId: "mount_workspace",
            targetRef: {
              version: 1 as const,
              kind: "RegionDigest" as const,
              resourceSpace: "filesystem" as const,
              regionIdentityDigest: "6".repeat(64),
            },
            targetIdentityDigest: "7".repeat(64),
            access: "ReadOnly" as const,
          },
        ],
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
        authorityBundleRevision: fixture.decisionBundleRevision,
        authorityBundleDigest: fixture.decisionBundleDigest,
        operatorConfigRevision: 1,
        operatorConfigDigest: "3".repeat(64),
      };
      const policyDigest = digest(encodeEffectivePolicySummaryV1(snapshot));
      const policy = {
        projectId,
        workspaceId,
        executionId,
        episodeBinding: workEpisode(workId),
        policyRevision: 3,
        expectedExecutionRevision: 0,
        expectedPolicyRevision: 2,
        profile: "ReadOnly",
        providerId: "bwrap",
        networkPolicy: { kind: "OsEnforced" as const, policy: networkPolicy },
        policyDigest,
        permissionGrantId: parse(PermissionGrantId)(
          "pgr_018f2b3c-4d5e-7abc-8def-0123456789a3",
        ),
        grantPermissionCommandId: decisionCommandId,
        grantIssuerPrincipal: parse(Principal)("user:operator"),
        operatorConfigRevision: 1,
        operatorConfigDigest: "3".repeat(64),
        actorPrincipal: parse(Principal)("user:operator"),
        decisionCommandId,
        issuedAt: "2026-10-19T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
      } satisfies SandboxPolicyDecision;
      const requirement = {
        _tag: "SandboxPolicyRequirementV1",
        projectId,
        workspaceId,
        executionId,
        episodeBinding: workEpisode(workId),
        expectedEpisodeRevision: 0,
        invocationId: parse(ToolInvocationId)(
          "tin_018f2b3c-4d5e-7abc-8def-0123456789b2",
        ),
        providerTurnId: parse(ProviderTurnId)(
          "ptn_018f2b3c-4d5e-7abc-8def-0123456789b2",
        ),
        logicalStepNo: 1,
        repairAttempt: 0,
        logicalActionId: "act_currentness_os_test",
        actionIndex: 0,
        callRef: "call_currentness_os_test",
        recoveryBindingDigest: parse(Sha256)("c".repeat(64)),
      } satisfies SandboxPolicyRequirementV1;
      let requirementReads = 0;
      let decisionReads = 0;
      let authorityReads = 0;
      const requirementPort = Layer.succeed(SandboxPolicyRequirementReadPort, {
        findPendingByExecution: () => {
          requirementReads += 1;
          return Effect.succeed(Option.some(requirement));
        },
        comparePreIntentSource: () => Effect.succeed(undefined),
      });
      const encodedResult = encodeSandboxPolicyDecisionCommittedInternalV1({
        version: 1,
        commandId: decisionCommandId,
        projectId,
        workspaceId,
        executionId,
        episodeBinding: workEpisode(workId),
        policyRevision: 3,
        policyDigest,
        effectivePolicySnapshot: snapshot,
      });
      const decodedResult =
        decodeCanonicalSandboxPolicyDecisionCommittedInternalV1(
          encodedResult,
          digest,
        );
      expect(decodedResult).toBeDefined();
      const committed = {
        decision: policy,
        result: decodedResult as SandboxPolicyDecisionCommittedInternalV1,
      };
      const decisions = Layer.succeed(SandboxPolicyDecisionStore, {
        findCurrentForExecution: () => {
          decisionReads += 1;
          return Effect.succeed(Option.some(committed));
        },
      } as never);
      const currentAuthority = {
        bundle: {
          version: 2,
          sourceIdentity: "host-test",
          bundleRevision: fixture.authorityBundleRevision,
          issuerConfigRevision: 1,
          issuerConfigDigest: "2".repeat(64),
          issuerConfig: { version: 1, revision: 1, issuers: [] },
          operatorConfigRevision: 1,
          operatorConfigDigest: "3".repeat(64),
          operatorConfig: {
            version: 1,
            revision: 1,
            environmentAllowlist: [],
            limitsByProfile: [],
            trustedLocalRuntimeVersion: "builtin-v1",
          },
          providerRegistryRevision: fixture.authorityRegistryRevision,
          providerRegistryDigest: fixture.authorityRegistryDigest,
          providerRegistry: {
            version: 1,
            revision: fixture.authorityRegistryRevision,
            entries: [],
          },
        },
        bundleDigest: fixture.authorityBundleDigest,
        canonicalJson: "{}",
      } as SandboxAuthorityBundleSnapshotV2;
      const currentAuthorityPort = Layer.succeed(
        CurrentSandboxAuthoritySnapshotPort,
        {
          loadCurrentVerifiedV2: () => {
            authorityReads += 1;
            return Effect.succeed({
              _tag: "Available",
              snapshot: currentAuthority,
              currentHost: { osFamily: "Linux", osBuild: "test-build" },
            });
          },
        },
      );
      const program = Effect.gen(function* () {
        yield* runMigrations(P38_MIGRATIONS);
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
        Layer.mergeAll(
          app.layer,
          requirementPort,
          decisions,
          currentAuthorityPort,
        ),
      );
      expect(requirementReads).toBe(2);
      expect(decisionReads).toBe(1);
      expect(authorityReads).toBe(1);
      if (fixture.expected === "parked") {
        expect(result.result._tag).toBe("RecoveryBlocked");
        expect(result.leases).toBe(0);
        expect(calls).toEqual({ dispatch: 0, drive: 0 });
      } else {
        expect(calls).toEqual({ dispatch: 1, drive: 1 });
      }
    },
  );
};
