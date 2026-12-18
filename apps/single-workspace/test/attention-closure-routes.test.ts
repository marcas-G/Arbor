import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCancelConversationResponseHandler } from "@arbor/application";
import {
  decodeSupportedEventPayload,
  type ProjectId,
  type WorkId,
  type WorkspaceId,
} from "@arbor/domain";
import {
  DomainEventJournalLive,
  IdGeneratorLive,
  SandboxProviderUnavailableStoreLive,
  layer as sqliteLayer,
  WorkReadmissionGateStoreLive,
} from "@arbor/persistence-sqlite";
import { TransactionScope, WorkReadmissionGateStore } from "@arbor/ports";
import {
  type AttentionReadDeps,
  deriveProjectAttention,
  subtreeAttentionAggregate,
} from "@arbor/projection-runtime";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  type Schema44TestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import {
  makeAttentionAcknowledgmentStore,
  makeInMemoryAttentionAcknowledgmentStore,
} from "../src/runtime/attention-acknowledgment-store.js";
import { makeClarificationStore } from "../src/runtime/clarification-store.js";
import { loadProjectDirectoryEnrichment } from "../src/transport/server/project-directory-enrichment.js";
import { handleV1Request } from "../src/transport/v1-routes.js";
import type { V1TransportConfig } from "../src/transport/v1-transport-common.js";

const UUID1 = "018f2b3c-4d5e-7abc-8def-0123456789a1";
const UUID2 = "018f2b3c-4d5e-7abc-8def-0123456789a2";
const PROJECT_ID = `prj_${UUID1}` as ProjectId;
const ROOT_WS = `ws_${UUID1}` as WorkspaceId;
const CHILD_WS = `ws_${UUID2}` as WorkspaceId;
const WORK_ID = `wrk_${UUID1}` as WorkId;
const VER_ID = `ver_${UUID1}`;
const EXEC_ID = `exe_${UUID1}`;
const EXEC_ID_2 = `exe_${UUID2}`;
const SES_ID = `ses_${UUID1}`;

const invokeV1 = async (
  method: string,
  path: string,
  config: V1TransportConfig,
  body?: unknown,
): Promise<{
  readonly status: number;
  readonly json: Record<string, unknown>;
}> => {
  const req = new EventEmitter() as Parameters<typeof handleV1Request>[0];
  req.method = method;
  req.url = path;
  req.headers = {
    "content-type": "application/json",
    authorization: "Bearer test-token",
  };
  let statusCode = 200;
  const chunks: Buffer[] = [];
  const res = {
    req,
    setHeader: () => undefined,
    writeHead: (status: number) => {
      statusCode = status;
    },
    end: (chunk?: string | Buffer) => {
      if (chunk !== undefined) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
    },
  } as unknown as Parameters<typeof handleV1Request>[1];

  const done = handleV1Request(req, res, path, method, config);
  setImmediate(() => {
    if (body !== undefined) {
      req.emit("data", Buffer.from(JSON.stringify(body)));
    }
    req.complete = true;
    req.emit("end");
  });
  await done;
  const raw = Buffer.concat(chunks).toString("utf8");
  return {
    status: statusCode,
    json: raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {},
  };
};

const baseConfig = (
  overrides: Partial<V1TransportConfig> = {},
): V1TransportConfig => ({
  authenticator: {
    authenticate: () => Effect.succeed("user:local" as never),
  } as never,
  authenticatorConfigured: true,
  host: "127.0.0.1",
  ...overrides,
});

const seedProjectAndWork = (sql: SqlClient, now: string) =>
  sql.withTransaction(
    Effect.gen(function* () {
      yield* sql.unsafe(
        `INSERT INTO projects (
          project_id, name, root_workspace_id, project_policy,
          project_policy_revision, default_configuration, environment_ref,
          lifecycle, revision, created_at, updated_at
        ) VALUES (?, 'P', ?, '{}', 0, '{}', 'env', 'Open', 0, ?, ?)`,
        [PROJECT_ID, ROOT_WS, now, now],
      );
      yield* sql.unsafe(
        `INSERT INTO sessions (
          session_id, binding_kind, workspace_id, execution_id,
          context_epoch, created_at
        ) VALUES (?, 'WorkspacePrimary', ?, NULL, 0, ?)`,
        [SES_ID, ROOT_WS, now],
      );
      yield* sql.unsafe(
        `INSERT INTO workspaces (
          workspace_id, project_id, parent_workspace_id, name,
          responsibility_definition, responsibility_revision,
          resource_boundary, resource_boundary_revision, agent_binding,
          primary_session_id, current_work_id, workspace_policy,
          workspace_policy_revision, revision, lifecycle, created_at, updated_at
        ) VALUES (?, ?, NULL, 'Root', '{}', 0, '{}', 0, '{}', ?, ?, '{}', 0, 0, 'Active', ?, ?)`,
        [ROOT_WS, PROJECT_ID, SES_ID, WORK_ID, now, now],
      );
      yield* sql.unsafe(
        `INSERT INTO works (
          work_id, project_id, workspace_id, objective, why, constraints,
          completion_expectation, verification_mission, provenance,
          lifecycle, revision, created_at, updated_at
        ) VALUES (?, ?, ?, 'obj', 'why', '[]', 'done', '{}', '{}', 'Open', 0, ?, ?)`,
        [WORK_ID, PROJECT_ID, ROOT_WS, now, now],
      );
    }),
  );

describe("Global Inbox & Attention Closure Backend", () => {
  let factory: Schema44TestDatabaseFactory;

  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory();
  }, 60_000);

  afterAll(() => {
    factory?.cleanup();
  });

  const withDb = async <A>(
    fn: (sql: SqlClient) => Effect.Effect<A, unknown>,
  ): Promise<A> => {
    const db = factory.create();
    try {
      return await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            return yield* fn(sql);
          }).pipe(
            Effect.provide(sqliteLayer({ filename: db.databaseFilename })),
          ),
        ),
      );
    } finally {
      db.cleanup();
    }
  };

  it("acknowledges structural Attention rows across both /views/attention and subtreeAttention, while re-surfacing newer incidents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arbor-ack-test-"));
    try {
      const store = makeAttentionAcknowledgmentStore(dir);
      const makeDeps = (detectedAt: string): AttentionReadDeps => ({
        listWorkspacesByProject: () =>
          Effect.succeed([
            {
              workspaceId: CHILD_WS,
              projectId: PROJECT_ID,
              parentWorkspaceId: ROOT_WS,
              lifecycle: "Active",
            } as never,
          ]),
        listWorksByWorkspace: () =>
          Effect.succeed([
            {
              workId: WORK_ID,
              projectId: PROJECT_ID,
              workspaceId: CHILD_WS,
              lifecycle: "Open",
              revision: 0,
            } as never,
          ]),
        listExecutionSettlementFacts: () => Effect.succeed([]),
        listAttentionSourceExecutionBindings: () => Effect.succeed([]),
        listOpenVerifications: () => Effect.succeed([]),
        listUnsatisfiedDependencies: () => Effect.succeed([]),
        findDependency: () => Effect.succeed(Option.none()),
        readEvents: () =>
          Effect.succeed([
            {
              eventId: "evt_1" as never,
              projectId: PROJECT_ID,
              sequence: 1 as never,
              eventType: "DeadlockAttentionRequested",
              eventVersion: 1,
              occurredAt: detectedAt,
              aggregateRef: PROJECT_ID,
              actor: "system:recovery" as never,
              payload: {
                cycleWorkIds: [WORK_ID],
                dependencyIds: ["dep_1"],
                detectedAt,
              },
            },
          ]),
        listAcknowledgedAttentionKeys: (projectId) =>
          Effect.sync(() => store.listKeysForProject(projectId)),
      });

      const depsT1 = makeDeps("2026-12-18T01:00:00.000Z");
      const before = await Effect.runPromise(
        deriveProjectAttention(PROJECT_ID, depsT1),
      );
      expect(before).toHaveLength(1);
      const row = before[0];
      expect(row?.source).toBe("Deadlock");

      const res = await invokeV1(
        "POST",
        `/api/v1/projects/${PROJECT_ID}/attention/acknowledge`,
        baseConfig({ attentionAcknowledgments: store }),
        {
          dedupKey: row?.dedupKey,
          occurredAt: row?.occurredAt,
          workspaceId: CHILD_WS,
        },
      );
      expect(res.status).toBe(200);
      expect((res.json.body as { acknowledged?: boolean })?.acknowledged).toBe(
        true,
      );

      const after = await Effect.runPromise(
        deriveProjectAttention(PROJECT_ID, depsT1),
      );
      expect(after).toHaveLength(0);
      const treeCounts = subtreeAttentionAggregate(after, (ws) =>
        ws === CHILD_WS ? ROOT_WS : null,
      );
      expect(treeCounts.get(ROOT_WS)).toBeUndefined();

      const later = await Effect.runPromise(
        deriveProjectAttention(
          PROJECT_ID,
          makeDeps("2026-12-18T02:00:00.000Z"),
        ),
      );
      expect(later).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("abandons truly orphaned Open verifications with a valid v2 VerificationConcluded event and rejects active verifiers", async () => {
    await withDb((sql) =>
      Effect.gen(function* () {
        const now = "2026-12-18T00:00:00.000Z";
        yield* seedProjectAndWork(sql, now);
        yield* sql.unsafe(
          "INSERT INTO executions (execution_id, project_id, workspace_id, session_id, binding_kind, episode_kind, episode_ref, episode_revision, mission, admitted_at, settled_at, settlement_kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
          [
            EXEC_ID,
            PROJECT_ID,
            ROOT_WS,
            SES_ID,
            "execution_bound",
            null,
            null,
            null,
            "verify",
            now,
            null,
            null,
          ],
        );
        const mission = JSON.stringify({
          goal: "verify feature",
          criteria: [
            { criterionId: "c1", requirement: "tests pass", required: true },
          ],
          riskRequirements: [],
        });
        yield* sql.unsafe(
          "INSERT INTO verifications (verification_id, project_id, work_id, target_work_revision, owner_workspace_id, mission_snapshot, target_deliverables, target_artifact_versions, verification_execution_ids, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
          [
            VER_ID,
            PROJECT_ID,
            WORK_ID,
            0,
            ROOT_WS,
            mission,
            "[]",
            "[]",
            JSON.stringify([EXEC_ID]),
            "Open",
            now,
            now,
          ],
        );

        const activeRes = yield* Effect.promise(() =>
          invokeV1(
            "POST",
            `/api/v1/projects/${PROJECT_ID}/verifications/${VER_ID}/abandon`,
            baseConfig({ sql }),
            { reason: "stop orphan" },
          ),
        );
        expect(activeRes.status).toBe(409);

        yield* sql.unsafe(
          "UPDATE executions SET settled_at = ?, settlement_kind = 'Failed', settlement_json = ? WHERE execution_id = ?",
          [now, JSON.stringify({ _tag: "Failed", reason: "crash" }), EXEC_ID],
        );
        const orphanRes = yield* Effect.promise(() =>
          invokeV1(
            "POST",
            `/api/v1/projects/${PROJECT_ID}/verifications/${VER_ID}/abandon`,
            baseConfig({ sql }),
            { reason: "no longer needed" },
          ),
        );
        expect(orphanRes.status).toBe(200);
        expect(
          (orphanRes.json.body as { abandoned?: boolean })?.abandoned,
        ).toBe(true);

        const verRows = yield* sql.unsafe<{
          state: string;
          verdict: string;
          conclusion_reason: string;
          snapshot_status: string;
        }>(
          "SELECT state, verdict, conclusion_reason, snapshot_status FROM verifications WHERE verification_id = ?",
          [VER_ID],
        );
        expect(verRows[0]).toEqual({
          state: "Concluded",
          verdict: "Unknown",
          conclusion_reason: "Orphaned",
          snapshot_status: "NotApplicableOrphaned",
        });

        const evtRows = yield* sql.unsafe<{
          event_type: string;
          event_version: number;
          payload_json: string;
        }>(
          "SELECT event_type, event_version, payload_json FROM domain_events WHERE event_type = 'VerificationConcluded'",
        );
        expect(evtRows).toHaveLength(1);
        const decoded = decodeSupportedEventPayload(
          evtRows[0]?.event_type ?? "",
          Number(evtRows[0]?.event_version ?? 0),
          JSON.parse(evtRows[0]?.payload_json ?? "{}"),
        );
        expect(decoded._tag).toBe("Decoded");
      }),
    );
  });

  it("resolves Work-less OutcomeUnknown via fallback while enforcing canonical ResolveOutcomeUnknownAction for Open Works", async () => {
    await withDb((sql) =>
      Effect.gen(function* () {
        const now = "2026-12-18T00:00:00.000Z";
        yield* seedProjectAndWork(sql, now);
        const settlement = JSON.stringify({
          _tag: "OutcomeUnknown",
          reconciliation: { invocationRefs: ["inv_1"] },
        });
        yield* sql.unsafe(
          "INSERT INTO executions (execution_id, project_id, workspace_id, session_id, binding_kind, episode_kind, episode_ref, episode_revision, admitted_at, settled_at, settlement_kind, settlement_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
          [
            EXEC_ID,
            PROJECT_ID,
            ROOT_WS,
            SES_ID,
            "workspace",
            "WorkEpisode",
            WORK_ID,
            0,
            now,
            now,
            "OutcomeUnknown",
            settlement,
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO executions (execution_id, project_id, workspace_id, session_id, binding_kind, episode_kind, episode_ref, episode_revision, admitted_at, settled_at, settlement_kind, settlement_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
          [
            EXEC_ID_2,
            PROJECT_ID,
            ROOT_WS,
            SES_ID,
            "workspace",
            "ConversationResponseEpisode",
            `msg_${UUID1}`,
            0,
            now,
            now,
            "OutcomeUnknown",
            settlement,
          ],
        );

        const openRes = yield* Effect.promise(() =>
          invokeV1(
            "POST",
            `/api/v1/projects/${PROJECT_ID}/outcome-unknown/resolve-fallback`,
            baseConfig({ sql }),
            {
              executionId: EXEC_ID,
              actionId: "inv_1",
              disposition: "MarkCompleted",
            },
          ),
        );
        expect(openRes.status).toBe(409);

        const worklessRes = yield* Effect.promise(() =>
          invokeV1(
            "POST",
            `/api/v1/projects/${PROJECT_ID}/outcome-unknown/resolve-fallback`,
            baseConfig({ sql }),
            {
              executionId: EXEC_ID_2,
              actionId: "inv_1",
              disposition: "Abandon",
              note: "verified safe",
            },
          ),
        );
        expect(worklessRes.status).toBe(200);
        expect(
          (worklessRes.json.body as { resolved?: boolean })?.resolved,
        ).toBe(true);

        const resolvedEvts = yield* sql.unsafe<{ payload_json: string }>(
          "SELECT payload_json FROM domain_events WHERE event_type = 'OutcomeUnknownResolved' AND aggregate_ref = ?",
          [EXEC_ID_2],
        );
        expect(resolvedEvts).toHaveLength(1);
        const parsed = JSON.parse(resolvedEvts[0]?.payload_json ?? "{}") as {
          allActionsResolved?: boolean;
          disposition?: string;
        };
        expect(parsed.allActionsResolved).toBe(true);
        expect(parsed.disposition).toBe("Abandon");
      }),
    );
  });

  it("clears work_waits and wakes recovery sweep on blocker dismiss, supports clarification dismiss, and excludes dec:* from directory counts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arbor-clr-test-"));
    try {
      await withDb((sql) =>
        Effect.gen(function* () {
          const now = "2026-12-18T00:00:00.000Z";
          yield* seedProjectAndWork(sql, now);
          const blockerId = "a".repeat(64);
          yield* sql.unsafe(
            "INSERT INTO executions (execution_id, project_id, workspace_id, session_id, binding_kind, episode_kind, episode_ref, episode_revision, admitted_at, settled_at, settlement_kind, settlement_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            [
              EXEC_ID,
              PROJECT_ID,
              ROOT_WS,
              SES_ID,
              "workspace",
              "WorkEpisode",
              WORK_ID,
              0,
              now,
              now,
              "Completed",
              JSON.stringify({ _tag: "Completed" }),
            ],
          );
          yield* sql.unsafe(
            "INSERT INTO work_blockers (blocker_id, project_id, workspace_id, work_id, target_work_revision, failure_fingerprint, state, open_cycle_id, latest_request_ref, failed_action_refs_json, revision) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            [
              blockerId,
              PROJECT_ID,
              ROOT_WS,
              WORK_ID,
              0,
              "b".repeat(64),
              "Open",
              EXEC_ID,
              "req",
              '[{"logicalActionId":"a1","terminalDenial":{"_tag":"CognitiveEscalation","category":"NeedClarification"},"observationSourceRef":"obs"}]',
              1,
            ],
          );
          yield* sql.unsafe(
            "INSERT INTO work_waits (work_id, wait_mode, conditions_json, registered_at, updated_at) VALUES (?,?,?,?,?)",
            [WORK_ID, "Any", "[]", now, now],
          );
          yield* sql.unsafe(
            "INSERT INTO inbox_entries (workspace_id, entry_key, kind, summary, admitted_at, consumed_at, revision, updated_at) VALUES (?,?,?,?,?,NULL,?,?)",
            [
              ROOT_WS,
              "dec:prp_1",
              "Governance",
              "decision receipt",
              now,
              1,
              now,
            ],
          );
          yield* sql.unsafe(
            "INSERT INTO inbox_entries (workspace_id, entry_key, kind, summary, admitted_at, consumed_at, revision, updated_at) VALUES (?,?,?,?,?,NULL,?,?)",
            [
              ROOT_WS,
              "cap:apr_1",
              "Governance",
              "pending approval",
              now,
              1,
              now,
            ],
          );

          const enrichment = yield* Effect.promise(() =>
            loadProjectDirectoryEnrichment(sql),
          );
          expect(enrichment.get(PROJECT_ID)?.pendingAttentionCount).toBe(2);

          let sweepCalls = 0;
          const dismissRes = yield* Effect.promise(() =>
            invokeV1(
              "POST",
              `/api/v1/workspaces/${ROOT_WS}/blockers/${blockerId}/dismiss`,
              baseConfig({
                sql,
                runRecoverySweep: async () => {
                  sweepCalls += 1;
                },
              }),
            ),
          );
          expect(dismissRes.status).toBe(200);
          expect(sweepCalls).toBe(1);
          const waitsLeft = yield* sql.unsafe<{ work_id: string }>(
            "SELECT work_id FROM work_waits WHERE work_id = ?",
            [WORK_ID],
          );
          expect(waitsLeft).toHaveLength(0);

          const clrStore = makeClarificationStore(dir);
          const created = clrStore.create({
            workspaceId: ROOT_WS,
            questions: [
              {
                id: "q1",
                question: "Which option?",
                multiSelect: false,
                options: [{ label: "A" }],
              },
            ],
          });
          const clrRes = yield* Effect.promise(() =>
            invokeV1(
              "POST",
              `/api/v1/workspaces/${ROOT_WS}/clarifications/${created.requestId}/dismiss`,
              baseConfig({ sql, databaseFile: join(dir, "arbor.db") }),
              {},
            ),
          );
          expect(clrRes.status).toBe(200);
          expect((clrRes.json.body as { status?: string })?.status).toBe(
            "Dismissed",
          );
        }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("consumes humanmsg inbox entry when CancelConversationResponse commits", async () => {
    const consumed: Array<{ workspaceId: string; entryKey: string }> = [];
    const handler = makeCancelConversationResponseHandler({
      jobs: {
        find: () =>
          Effect.succeed(
            Option.some({
              messageId: "msg_1" as never,
              projectId: PROJECT_ID,
              rootWorkspaceId: ROOT_WS,
              state: { _tag: "NeedsAttention", reason: "ProviderError" },
              revision: 2,
              createdAt: "2026-12-18T00:00:00.000Z",
              updatedAt: "2026-12-18T00:00:00.000Z",
              lastFailureClass: "ProviderError",
              attemptCount: 1,
            } as never),
          ),
        transition: ({ next }) => Effect.succeed(next),
      },
      inbox: {
        markConsumed: (workspaceId, entryKey) =>
          Effect.sync(() => {
            consumed.push({ workspaceId: String(workspaceId), entryKey });
          }),
      },
    });

    const outcome = await Effect.runPromise(
      handler
        .execute(
          {
            commandType: "CancelConversationResponse",
            commandId: `cmd_${UUID1}` as never,
            projectId: PROJECT_ID,
            actor: "user:local" as never,
            issuedAt: "2026-12-18T00:01:00.000Z",
            payload: { messageId: "msg_1" as never, expectedJobRevision: 2 },
          },
          { _tag: "External", principal: "user:local" as never },
        )
        .pipe(
          Effect.provideService(TransactionScope, { session: {} as never }),
        ),
    );
    expect(outcome.ok).toBe(true);
    expect(consumed).toEqual([
      { workspaceId: ROOT_WS, entryKey: "humanmsg:msg_1" },
    ]);

    const memAck = makeInMemoryAttentionAcknowledgmentStore();
    memAck.acknowledge({
      projectId: PROJECT_ID,
      dedupKey: "vacant-producer:dep_1",
      occurredAt: null,
      actor: "user:local",
    });
    expect(
      memAck.listKeysForProject(PROJECT_ID).has("vacant-producer:dep_1"),
    ).toBe(true);
  });

  it("clears non-OutcomeUnknown readmission holds after a committed RetryWorkExecution and re-blocks on later failures", async () => {
    const db = factory.create();
    try {
      const baseLayer = Layer.mergeAll(
        sqliteLayer({ filename: db.databaseFilename }),
        IdGeneratorLive,
      );
      const journalLayer = DomainEventJournalLive.pipe(
        Layer.provide(baseLayer),
      );
      const sandboxLayer = SandboxProviderUnavailableStoreLive.pipe(
        Layer.provide(Layer.mergeAll(baseLayer, journalLayer)),
      );
      const gateLayer = WorkReadmissionGateStoreLive.pipe(
        Layer.provide(Layer.mergeAll(baseLayer, sandboxLayer)),
        Layer.provideMerge(baseLayer),
      );
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            const gate = yield* WorkReadmissionGateStore;
            const t0 = "2026-12-18T00:00:00.000Z";
            const t1 = "2026-12-18T00:01:00.000Z";
            const t2 = "2026-12-18T00:02:00.000Z";
            const t3 = "2026-12-18T00:03:00.000Z";
            yield* seedProjectAndWork(sql, t0);
            const episodeJson = JSON.stringify({
              _tag: "WorkEpisode",
              workId: WORK_ID,
              targetWorkRevision: 0,
            });
            const safetySettlement = JSON.stringify({
              _tag: "Interrupted",
              result: {
                _tag: "ControlledInterruption",
                reason: "RuntimeSafetyStop",
              },
            });
            yield* sql.unsafe(
              "INSERT INTO executions (execution_id, project_id, workspace_id, session_id, binding_kind, episode_kind, episode_ref, episode_revision, admitted_at, settled_at, settlement_kind, settlement_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
              [
                EXEC_ID,
                PROJECT_ID,
                ROOT_WS,
                SES_ID,
                "workspace",
                "WorkEpisode",
                WORK_ID,
                0,
                t0,
                t1,
                "Interrupted",
                safetySettlement,
              ],
            );
            yield* sql.unsafe(
              `INSERT INTO agent_execution_state (
                execution_id, episode_json, wake_reason, current_mode,
                active_skill_refs_json, turn_no, recent_directive_refs_json,
                recent_action_fingerprints_json, updated_at
              ) VALUES (?, ?, 'Initial', NULL, '[]', 0, '[]', '[]', ?)`,
              [EXEC_ID, episodeJson, t1],
            );

            const checkHold = () =>
              gate
                .hasBlockingSource({
                  projectId: PROJECT_ID,
                  workspaceId: ROOT_WS,
                  workId: WORK_ID,
                  workRevision: 0 as never,
                })
                .pipe(
                  Effect.provideService(TransactionScope, {
                    session: {} as never,
                  }),
                );

            expect(Option.isSome(yield* checkHold())).toBe(true);

            yield* sql.unsafe(
              "INSERT INTO commands (command_id, project_id, semantic_request_fingerprint, schema_version, fingerprint_algorithm_version, resolution, result_json, terminal_error_json, created_at, settled_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
              [
                `cmd_${UUID1}`,
                PROJECT_ID,
                "fp_retry_1",
                "1",
                1,
                "Committed",
                JSON.stringify({
                  workId: WORK_ID,
                  workspaceId: ROOT_WS,
                  workRevision: 0,
                  clearedSourceKind: "RuntimeSafetyStopSettlement",
                  state: "ReadmissionHoldCleared",
                }),
                null,
                t2,
                t2,
              ],
            );

            expect(Option.isNone(yield* checkHold())).toBe(true);

            yield* sql.unsafe(
              "INSERT INTO executions (execution_id, project_id, workspace_id, session_id, binding_kind, episode_kind, episode_ref, episode_revision, admitted_at, settled_at, settlement_kind, settlement_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
              [
                EXEC_ID_2,
                PROJECT_ID,
                ROOT_WS,
                SES_ID,
                "workspace",
                "WorkEpisode",
                WORK_ID,
                0,
                t3,
                t3,
                "Interrupted",
                safetySettlement,
              ],
            );
            yield* sql.unsafe(
              "INSERT INTO agent_execution_state (execution_id, episode_json, wake_reason, current_mode, active_skill_refs_json, turn_no, recent_directive_refs_json, recent_action_fingerprints_json, updated_at) VALUES (?, ?, 'Initial', NULL, '[]', 0, '[]', '[]', ?)",
              [EXEC_ID_2, episodeJson, t3],
            );

            expect(Option.isSome(yield* checkHold())).toBe(true);
          }).pipe(Effect.provide(gateLayer)),
        ),
      );
    } finally {
      db.cleanup();
    }
  });
});
