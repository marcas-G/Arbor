import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandGateway, semanticRequestFingerprint } from "@arbor/application";
import {
  parse,
  ResourceBoundaryRevision,
  type SandboxPolicyCandidateReadV2,
  type WorkspaceId,
} from "@arbor/domain";
import { runExecution } from "@arbor/execution-runtime";
import {
  ExecutionScheduler,
  PermissionGrantRepository,
  ProjectionQueryPort,
  ResourceOwnershipRepository,
  TransactionPort,
  WorkWaitStore,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ensureLegacyProjectResourceSourceFixture } from "../../../tests/support/legacy-project-resource-source.js";
import {
  createCurrentSchemaTestDatabaseFactory,
  type Schema44TestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import { admitExecution, evaluateAndSelect } from "../src/index.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../src/settings/project-resource-profiles.js";
import {
  actor,
  commandId,
  context,
  envelope,
  exe1,
  exe2,
  principal,
  projectId,
  projectPayload,
  readFinalSliceTables,
  readFirstExecutionDiagnostics,
  type SliceAcceptanceResult,
  sandboxAuthorityFixture,
  sandboxDecisionActor,
  sandboxDecisionPrincipal,
  sandboxGrantId,
  sessionId,
  shellGrantId,
  sliceAuthority,
  turns,
  workId,
  workPayload,
  workspaceId,
} from "./slice-acceptance-support.js";
import { buildTrustedLocalTestSingleWorkspaceLayer } from "./support/test-composition.js";

let schema44Factory: Schema44TestDatabaseFactory | undefined;
const schema44Cleanups: Array<() => void> = [];
const scratchDirectories: string[] = [];

beforeAll(async () => {
  schema44Factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".p5-slice-acceptance-template-",
  });
}, 120_000);

afterAll(() => schema44Factory?.cleanup(), 120_000);

const createSchema44Case = () => {
  if (schema44Factory === undefined) {
    throw new Error("Schema-42 test database factory was not prepared.");
  }
  return schema44Factory.create();
};

afterEach(() => {
  for (const cleanup of schema44Cleanups.splice(0)) cleanup();
  for (const directory of scratchDirectories.splice(0)) {
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
}, 120_000);

describe("I0 executable/control vertical slice", () => {
  it("routes shell through ToolRuntime and Wait through ControlToolRegistry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p5-accept-"));
    scratchDirectories.push(dir);
    const fixture = createSchema44Case();
    schema44Cleanups.push(fixture.cleanup);
    const projectResourceProfiles = makeProjectResourceProfilePort(
      projectResourceProfilesFromEnvironment({ ARBOR_PROJECT_ROOT: dir }),
    );
    const profile = Effect.runSync(projectResourceProfiles.list())[0];
    if (profile === undefined || !profile.available) {
      throw new Error("P5 host Project Profile must be available");
    }
    const resolvedProfile = Effect.runSync(
      projectResourceProfiles.resolve(
        profile.resourceProfileRef,
        profile.version,
      ),
    );
    if (Option.isNone(resolvedProfile)) {
      throw new Error("P5 host Project Profile did not resolve");
    }
    const canonicalRoot = resolvedProfile.value.canonicalAddress.path;
    expect(canonicalRoot).toBe(realpathSync(dir));
    const selectedProjectPayload = projectPayload({
      _tag: "Profile",
      resourceProfileRef: profile.resourceProfileRef,
      version: profile.version,
    });
    const app = buildTrustedLocalTestSingleWorkspaceLayer(
      {
        databaseFile: fixture.databaseFilename,
        providerTurns: turns,
        projectResourceProfiles,
        trustedHostConfigurationSource: sandboxAuthorityFixture.source,
      },
      true,
    );

    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* ensureLegacyProjectResourceSourceFixture();
          const gateway = yield* CommandGateway;
          const scheduler = yield* ExecutionScheduler;
          const sql = yield* SqlClient;

          const created = yield* gateway.execute(
            envelope("CreateProject", selectedProjectPayload, commandId("1")),
            context,
            sliceAuthority(
              "CreateProjectAuthority",
              selectedProjectPayload,
              commandId("1"),
            ),
          );
          const assigned = yield* gateway.execute(
            envelope("AssignWork", workPayload, commandId("2")),
            context,
            sliceAuthority("AssignWorkAuthority", workPayload, commandId("2")),
          );
          const shellGrantPayload = {
            permissionGrantId: shellGrantId,
            issuer: principal,
            subject: { _tag: "WorkspaceAgent" as const, workspaceId },
            capability: "shell:exec",
            target: workspaceId,
            expiresAt: "2099-12-31T00:00:00.000Z",
          };
          const shellGrantCommandId = commandId("5");
          const shellGrantReceipt = yield* gateway.execute(
            {
              commandType: "GrantPermission",
              commandId: shellGrantCommandId,
              projectId,
              actor,
              issuedAt: "2026-10-20T00:00:00.000Z",
              payload: shellGrantPayload,
            },
            { _tag: "External", principal },
            {
              _tag: "GrantPermissionAuthority",
              principal,
              commandId: shellGrantCommandId,
              semanticRequestFingerprint: semanticRequestFingerprint({
                commandType: "GrantPermission",
                projectId,
                actor,
                schemaVersion: "2",
                payload: shellGrantPayload,
              }),
              projectId,
              permissionGrantId: shellGrantId,
            },
          );
          if (shellGrantReceipt.resolution._tag !== "Committed") {
            return yield* Effect.die({
              _tag: "P5ShellGrantFailed",
              receipt: shellGrantReceipt,
            });
          }

          // Current P11/V6 sandbox policy candidates bind an exact managed
          // Git worktree, not the historical FileTree-only P5 fixture. Keep
          // the P1 creation path above, then model the host-owned activation
          // facts that exist before an executable Work action is admitted.
          const managedWorktreeRoot = realpathSync(process.cwd());
          yield* sql.unsafe(
            `UPDATE workspaces
                SET responsibility_revision = 1,
                    resource_boundary = ?,
                    resource_boundary_revision = 1,
                    revision = revision + 1,
                    updated_at = 't'
              WHERE workspace_id = ? AND project_id = ? AND lifecycle = 'Active'`,
            [
              JSON.stringify({
                basisResponsibilityRevision: 1,
                addresses: [{ _tag: "GitWorktree", path: managedWorktreeRoot }],
              }),
              workspaceId,
              projectId,
            ],
          );
          yield* sql.unsafe(
            `INSERT INTO worktrees (
               worktree_id, project_id, workspace_id, path,
               repository_ref, branch, state, created_at, retired_at
             ) VALUES ('wt_p5_slice_current', ?, ?, ?, NULL, NULL,
                       'Active', 't', NULL)`,
            [projectId, workspaceId, managedWorktreeRoot],
          );

          // Story precondition (out of P1–P4 slice scope): the Workspace already
          // holds the resource-ownership claim for its boundary region. No
          // P1–P4 command establishes ownership; it is a governance fact.
          const ownership = yield* ResourceOwnershipRepository;
          const tx0 = yield* TransactionPort;
          yield* tx0.transact(
            ownership.insertClaim({
              claimId: "roc_018f2b3c-4d5e-7abc-8def-0123456789a1",
              workspaceId,
              region: {
                resourceSpaceId: "filesystem",
                // P12 `09`: the production resolver emits the frozen object
                // encoding with an ABSOLUTE normalized path (P1 `04` §3.3);
                // the claim fixture must match it.
                normalizedRegion: {
                  kind: "GitWorktree",
                  path: managedWorktreeRoot,
                },
              },
              sourceAddressSnapshot: {
                _tag: "GitWorktree",
                path: managedWorktreeRoot,
              },
              resourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
              resolvedAtEnvironmentRevision: "local",
              createdAt: "t",
              releasedAt: null,
            }),
          );

          const step = yield* evaluateAndSelect(workspaceId, principal, {
            _tag: "WorkSelected",
          });
          const decision = step.decision;

          const firstAdmit = yield* admitExecution(
            workspaceId,
            exe1,
            { _tag: "Work", workId },
            principal,
          );
          const conflict = yield* admitExecution(
            workspaceId,
            exe2,
            { _tag: "Work", workId },
            principal,
          );

          // The decision capability is a standing, exact grant before P4
          // captures the action's immutable authority-source revision. The
          // later human policy choice must not manufacture or widen tool
          // authority while that action is pending.
          const grantExpiresAt = "2099-12-31T00:00:00.000Z";
          const grantPayload = {
            permissionGrantId: sandboxGrantId,
            issuer: principal,
            subject: {
              _tag: "HumanPrincipal" as const,
              principal: sandboxDecisionPrincipal,
            },
            capability: "DecideSandboxPolicy",
            target: exe1,
            expiresAt: grantExpiresAt,
          };
          const grantCommandId = commandId("3");
          const grantFingerprint = semanticRequestFingerprint({
            commandType: "GrantPermission",
            projectId,
            actor,
            schemaVersion: "2",
            payload: grantPayload,
          });
          const grantReceipt = yield* gateway.execute(
            envelope("GrantPermission", grantPayload, grantCommandId),
            { _tag: "External", principal },
            {
              _tag: "GrantPermissionAuthority",
              principal,
              commandId: grantCommandId,
              semanticRequestFingerprint: grantFingerprint,
              projectId,
              permissionGrantId: sandboxGrantId,
              sandboxPolicyIssuerBinding: {
                executionId: exe1,
                operatorConfigRevision:
                  sandboxAuthorityFixture.bundle.operatorConfigRevision,
                operatorConfigDigest:
                  sandboxAuthorityFixture.bundle.operatorConfigDigest,
                authorityBundleRevision:
                  sandboxAuthorityFixture.bundle.bundleRevision,
                authorityBundleDigest: sandboxAuthorityFixture.bundleDigest,
                providerRegistryRevision:
                  sandboxAuthorityFixture.bundle.providerRegistryRevision,
                providerRegistryDigest:
                  sandboxAuthorityFixture.bundle.providerRegistryDigest,
              },
            },
          );
          if (grantReceipt.resolution._tag !== "Committed") {
            return yield* Effect.die({
              _tag: "P5SandboxPolicyGrantFailed",
              receipt: grantReceipt,
            });
          }

          const policyInterruption = yield* runExecution(
            exe1,
            { _tag: "WorkSelected" },
            principal,
          );
          if (policyInterruption._tag !== "SandboxPolicyRequiredInterruption") {
            return yield* Effect.die({
              _tag: "P5ExpectedSandboxPolicyInterruption",
              actual: policyInterruption._tag,
            });
          }

          const projection = yield* ProjectionQueryPort;
          const detail = yield* projection.query<
            { readonly workspaceId: WorkspaceId },
            {
              readonly sandboxPolicyCandidateRead?: SandboxPolicyCandidateReadV2;
            }
          >("workspace-detail", { workspaceId });
          const candidateRead = detail.value.sandboxPolicyCandidateRead;
          const trustedCandidate = candidateRead?.candidates.find(
            (candidate) => candidate.kind === "TrustedLocalUnconfinedV1",
          );
          if (candidateRead === undefined || trustedCandidate === undefined) {
            return yield* Effect.die({
              _tag: "P5SandboxPolicyCandidateMissing",
              detail: detail.value,
            });
          }

          const grants = yield* PermissionGrantRepository;
          const persistedGrant = yield* tx0.transact(
            grants.findById(sandboxGrantId),
          );
          const persistedProvenance = yield* tx0.transact(
            grants.findSandboxPolicyGrantIssuerProvenanceByGrantId(
              sandboxGrantId,
            ),
          );
          if (
            Option.isNone(persistedGrant) ||
            Option.isNone(persistedProvenance)
          ) {
            return yield* Effect.die({
              _tag: "P5SandboxPolicyGrantEvidenceMissing",
            });
          }

          const policyPayload = {
            projectId,
            workspaceId,
            executionId: exe1,
            episodeBinding: candidateRead.commonPreconditions.episodeBinding,
            expectedEpisodeRevision:
              candidateRead.commonPreconditions.expectedEpisodeRevision,
            expectedPolicyRevision:
              candidateRead.commonPreconditions.latestCommittedPolicyRevision,
            expectedWorkspaceRevision:
              candidateRead.commonPreconditions.workspaceRevision,
            expectedResourceBoundaryRevision:
              candidateRead.commonPreconditions.resourceBoundaryRevision,
            expectedSandboxHandleBindingDigest:
              trustedCandidate.sandboxHandleBindingDigest,
            expectedAuthorityBundleRevision:
              candidateRead.commonPreconditions.authorityBundleRevision,
            expectedAuthorityBundleDigest:
              candidateRead.commonPreconditions.authorityBundleDigest,
            expectedOperatorConfigRevision:
              candidateRead.commonPreconditions.operatorConfigRevision,
            expectedOperatorConfigDigest:
              candidateRead.commonPreconditions.operatorConfigDigest,
            profile: "FullAccess" as const,
            providerId: "TrustedLocal",
            networkPolicy: {
              kind: "TrustedLocalUnconfinedV1" as const,
              version: 1 as const,
            },
            decisionExpiresAt: "2099-12-30T00:00:00.000Z",
          };
          const policyCommandId = commandId("4");
          const policyFingerprint = semanticRequestFingerprint({
            commandType: "DecideSandboxPolicy",
            projectId,
            actor: sandboxDecisionActor,
            schemaVersion: "2",
            payload: policyPayload,
          });
          const policyReceipt = yield* gateway.execute(
            {
              ...envelope(
                "DecideSandboxPolicy",
                policyPayload,
                policyCommandId,
              ),
              actor: sandboxDecisionActor,
            },
            { _tag: "External", principal: sandboxDecisionPrincipal },
            {
              _tag: "SandboxPolicyDecisionAuthority",
              principal: sandboxDecisionPrincipal,
              commandId: policyCommandId,
              semanticRequestFingerprint: policyFingerprint,
              projectId,
              workspaceId,
              executionId: exe1,
              episodeBinding: candidateRead.commonPreconditions.episodeBinding,
              episodeRevision:
                candidateRead.commonPreconditions.expectedEpisodeRevision,
              permissionGrant: persistedGrant.value,
              issuerProvenance: persistedProvenance.value,
              authorityBundleRevision:
                candidateRead.commonPreconditions.authorityBundleRevision,
              authorityBundleDigest:
                candidateRead.commonPreconditions.authorityBundleDigest,
              providerRegistryRevision:
                sandboxAuthorityFixture.bundle.providerRegistryRevision,
              providerRegistryDigest:
                sandboxAuthorityFixture.bundle.providerRegistryDigest,
              operatorConfigRevision:
                candidateRead.commonPreconditions.operatorConfigRevision,
              operatorConfigDigest:
                candidateRead.commonPreconditions.operatorConfigDigest,
            },
          );
          if (policyReceipt.resolution._tag !== "Committed") {
            return yield* Effect.die({
              _tag: "P5SandboxPolicyDecisionFailed",
              receipt: policyReceipt,
            });
          }

          const firstSettlement = yield* runExecution(
            exe1,
            { _tag: "WorkSelected" },
            principal,
          );
          const { toolEvidenceRows, readmissionDiagnostic } =
            yield* readFirstExecutionDiagnostics(exe1, firstSettlement);
          if (
            firstSettlement._tag !== "Completed" ||
            firstSettlement.result?._tag !== "Yielded"
          ) {
            return yield* Effect.die({
              _tag: "P5ExpectedYieldedBeforeReadmission",
              diagnosticJson: JSON.stringify(readmissionDiagnostic),
            });
          }

          const waitsAfterYield = yield* sql.unsafe<{ count: number }>(
            "SELECT COUNT(*) AS count FROM work_waits",
          );
          const tx = yield* TransactionPort;
          const waitStore = yield* WorkWaitStore;
          yield* tx.transact(waitStore.clear(workId));
          const woken = yield* scheduler.reevaluate(workspaceId, {
            _tag: "HumanIntervention",
          });
          const waitsAfterWake = yield* sql.unsafe<{ count: number }>(
            "SELECT COUNT(*) AS count FROM work_waits",
          );

          const readmission = yield* Effect.match(
            admitExecution(
              workspaceId,
              exe2,
              { _tag: "Work", workId },
              principal,
            ),
            {
              onFailure: (failure) => ({ _tag: "Failure" as const, failure }),
              onSuccess: () => ({ _tag: "Success" as const }),
            },
          );
          if (readmission._tag === "Failure") {
            const failure =
              typeof readmission.failure === "object" &&
              readmission.failure !== null
                ? {
                    tag:
                      "_tag" in readmission.failure
                        ? String(readmission.failure._tag)
                        : "Unknown",
                    sourceKind:
                      "sourceKind" in readmission.failure
                        ? String(readmission.failure.sourceKind)
                        : null,
                    executionId:
                      "executionId" in readmission.failure
                        ? String(readmission.failure.executionId)
                        : null,
                  }
                : String(readmission.failure).slice(0, 200);
            return yield* Effect.die({
              _tag: "P5ReadmissionBlockedAfterYield",
              diagnostic: {
                failure,
                ...readmissionDiagnostic,
              },
            });
          }
          const secondSettlement = yield* runExecution(
            exe2,
            { _tag: "WorkSelected" },
            principal,
          );

          const finalTables = yield* readFinalSliceTables(workId, sessionId);

          return {
            created: created.resolution._tag,
            assigned: assigned.resolution._tag,
            decision: decision._tag,
            selections: step.selections,
            focus: decision._tag === "AdmitWork" ? "Work" : decision._tag,
            firstAdmit: (firstAdmit as { resolution: { _tag: string } })
              .resolution._tag,
            conflict: (() => {
              const resolution = (
                conflict as {
                  resolution: { _tag: string; error?: { _tag: string } };
                }
              ).resolution;
              return resolution._tag === "TerminalRejected"
                ? (resolution.error?._tag ?? "TerminalRejected")
                : resolution._tag;
            })(),
            firstSettlement,
            secondSettlement,
            waitsAfterYield: Number(waitsAfterYield[0]?.count ?? 0),
            invocations: finalTables.invocations,
            toolEvidenceRows,
            woken: woken._tag,
            waitsAfterWake: Number(waitsAfterWake[0]?.count ?? 0),
            works: finalTables.works,
            executions: finalTables.executions,
            entries: finalTables.entries,
            verificationTables: finalTables.verificationTables,
          };
        }),
        app,
      ) as unknown as Effect.Effect<SliceAcceptanceResult, unknown, never>,
    );

    expect(result.created).toBe("Committed");
    expect(result.assigned).toBe("Committed");
    expect(result.selections).toEqual([workId]);
    expect(result.decision).toBe("AdmitWork");
    expect(result.focus).toBe("Work");
    expect(result.firstAdmit).toBe("Committed");
    expect(result.conflict).toBe("ActiveExecutionConflict");

    expect(result.firstSettlement._tag).toBe("Completed");
    expect(result.secondSettlement._tag).toBe("Completed");
    if (result.firstSettlement._tag === "Completed") {
      expect(result.firstSettlement.result?._tag).toBe("Yielded");
    }
    if (result.secondSettlement._tag === "Completed") {
      expect(result.secondSettlement.result?._tag).toBe("Yielded");
    }

    expect(result.waitsAfterYield).toBe(1);
    expect(result.woken).toBe("AdmitWork");
    expect(result.waitsAfterWake).toBe(0);
    expect(result.invocations).toHaveLength(1);
    expect(result.toolEvidenceRows).toHaveLength(1);
    expect(result.toolEvidenceRows[0]).toMatchObject({
      tool_name: "shell",
      effect_admission_state: "MayHaveStarted",
      recovery_binding_state: "Bound",
      settlement_kind: "Success",
      settlement_tag: "Success",
      observation_format_version: "p4-canonical-tool-observation-v1",
      observation_tag: "Success",
      observation_storage_type: "blob",
      observation_sha_length: 64,
      observation_sha_is_lower_hex: 1,
      binding_tool_definition_hash_length: 64,
      binding_tool_definition_hash_is_lower_hex: 1,
    });
    expect(result.toolEvidenceRows[0]?.observation_json_bytes).toBeGreaterThan(
      0,
    );
    expect(
      result.toolEvidenceRows[0]?.observation_json_bytes,
    ).toBeLessThanOrEqual(16_384);
    expect(result.invocations[0]?.tool_name).toBe("shell");
    expect(
      JSON.parse(result.invocations[0]?.arguments_json ?? "{}"),
    ).toMatchObject({
      command: "echo hello",
    });
    expect(
      result.invocations[0]?.settlement_kind,
      JSON.stringify({
        invocation: result.invocations[0],
        observations: result.entries
          .filter((entry) => entry.entry_kind === "Observation")
          .map((entry) => JSON.parse(entry.payload_json) as unknown),
      }),
    ).toBe("Success");
    expect(
      JSON.parse(result.invocations[0]?.resolved_regions_json ?? "[]"),
    ).not.toHaveLength(0);

    expect(result.works.map((w) => w.lifecycle)).toEqual(["Open"]);
    expect(new Set(result.executions.map((e) => e.session_id))).toEqual(
      new Set([sessionId]),
    );
    expect(result.executions.map((e) => e.settlement_kind)).toEqual([
      "Completed",
      "Completed",
    ]);

    const kinds = result.entries.map((e) => e.entry_kind);
    expect(kinds).toContain("ModelOutput");
    expect(kinds).toContain("Observation");
    const observations = result.entries
      .filter((e) => e.entry_kind === "Observation")
      .map(
        (e) =>
          JSON.parse(e.payload_json) as {
            _tag?: string;
            source?: string;
            observation?: { text?: string };
            outputText?: string;
            status?: string;
          },
      );
    const shellObservation = observations.find(
      (o) =>
        (o._tag === "ToolResult" || o._tag === "ControlResult") &&
        o.status === "Succeeded" &&
        JSON.stringify(o).includes("exitCode"),
    );
    expect(shellObservation).toBeDefined();
    expect(shellObservation?.outputText).toContain('\\"exitCode\\":0');
    expect(observations.some((o) => o._tag === "DirectiveUnsupported")).toBe(
      false,
    );

    // P8 verification tables remain available in the current schema fixture.
    expect([...result.verificationTables].sort()).toEqual([
      "retry_verification_legacy_dispositions",
      "retry_verification_origins",
      "verification_conclusion_v2_activation_highwaters",
      "verification_evidence",
      "verification_executions",
      "verification_signal_reconciliation_attention_facts",
      "verification_signal_reconciliation_attention_queue",
      "verification_signal_reconciliation_attention_rows",
      "verification_signal_reconciliations",
      "verifications",
    ]);
  }, 120_000);
});
