import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runP39MaintenanceGate } from "../src/maintenance.js";
import {
  createMaintenanceClientRunner,
  withClient,
} from "./reality-proof-migration-support.js";

const runner = createMaintenanceClientRunner();

beforeAll(() => runner.prepareTemplate(), 120_000);
afterAll(() => runner.cleanupTemplate());

describe("reconciliation facts and writer exclusion", () => {
  it("enforces the DeniedUnbound row shape and only the two allowed projection exits", async () => {
    const result = await runner.withMaintenanceClient(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* sql.unsafe("PRAGMA foreign_keys = OFF");

        const insertLegacy = (invocationId: string) =>
          sql.unsafe(
            `INSERT INTO tool_invocations (
               invocation_id, execution_id, workspace_id, tool_name, tool_version,
               side_effect_semantics, arguments_json, resolved_regions_json,
               approval_id, effect_admission_state, recovery_binding_state,
               recovery_binding_sha256, settlement_provenance,
               selected_attempt_no, selected_fact_id, intent_at, settled_at,
               settlement_kind, settlement_json, result_ref
             ) VALUES (?, 'exe_test', 'ws_test', 'read', '1', 'ReadOnly',
                       '{}', '[]', NULL, 'NotAdmitted', 'LegacyBindingUnproven',
                       NULL, NULL, NULL, NULL, 't1', NULL, NULL, NULL, NULL)`,
            [invocationId],
          );
        const deniedJson = JSON.stringify({
          _tag: "Denied",
          reasonCode: "ResourceAdmissionDenied",
          projectionVersion: 1,
        });
        const insertDeniedUnbound = (invocationId: string) =>
          sql.unsafe(
            `INSERT INTO tool_invocations (
               invocation_id, execution_id, workspace_id, tool_name, tool_version,
               side_effect_semantics, arguments_json, resolved_regions_json,
               approval_id, effect_admission_state, recovery_binding_state,
               recovery_binding_sha256, settlement_provenance,
               selected_attempt_no, selected_fact_id, intent_at, settled_at,
               settlement_kind, settlement_json, result_ref
             ) VALUES (?, 'exe_test', 'ws_test', 'read', '1', 'ReadOnly',
                       '{}', '[]', NULL, 'NotAdmitted', 'DeniedUnbound',
                       NULL, 'Ordinary', NULL, NULL, 't1', 't2', 'Denied', ?, NULL)`,
            [invocationId, deniedJson],
          );

        yield* insertDeniedUnbound("tin_denied_unbound_valid");
        yield* insertLegacy("tin_denied_unbound_transition");
        const legacyTransition = yield* sql.withTransaction(
          sql.unsafe(
            `UPDATE tool_invocations
                SET recovery_binding_state='DeniedUnbound', settled_at='t2',
                    settlement_kind='Denied', settlement_json=?,
                    settlement_provenance='Ordinary'
              WHERE invocation_id='tin_denied_unbound_transition'
              RETURNING invocation_id`,
            [deniedJson],
          ),
        );

        yield* insertLegacy("tin_bound_transition");
        const bindingSha = "a".repeat(64);
        yield* sql.unsafe(
          `INSERT INTO tool_invocation_recovery_bindings (
             invocation_id, binding_version, canonical_binding_json,
             binding_sha256, created_at
           ) VALUES ('tin_bound_transition',1,'{}',?,'t1')`,
          [bindingSha],
        );
        const claimTransition = yield* sql.withTransaction(
          sql.unsafe(
            `UPDATE tool_invocations
                SET recovery_binding_state='Bound', recovery_binding_sha256=?
              WHERE invocation_id='tin_bound_transition'
              RETURNING invocation_id`,
            [bindingSha],
          ),
        );

        const invalidMayHaveStarted = yield* Effect.exit(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* insertDeniedUnbound(
                "tin_denied_unbound_invalid_admission",
              );
              yield* sql.unsafe(
                `UPDATE tool_invocations SET effect_admission_state='MayHaveStarted'
                  WHERE invocation_id='tin_denied_unbound_invalid_admission'`,
              );
              return true;
            }),
          ),
        );
        const invalidResultRef = yield* Effect.exit(
          sql.withTransaction(
            sql.unsafe(
              `INSERT INTO tool_invocations (
                 invocation_id, execution_id, workspace_id, tool_name, tool_version,
                 side_effect_semantics, arguments_json, resolved_regions_json,
                 approval_id, effect_admission_state, recovery_binding_state,
                 recovery_binding_sha256, settlement_provenance,
                 selected_attempt_no, selected_fact_id, intent_at, settled_at,
                 settlement_kind, settlement_json, result_ref
               ) VALUES ('tin_denied_unbound_invalid_result','exe_test','ws_test','read','1',
                         'ReadOnly','{}','[]',NULL,'NotAdmitted','DeniedUnbound',NULL,
                         'Ordinary',NULL,NULL,'t1','t2','Denied',?,'art_missing')`,
              [deniedJson],
            ),
          ),
        );
        const deniedCannotAcquireBinding = yield* Effect.exit(
          sql.withTransaction(
            sql.unsafe(
              `INSERT INTO tool_invocation_recovery_bindings (
                 invocation_id,binding_version,canonical_binding_json,binding_sha256,created_at
               ) VALUES ('tin_denied_unbound_valid',1,'{}',?,'t3')`,
              ["b".repeat(64)],
            ),
          ),
        );
        const deniedCannotAcquireAttempt = yield* Effect.exit(
          sql.withTransaction(
            sql.unsafe(
              `INSERT INTO tool_invocation_effect_attempts (
                 invocation_id,attempt_no,admission_state,tool_definition_hash,
                 side_effect_semantics,profile_id,profile_version,profile_hash,
                 profile_protocol,effect_key,binding_sha256,admitted_at,
                 admission_source,admission_time_precision
               ) VALUES ('tin_denied_unbound_valid',0,'NotAdmitted',NULL,'ReadOnly',
                         NULL,NULL,NULL,NULL,NULL,NULL,NULL,'P39Claim','NotAdmitted')`,
            ),
          ),
        );
        const deniedCannotBecomeBound = yield* Effect.exit(
          sql.withTransaction(
            sql.unsafe(
              `UPDATE tool_invocations
                  SET recovery_binding_state='Bound', recovery_binding_sha256=?
                WHERE invocation_id='tin_denied_unbound_valid'`,
              ["c".repeat(64)],
            ),
          ),
        );
        const rows = yield* sql.unsafe<{
          readonly invocation_id: string;
          readonly recovery_binding_state: string;
          readonly settlement_kind: string | null;
          readonly settlement_provenance: string | null;
        }>(
          `SELECT invocation_id, recovery_binding_state, settlement_kind,
                  settlement_provenance
             FROM tool_invocations
            WHERE invocation_id IN ('tin_denied_unbound_valid',
                                     'tin_denied_unbound_transition',
                                     'tin_bound_transition')
            ORDER BY invocation_id`,
        );
        return {
          legacyTransition: legacyTransition.length,
          claimTransition: claimTransition.length,
          invalidMayHaveStarted,
          invalidResultRef,
          deniedCannotAcquireBinding,
          deniedCannotAcquireAttempt,
          deniedCannotBecomeBound,
          rows,
        };
      }),
    );
    expect(result.legacyTransition).toBe(1);
    expect(result.claimTransition).toBe(1);
    expect(result.invalidMayHaveStarted._tag).toBe("Failure");
    expect(result.invalidResultRef._tag).toBe("Failure");
    expect(result.deniedCannotAcquireBinding._tag).toBe("Failure");
    expect(result.deniedCannotAcquireAttempt._tag).toBe("Failure");
    expect(result.deniedCannotBecomeBound._tag).toBe("Failure");
    expect(result.rows).toEqual([
      {
        invocation_id: "tin_bound_transition",
        recovery_binding_state: "Bound",
        settlement_kind: null,
        settlement_provenance: null,
      },
      {
        invocation_id: "tin_denied_unbound_transition",
        recovery_binding_state: "DeniedUnbound",
        settlement_kind: "Denied",
        settlement_provenance: "Ordinary",
      },
      {
        invocation_id: "tin_denied_unbound_valid",
        recovery_binding_state: "DeniedUnbound",
        settlement_kind: "Denied",
        settlement_provenance: "Ordinary",
      },
    ]);
  }, 120_000);

  it("rejects Success from NotOccurred, allows ExpectedFailure with a distinct external result Artifact, and rejects cross-attempt selection", async () => {
    const result = await runner.withMaintenanceClient(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* sql.unsafe("PRAGMA foreign_keys = OFF");
        const invocationId = "tin_p39_selected_fact";
        const bindingSha256 = "a".repeat(64);
        const profileHash = "b".repeat(64);
        const evidenceHash = "c".repeat(64);
        yield* sql.unsafe(
          `INSERT INTO tool_invocations (
            invocation_id, execution_id, workspace_id, tool_name, tool_version,
            side_effect_semantics, arguments_json, resolved_regions_json,
            approval_id, effect_admission_state, recovery_binding_state,
            recovery_binding_sha256, settlement_provenance, selected_attempt_no,
            selected_fact_id, intent_at, settled_at, settlement_kind,
            settlement_json, result_ref
          ) VALUES (?,?,?,?,?,?,?,?,?,'MayHaveStarted','Bound',?,NULL,NULL,NULL,
                    't0',NULL,NULL,NULL,NULL)`,
          [
            invocationId,
            "exe_fake",
            "ws_fake",
            "shell",
            "3",
            "Reconcilable",
            "{}",
            "[]",
            null,
            bindingSha256,
          ],
        );
        yield* sql.unsafe(
          `INSERT INTO tool_invocation_recovery_bindings
            (invocation_id,binding_version,canonical_binding_json,binding_sha256,created_at)
           VALUES (?,1,?,?,?)`,
          [invocationId, '{"bindingVersion":1}', bindingSha256, "t0"],
        );
        yield* sql.unsafe(
          `INSERT INTO tool_invocation_effect_attempts (
            invocation_id,attempt_no,admission_state,tool_definition_hash,
            side_effect_semantics,profile_id,profile_version,profile_hash,
            profile_protocol,effect_key,binding_sha256,admitted_at,
            admission_source,admission_time_precision
          ) VALUES (?,0,'MayHaveStarted',?,'Reconcilable','profile','1',?,'v1',?,?,'t1',
                    'P39Admission','TransactionTimestamp')`,
          [
            invocationId,
            "d".repeat(64),
            profileHash,
            "effect-1",
            bindingSha256,
          ],
        );
        yield* sql.unsafe(
          `INSERT INTO artifacts (artifact_id,kind,blob_ref,byte_size,content_hash,
                                  invocation_id,execution_id,created_at)
           VALUES ('art_p39_evidence','Proof','blob:evidence',10,?,NULL,NULL,'t1'),
                  ('art_p39_result','Result','blob:result',10,?,NULL,NULL,'t1')`,
          [evidenceHash, "e".repeat(64)],
        );
        yield* sql.unsafe(
          `INSERT INTO tool_reconciliation_facts (
            fact_id,invocation_id,attempt_no,binding_sha256,profile_hash,effect_key,
            fact_origin,legacy_reason,fact_disposition,outcome,reason_code,
            evidence_ref,evidence_sha256,result_ref,observed_at
          ) VALUES (?,?,0,?,?,?,'ProfileReconciliation',NULL,'RecoveryInput',
                    'NotOccurred',NULL,'art_p39_evidence',?,NULL,'t2')`,
          [
            "f".repeat(64),
            invocationId,
            bindingSha256,
            profileHash,
            "effect-1",
            evidenceHash,
          ],
        );
        yield* sql.unsafe("PRAGMA foreign_keys = ON");

        const fabricatedSuccess = yield* Effect.exit(
          sql.withTransaction(
            sql.unsafe(
              `UPDATE tool_invocations SET settled_at='t3', settlement_kind='Success',
                 settlement_json='{}', result_ref='art_p39_result',
                 settlement_provenance='Reconciliation', selected_attempt_no=0,
                 selected_fact_id=? WHERE invocation_id=?`,
              ["f".repeat(64), invocationId],
            ),
          ),
        );
        const crossAttemptSelection = yield* Effect.exit(
          sql.withTransaction(
            sql.unsafe(
              `UPDATE tool_invocations SET settled_at='t3', settlement_kind='ReconciledNoEffect',
                 settlement_json='{"reasonCode":"StopRequested"}', result_ref='art_p39_result',
                 settlement_provenance='Reconciliation', selected_attempt_no=1,
                 selected_fact_id=? WHERE invocation_id=?`,
              ["f".repeat(64), invocationId],
            ),
          ),
        );
        const afterRejected = yield* sql.unsafe<{
          readonly settled_at: string | null;
          readonly settlement_kind: string | null;
        }>(
          "SELECT settled_at, settlement_kind FROM tool_invocations WHERE invocation_id = ?",
          [invocationId],
        );
        yield* sql.unsafe(
          `INSERT INTO tool_reconciliation_facts (
            fact_id,invocation_id,attempt_no,binding_sha256,profile_hash,effect_key,
            fact_origin,legacy_reason,fact_disposition,outcome,reason_code,
            evidence_ref,evidence_sha256,result_ref,observed_at
          ) VALUES (?,?,0,?,?,?,'ProfileReconciliation',NULL,'RecoveryInput',
                    'Occurred',NULL,'art_p39_evidence',?, 'art_p39_result','t4')`,
          [
            "9".repeat(64),
            invocationId,
            bindingSha256,
            profileHash,
            "effect-1",
            evidenceHash,
          ],
        );
        const expectedFailure = yield* Effect.exit(
          sql.withTransaction(
            sql.unsafe(
              `UPDATE tool_invocations SET settled_at='t5', settlement_kind='ExpectedFailure',
                 settlement_json='{}', result_ref=NULL,
                 settlement_provenance='Reconciliation', selected_attempt_no=0,
                 selected_fact_id=? WHERE invocation_id=?`,
              ["9".repeat(64), invocationId],
            ),
          ),
        );
        const final = yield* sql.unsafe<{
          readonly settled_at: string | null;
          readonly settlement_kind: string | null;
        }>(
          "SELECT settled_at, settlement_kind FROM tool_invocations WHERE invocation_id = ?",
          [invocationId],
        );
        return {
          fabricatedSuccess,
          crossAttemptSelection,
          afterRejected: afterRejected[0],
          expectedFailure,
          final: final[0],
        };
      }),
    );
    expect(result.fabricatedSuccess._tag).toBe("Failure");
    expect(result.crossAttemptSelection._tag).toBe("Failure");
    expect(result.expectedFailure._tag).toBe("Success");
    expect(result.afterRejected).toEqual({
      settled_at: null,
      settlement_kind: null,
    });
    expect(result.final).toEqual({
      settled_at: "t5",
      settlement_kind: "ExpectedFailure",
    });
  }, 30_000);

  it("keeps writer exclusion through migration and releases it after success", async () => {
    const order: string[] = [];
    let writerLockHeld = false;
    const result = await withClient(
      runP39MaintenanceGate({
        acquireWriterExclusion: () =>
          Effect.sync(() => {
            order.push("acquire-writer-exclusion");
            writerLockHeld = true;
            return { token: "lease-1" };
          }),
        releaseWriterExclusion: (lease) =>
          Effect.sync(() => {
            expect(lease.token).toBe("lease-1");
            order.push("release-writer-exclusion");
            writerLockHeld = false;
          }),
        reservePrimarySnapshot: (lease) =>
          Effect.sync(() => {
            expect(lease.token).toBe("lease-1");
            order.push("reserve-primary-snapshot");
            return {
              reservation: "snapshot-1",
              snapshot: {
                userVersion: 38,
                databaseFingerprint: "db-fingerprint",
                activeNotAdmittedInvocations: [],
              },
            };
          }),
        releasePrimarySnapshot: (lease, reservation) =>
          Effect.sync(() => {
            expect(lease.token).toBe("lease-1");
            expect(reservation.reservation).toBe("snapshot-1");
            order.push("release-primary-snapshot");
          }),
        writeAndReadBackSidecarReport: () =>
          Effect.die(new Error("no blockers means no sidecar write")),
        applyOrderedMigrations: (lease) =>
          Effect.sync(() => {
            expect(writerLockHeld).toBe(true);
            expect(lease.token).toBe("lease-1");
            order.push("apply-ordered-migrations");
          }),
      }),
    );

    expect(result).toBeUndefined();
    expect(order).toEqual([
      "acquire-writer-exclusion",
      "reserve-primary-snapshot",
      "apply-ordered-migrations",
      "release-primary-snapshot",
      "release-writer-exclusion",
    ]);
    expect(writerLockHeld).toBe(false);
  });

  it("fails closed at user_version 39 before any sidecar write or migration", async () => {
    const order: string[] = [];
    const result = await withClient(
      Effect.flip(
        runP39MaintenanceGate({
          acquireWriterExclusion: () =>
            Effect.sync(() => {
              order.push("acquire-lock");
              return { token: "version-39-lease" };
            }),
          releaseWriterExclusion: () =>
            Effect.sync(() => {
              order.push("release-lock");
            }),
          reservePrimarySnapshot: () =>
            Effect.sync(() => {
              order.push("reserve-primary");
              return {
                reservation: "old-version-39",
                snapshot: {
                  userVersion: 39,
                  databaseFingerprint: "f".repeat(64),
                  activeNotAdmittedInvocations: [],
                },
              };
            }),
          releasePrimarySnapshot: () =>
            Effect.sync(() => {
              order.push("release-primary");
            }),
          writeAndReadBackSidecarReport: () =>
            Effect.sync(() => {
              order.push("sidecar-write");
              return { reportKey: "unexpected", contentHash: "unexpected" };
            }),
          applyOrderedMigrations: () =>
            Effect.sync(() => {
              order.push("migration");
            }),
        }),
      ),
    );

    expect(result._tag).toBe("MaintenanceFailure");
    if (result._tag === "MaintenanceFailure") {
      expect(result.code).toBe("P39_MIGRATION_PREFIX_INVALID");
    }
    expect(order).toEqual([
      "acquire-lock",
      "reserve-primary",
      "release-primary",
      "release-lock",
    ]);
  });

  it("retains writer exclusion through migration failure and then releases both reservations", async () => {
    const order: string[] = [];
    let writerLockHeld = false;
    const outcome = await withClient(
      Effect.flip(
        runP39MaintenanceGate({
          acquireWriterExclusion: () =>
            Effect.sync(() => {
              order.push("acquire-writer-exclusion");
              writerLockHeld = true;
              return { token: "lease-failure" };
            }),
          releaseWriterExclusion: () =>
            Effect.sync(() => {
              order.push("release-writer-exclusion");
              writerLockHeld = false;
            }),
          reservePrimarySnapshot: () =>
            Effect.sync(() => {
              order.push("reserve-primary-snapshot");
              return {
                reservation: "snapshot-failure",
                snapshot: {
                  userVersion: 38,
                  databaseFingerprint: "db-fingerprint",
                  activeNotAdmittedInvocations: [],
                },
              };
            }),
          releasePrimarySnapshot: () =>
            Effect.sync(() => {
              order.push("release-primary-snapshot");
            }),
          writeAndReadBackSidecarReport: () =>
            Effect.die(new Error("no blockers means no sidecar write")),
          applyOrderedMigrations: () =>
            Effect.gen(function* () {
              expect(writerLockHeld).toBe(true);
              order.push("migration-failed");
              return yield* Effect.fail({
                _tag: "SqliteAdapterError" as const,
                message: "migration failure",
              });
            }),
        }),
      ),
    );

    expect(outcome._tag).toBe("SqliteAdapterError");
    expect(order).toEqual([
      "acquire-writer-exclusion",
      "reserve-primary-snapshot",
      "migration-failed",
      "release-primary-snapshot",
      "release-writer-exclusion",
    ]);
    expect(writerLockHeld).toBe(false);
  });

  it("fails closed for active legacy rows after exact sidecar readback under the same lease", async () => {
    const order: string[] = [];
    let writerLockHeld = false;
    let savedReport:
      | {
          readonly blockedInvocationIds: ReadonlyArray<string>;
          readonly targetUserVersion: 39;
        }
      | undefined;
    const outcome = await withClient(
      Effect.flip(
        runP39MaintenanceGate({
          acquireWriterExclusion: () =>
            Effect.sync(() => {
              order.push("acquire-writer-exclusion");
              writerLockHeld = true;
              return { token: "lease-1" };
            }),
          releaseWriterExclusion: (lease) =>
            Effect.sync(() => {
              expect(lease.token).toBe("lease-1");
              order.push("release-writer-exclusion");
              writerLockHeld = false;
            }),
          reservePrimarySnapshot: (lease) =>
            Effect.sync(() => {
              expect(lease.token).toBe("lease-1");
              order.push("reserve-primary-snapshot");
              return {
                reservation: "snapshot-1",
                snapshot: {
                  userVersion: 36,
                  databaseFingerprint: "db-fingerprint",
                  activeNotAdmittedInvocations: [
                    {
                      invocationId: "tin_b",
                      executionId: "exe_b",
                      sideEffectSemantics: "Reconcilable",
                      effectAdmissionState: "NotAdmitted",
                      unsettled: true,
                      approvalId: null,
                    },
                    {
                      invocationId: "tin_a",
                      executionId: "exe_a",
                      sideEffectSemantics: "NonIdempotent",
                      effectAdmissionState: "NotAdmitted",
                      unsettled: true,
                      approvalId: "approval_a",
                    },
                  ],
                },
              };
            }),
          releasePrimarySnapshot: (lease, reservation) =>
            Effect.sync(() => {
              expect(lease.token).toBe("lease-1");
              expect(reservation.reservation).toBe("snapshot-1");
              order.push("release-primary-snapshot");
            }),
          writeAndReadBackSidecarReport: (lease, reservation, report) =>
            Effect.sync(() => {
              expect(writerLockHeld).toBe(true);
              expect(lease.token).toBe("lease-1");
              expect(reservation.reservation).toBe("snapshot-1");
              order.push("sidecar-write-readback");
              savedReport = report;
              return {
                reportKey: report.reportKey,
                contentHash: report.contentHash,
              };
            }),
          applyOrderedMigrations: () =>
            Effect.sync(() => {
              order.push("apply-migrations");
            }),
        }),
      ),
    );

    if (!("code" in outcome))
      throw new Error("maintenance gate unexpectedly succeeded");
    expect(outcome.code).toBe("P39_LEGACY_DB_ISOLATED");
    expect(order).toEqual([
      "acquire-writer-exclusion",
      "reserve-primary-snapshot",
      "sidecar-write-readback",
      "release-primary-snapshot",
      "release-writer-exclusion",
    ]);
    expect(writerLockHeld).toBe(false);
    expect(savedReport?.blockedInvocationIds).toEqual(["tin_a", "tin_b"]);
    expect(savedReport?.targetUserVersion).toBe(39);
  });
});
