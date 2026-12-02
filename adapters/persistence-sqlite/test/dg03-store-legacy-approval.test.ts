import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Principal, parse } from "@arbor/domain";
import {
  invocationAuthoritySourceRevisionOf,
  ToolInvocationStore,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  layer,
  runMigrations,
  ToolInvocationStoreLive,
  TransactionPortLive,
  V36_MIGRATIONS,
} from "../src/index.js";
import {
  approvalId,
  earlyMigrations,
  executableApprovalId,
  executionId,
  fence,
  fenceNow,
  intent,
  invocationA,
  invocationB,
  invocationC,
  invocationF,
  invocationG,
  makeApp,
  nullSourceConsumedApprovalId,
  prepareWithLegacyApproval,
  projectId,
  seedApproval,
  seedExecutableApproval,
  seedExecution,
  seedNullSourceConsumedApproval,
  seedUnprovenExecutableHistory,
  unprovenExecutableHistoryId,
  workspaceId,
} from "./dg03-store-support.js";

describe("SQLite store contract — legacy approval & authority fence", () => {
  it("keeps binding-proven approvals out of the legacy find/consume route", async () => {
    const migration31 = earlyMigrations();
    const migration36 = V36_MIGRATIONS;
    const app = makeApp();
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* runMigrations(migration31);
          yield* seedExecution;
          yield* seedApproval;
          // The actual P32 conversion expires an unconsumed old P4 approval
          // and records its source; later P36 migrations keep that terminal
          // history separate from binding-proven P38 Executable rows.
          yield* runMigrations(migration36);
          yield* seedExecutableApproval;
          yield* seedUnprovenExecutableHistory;
          yield* seedNullSourceConsumedApproval;
          const tx = yield* TransactionPort;
          const store = yield* ToolInvocationStore;
          yield* tx.transact(
            store.recordIntent(
              intent(invocationA, true, approvalId),
              fence,
              fenceNow,
            ),
          );
          yield* tx.transact(
            store.recordIntent(
              intent(invocationB, true, executableApprovalId),
              fence,
              fenceNow,
            ),
          );
          yield* tx.transact(
            store.recordIntent(
              intent(invocationC, true, unprovenExecutableHistoryId),
              fence,
              fenceNow,
            ),
          );
          yield* tx.transact(
            store.recordIntent(
              intent(invocationG, true, nullSourceConsumedApprovalId),
              fence,
              fenceNow,
            ),
          );
          const priorInvocation = yield* tx.transact(
            store.findById(invocationG),
          );
          const legacyBefore = yield* tx.transact(
            store.findApproval(approvalId),
          );
          const executableThroughLegacy = yield* tx.transact(
            store.findApproval(executableApprovalId),
          );
          const unprovenHistoryThroughLegacy = yield* tx.transact(
            store.findApproval(unprovenExecutableHistoryId),
          );
          const nullSourceHistoryThroughLegacy = yield* tx.transact(
            store.findApproval(nullSourceConsumedApprovalId),
          );
          const legacyConsumed = yield* tx.transact(
            store.consumeApproval(approvalId, invocationA, fence, fenceNow),
          );
          const executableConsumedThroughLegacy = yield* tx.transact(
            store.consumeApproval(
              executableApprovalId,
              invocationB,
              fence,
              fenceNow,
            ),
          );
          const unprovenHistoryConsumedThroughLegacy = yield* tx.transact(
            store.consumeApproval(
              unprovenExecutableHistoryId,
              invocationC,
              fence,
              fenceNow,
            ),
          );
          const nullSourceConsumedThroughLegacy = yield* tx.transact(
            store.consumeApproval(
              nullSourceConsumedApprovalId,
              invocationG,
              fence,
              fenceNow,
            ),
          );
          const sql = yield* SqlClient;
          const rows = yield* sql.unsafe<{
            approval_id: string;
            binding_proven: number;
            state: string;
            consumed_by: string | null;
          }>(
            `SELECT approval_id, binding_proven, state, consumed_by
               FROM action_approvals
              WHERE approval_id IN (?, ?, ?, ?)
              ORDER BY approval_id`,
            [
              approvalId,
              executableApprovalId,
              unprovenExecutableHistoryId,
              nullSourceConsumedApprovalId,
            ],
          );
          return {
            priorInvocation,
            legacyBefore,
            executableThroughLegacy,
            unprovenHistoryThroughLegacy,
            nullSourceHistoryThroughLegacy,
            legacyConsumed,
            executableConsumedThroughLegacy,
            unprovenHistoryConsumedThroughLegacy,
            nullSourceConsumedThroughLegacy,
            rows,
          };
        }),
        app,
      ),
    );

    expect(Option.isSome(result.priorInvocation)).toBe(true);
    expect(Option.isSome(result.legacyBefore)).toBe(true);
    expect(Option.isNone(result.executableThroughLegacy)).toBe(true);
    expect(Option.isNone(result.unprovenHistoryThroughLegacy)).toBe(true);
    expect(Option.isNone(result.nullSourceHistoryThroughLegacy)).toBe(true);
    expect(result.legacyConsumed).toBe(false);
    expect(result.executableConsumedThroughLegacy).toBe(false);
    expect(result.unprovenHistoryConsumedThroughLegacy).toBe(false);
    expect(result.nullSourceConsumedThroughLegacy).toBe(false);
    expect(result.rows).toContainEqual({
      approval_id: approvalId,
      binding_proven: 0,
      state: "Expired",
      consumed_by: null,
    });
    expect(result.rows).toContainEqual({
      approval_id: executableApprovalId,
      binding_proven: 1,
      state: "Approved",
      consumed_by: null,
    });
    expect(result.rows).toContainEqual({
      approval_id: unprovenExecutableHistoryId,
      binding_proven: 0,
      state: "Expired",
      consumed_by: null,
    });
    expect(result.rows).toContainEqual({
      approval_id: nullSourceConsumedApprovalId,
      binding_proven: 0,
      state: "Consumed",
      consumed_by: invocationG,
    });
  });

  it.each([
    "grant revocation",
    "workspace policy revision change",
    "verifier binding change",
  ] as const)(
    "rejects stale authority after a resolver snapshot and concurrent %s",
    async (sourceChange) => {
      const directory = mkdtempSync(join(tmpdir(), "ah7-authority-fence-"));
      const filename = join(directory, "authority.db");
      const primarySqlite = layer({ filename });
      const revokerSqlite = layer({ filename });
      const app = Layer.mergeAll(
        primarySqlite,
        Layer.provide(TransactionPortLive, primarySqlite),
        Layer.provide(ToolInvocationStoreLive, primarySqlite),
      );
      let signalResolved!: () => void;
      let releaseAdmission!: () => void;
      const authorityResolved = new Promise<void>((resolve) => {
        signalResolved = resolve;
      });
      const continueAdmission = new Promise<void>((resolve) => {
        releaseAdmission = resolve;
      });
      const executorCalls = 0;

      try {
        const resultPromise = Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              yield* prepareWithLegacyApproval;
              const sql = yield* SqlClient;
              const tx = yield* TransactionPort;
              const store = yield* ToolInvocationStore;
              yield* sql.unsafe(
                `INSERT INTO permission_grants (
                 permission_grant_id, project_id, scope, issuer, lifetime,
                 state, subject_kind, subject_ref, capability, target,
                 valid_from, expires_at, revision
               ) VALUES (
                 'pgr_018f2b3c-4d5e-7abc-8def-0123456789a1', ?,
                 'Write@' || ?, 'human:test', 'PT24H', 'Active',
                 'WorkspaceAgent', ?, 'Write', ?,
                 '2026-10-11T00:00:00.000Z', '2999-01-01T00:00:00.000Z', 0
               )`,
                [projectId, workspaceId, workspaceId, workspaceId],
              );

              yield* tx.transact(
                Effect.gen(function* () {
                  yield* store.recordIntent(
                    intent(invocationF, false),
                    fence,
                    fenceNow,
                  );
                }),
              );

              const authoritySource = yield* tx.transact(
                Effect.gen(function* () {
                  const workspaceRows = yield* sql.unsafe<{
                    readonly workspace_policy_revision: number;
                  }>(
                    "SELECT workspace_policy_revision FROM workspaces WHERE workspace_id = ?",
                    [workspaceId],
                  );
                  const grantRows = yield* sql.unsafe<{
                    readonly permission_grant_id: string;
                    readonly revision: number | null;
                  }>(
                    `SELECT permission_grant_id, revision
                     FROM permission_grants
                    WHERE project_id = ? AND state = 'Active'
                    ORDER BY permission_grant_id`,
                    [projectId],
                  );
                  const verifierRows = yield* sql.unsafe<{
                    readonly verification_id: string;
                  }>(
                    `SELECT v.verification_id
                     FROM verification_executions ve
                     JOIN verifications v
                       ON v.verification_id = ve.verification_id
                    WHERE ve.execution_id = ?
                    ORDER BY ve.bound_at, v.verification_id
                    LIMIT 1`,
                    [executionId],
                  );
                  return invocationAuthoritySourceRevisionOf({
                    workspacePolicyRevision: Number(
                      workspaceRows[0]?.workspace_policy_revision,
                    ),
                    activeGrants: grantRows.map((grant) => ({
                      permissionGrantId: grant.permission_grant_id,
                      revision:
                        grant.revision === null ? null : Number(grant.revision),
                    })),
                    verifierId: verifierRows[0]?.verification_id ?? null,
                  });
                }),
              );
              const authority = {
                principal: parse(Principal)("worker:ah7-dg03"),
                workspaceId,
                executionId,
                toolName: "write_once",
                toolVersion: "1",
                resourceSpaceIds: [],
                allowedCapabilities: [],
                controlBasisDigest: "basis",
                expiresAt: "2999-01-01T00:00:00.000Z",
                delegationDepth: 0,
                sourceRevision: authoritySource,
              };

              // Deterministic admission barrier: the exact authority source has
              // been read; a separate SQLite connection revokes it before the
              // fenced effect-admission transaction begins.
              signalResolved();
              yield* Effect.promise(() => continueAdmission);

              const gate = yield* tx.transact(
                store.admitEffect(invocationF, authority, fenceNow, fence),
              );
              if (gate._tag !== "Denied") {
                return { gate, record: null, approval: null };
              }
              const record = yield* tx.transact(
                store.recordNoEffectDenial(
                  intent(invocationF, false),
                  "ApprovalNoLongerAuthorized",
                  fenceNow,
                  fence,
                  fenceNow,
                ),
              );
              const persisted = yield* tx.transact(store.findById(invocationF));
              const approval = yield* tx.transact(
                store.findApproval(approvalId),
              );
              return { gate, record, persisted, approval };
            }),
            app,
          ),
        );
        void resultPromise.catch(() => signalResolved());

        await authorityResolved;
        await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const sql = yield* SqlClient;
              if (sourceChange === "grant revocation") {
                yield* sql.unsafe(
                  `UPDATE permission_grants SET state = 'Revoked'
                  WHERE permission_grant_id = 'pgr_018f2b3c-4d5e-7abc-8def-0123456789a1'`,
                );
              } else if (sourceChange === "workspace policy revision change") {
                yield* sql.unsafe(
                  `UPDATE workspaces
                    SET workspace_policy = '{"authorityTtlSeconds": 60}',
                        workspace_policy_revision = workspace_policy_revision + 1
                  WHERE workspace_id = ?`,
                  [workspaceId],
                );
              } else {
                yield* sql.withTransaction(
                  Effect.gen(function* () {
                    yield* sql.unsafe(
                      `INSERT INTO works (
                       work_id, project_id, workspace_id, objective, why,
                       constraints, completion_expectation,
                       verification_mission, provenance, lifecycle, revision,
                       created_at, updated_at
                     ) VALUES (
                       'wrk_018f2b3c-4d5e-7abc-8def-0123456789a1', ?, ?,
                       'authority source fixture', 'test', '[]', 'verified',
                       '{}', '{}', 'Open', 0, 't0', 't0'
                     )`,
                      [projectId, workspaceId],
                    );
                    yield* sql.unsafe(
                      `INSERT INTO verifications (
                       verification_id, project_id, work_id,
                       target_work_revision, owner_workspace_id,
                       mission_snapshot, target_deliverables,
                       target_artifact_versions, target_environment_revision,
                       environment_snapshot_ref, verification_execution_ids,
                       state, verdict, conclusion_reason, created_at, updated_at
                     ) VALUES (
                       'ver_018f2b3c-4d5e-7abc-8def-0123456789a1', ?,
                       'wrk_018f2b3c-4d5e-7abc-8def-0123456789a1', 0, ?,
                       '{}', '[]', '[]', NULL, NULL, '[]', 'Open', NULL,
                       NULL, 't0', 't0'
                     )`,
                      [projectId, workspaceId],
                    );
                    yield* sql.unsafe(
                      `INSERT INTO verification_executions
                       (verification_id, execution_id, bound_at)
                     VALUES (
                       'ver_018f2b3c-4d5e-7abc-8def-0123456789a1', ?, 't0'
                     )`,
                      [executionId],
                    );
                  }),
                );
              }
            }),
            revokerSqlite,
          ),
        );
        releaseAdmission();
        const result = await resultPromise;

        if (result.gate._tag !== "Denied") {
          throw new Error("authority source mutation was not denied");
        }
        if (result.record === null || typeof result.record === "string") {
          throw new Error("no-effect denial record was not persisted");
        }
        if (result.persisted === undefined || result.approval === null) {
          throw new Error("denial replay snapshot was not captured");
        }

        expect(result.gate).toEqual({
          _tag: "Denied",
          reasonCode: "InvocationAuthorityDenied",
        });
        expect(result.record.effectAdmissionState).toBe("NotAdmitted");
        expect(Option.isSome(result.persisted)).toBe(true);
        if (Option.isSome(result.persisted)) {
          expect(result.persisted.value).toMatchObject({
            effectAdmissionState: "NotAdmitted",
            settlement: {
              _tag: "Denied",
              reasonCode: "ApprovalNoLongerAuthorized",
            },
          });
        }
        expect(
          Option.isSome(result.approval) && result.approval.value.consumedBy,
        ).toBe(null);
        expect(executorCalls).toBe(0);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
