import {
  Clock,
  IdGenerator,
  ToolInvocationStore,
  ToolObservationEvidenceStore,
  ToolObservationReplayAttentionFactStore,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Exit, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type CurrentSchemaTestDatabase,
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import {
  DomainEventJournalLive,
  layer,
  ToolInvocationStoreLive,
  ToolObservationReplayAttentionFactStoreLive,
  TransactionPortLive,
} from "../src/index.js";
import { encodeToolObservationEvidence } from "../src/tool-observation-evidence-codec.js";
import {
  artifactId,
  authenticatedRnoEvidence,
  bindIntent,
  executionId,
  fence,
  intent,
  invocationId,
  makeApp,
  now,
  projectId,
  seedWorkspaceExecution,
  workspaceId,
} from "./observation-store-gates-support.js";

const databases: CurrentSchemaTestDatabase[] = [];
let currentSchemaFactory: CurrentSchemaTestDatabaseFactory | undefined;

beforeAll(async () => {
  currentSchemaFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".p40-observation-replay-template-",
  });
}, 120_000);

afterAll(() => {
  currentSchemaFactory?.cleanup();
  currentSchemaFactory = undefined;
}, 120_000);

const createCurrentSchemaCase = (): CurrentSchemaTestDatabase => {
  if (currentSchemaFactory === undefined) {
    throw new Error(
      "The current-schema observation test database is not ready.",
    );
  }
  const database = currentSchemaFactory.create();
  databases.push(database);
  return database;
};

describe("persistent observation replay and recovery gates", () => {
  afterEach(() => {
    for (const database of databases.splice(0)) database.cleanup();
  });

  it("returns only the committed winner to a fenced loser and rejects that same fence after takeover", async () => {
    const database = createCurrentSchemaCase();
    const app = makeApp(database.databaseFilename);
    const program = Effect.gen(function* () {
      yield* seedWorkspaceExecution;
      const tx = yield* TransactionPort;
      const invocations = yield* ToolInvocationStore;
      const evidenceStore = yield* ToolObservationEvidenceStore;
      const sql = yield* SqlClient;
      yield* tx.transact(invocations.recordIntent(intent, fence, now));
      yield* bindIntent();
      yield* sql.unsafe(
        "UPDATE tool_invocations SET effect_admission_state = 'MayHaveStarted' WHERE invocation_id = ?",
        [invocationId],
      );
      const successEvidence = encodeToolObservationEvidence({
        settlement: { _tag: "Success" },
        observation: {
          _tag: "Success",
          observation: { text: "winner", truncated: false },
          resultRef: null,
        },
        resultRef: null,
      });
      if (successEvidence._tag !== "Encoded") throw new Error("bad fixture");
      const winner = yield* tx.transact(
        evidenceStore.settleOrReadWinner({
          invocation: intent,
          settlement: { _tag: "Success" },
          resultRef: null,
          observation: {
            _tag: "Success",
            observation: { text: "winner", truncated: false },
            resultRef: null,
          },
          settledAt: now,
          executionFence: fence,
          fenceNow: now,
        }),
      );
      let loserMaterializeCalls = 0;
      const loser = yield* tx.transact(
        evidenceStore.settleOrReadWinner({
          invocation: intent,
          settlement: { _tag: "Success" },
          resultRef: null,
          observation: {
            _tag: "Success",
            observation: { text: "loser-local", truncated: false },
            resultRef: null,
          },
          materializeResultRef: () => {
            loserMaterializeCalls += 1;
            return Effect.succeed(artifactId);
          },
          settledAt: now,
          executionFence: fence,
          fenceNow: now,
        }),
      );
      const stopRacer = yield* tx.transact(
        evidenceStore.settleOrReadWinner({
          invocation: intent,
          settlement: { _tag: "Interrupted" },
          resultRef: null,
          observation: { _tag: "Interrupted" },
          settledAt: now,
          executionFence: fence,
          fenceNow: now,
        }),
      );
      yield* sql.unsafe(
        "UPDATE execution_leases SET generation = 1 WHERE execution_id = ?",
        [executionId],
      );
      const staleRead = yield* Effect.exit(
        tx.transact(evidenceStore.read(intent, fence, now)),
      );
      return { winner, loser, stopRacer, staleRead, loserMaterializeCalls };
    });
    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(result.winner._tag).toBe("Applied");
    expect(result.loser).toMatchObject({
      _tag: "Existing",
      evidence: { observation: { observation: { text: "winner" } } },
    });
    expect(result.stopRacer).toMatchObject({
      _tag: "Existing",
      evidence: {
        observation: { _tag: "Success", observation: { text: "winner" } },
      },
    });
    expect(result.loserMaterializeCalls).toBe(0);
    expect(Exit.isFailure(result.staleRead)).toBe(true);
  }, 120_000);

  it("rolls back Artifact metadata and terminal evidence together", async () => {
    const database = createCurrentSchemaCase();
    const app = makeApp(database.databaseFilename);
    const program = Effect.gen(function* () {
      yield* seedWorkspaceExecution;
      const tx = yield* TransactionPort;
      const invocations = yield* ToolInvocationStore;
      const evidenceStore = yield* ToolObservationEvidenceStore;
      const sql = yield* SqlClient;
      yield* tx.transact(invocations.recordIntent(intent, fence, now));
      yield* bindIntent();
      yield* sql.unsafe(
        "UPDATE tool_invocations SET effect_admission_state = 'MayHaveStarted' WHERE invocation_id = ?",
        [invocationId],
      );
      const rollback = yield* Effect.exit(
        tx.transact(
          Effect.gen(function* () {
            const applied = yield* evidenceStore.settleOrReadWinner({
              invocation: intent,
              settlement: { _tag: "Success" },
              resultRef: null,
              observation: {
                _tag: "Success",
                observation: { text: "transactional result", truncated: false },
                resultRef: null,
              },
              materializeResultRef: () =>
                Effect.gen(function* () {
                  yield* sql
                    .unsafe(
                      `INSERT INTO artifacts (
                      artifact_id, kind, blob_ref, byte_size, content_hash,
                      invocation_id, execution_id, created_at
                    ) VALUES (?, 'tool-result:write_once', 'blob:p40', 1, 'hash', ?, ?, ?)`,
                      [artifactId, invocationId, executionId, now],
                    )
                    .pipe(
                      Effect.mapError((cause) => ({
                        _tag: "ArtifactError" as const,
                        cause,
                      })),
                    );
                  return artifactId;
                }),
              settledAt: now,
              executionFence: fence,
              fenceNow: now,
            });
            if (applied._tag !== "Applied") {
              return yield* Effect.fail(
                new Error("expected the fresh P4 transaction to apply"),
              );
            }
            return yield* Effect.fail(
              new Error("injected P4 transaction rollback"),
            );
          }),
        ),
      );
      const row = yield* sql.unsafe<{
        readonly settled_at: string | null;
        readonly settlement_provenance: string | null;
        readonly result_ref: string | null;
        readonly observation_json: Uint8Array | null;
        readonly artifacts: number;
      }>(
        `SELECT settled_at, settlement_provenance, result_ref, observation_json,
                (SELECT COUNT(*) FROM artifacts WHERE artifact_id = ?) AS artifacts
           FROM tool_invocations WHERE invocation_id = ?`,
        [artifactId, invocationId],
      );
      return { rollback, row: row[0] };
    });
    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(Exit.isFailure(result.rollback)).toBe(true);
    expect(result.row).toEqual({
      settled_at: null,
      settlement_provenance: null,
      result_ref: null,
      observation_json: null,
      artifacts: 0,
    });
  }, 120_000);

  it("keeps a replay-failure fact immutable in SQLite", async () => {
    const database = createCurrentSchemaCase();
    const app = makeApp(database.databaseFilename);
    const program = Effect.gen(function* () {
      yield* seedWorkspaceExecution;
      const tx = yield* TransactionPort;
      const invocations = yield* ToolInvocationStore;
      const sql = yield* SqlClient;
      yield* tx.transact(invocations.recordIntent(intent, fence, now));
      const eventId = "evt_118f2b3c-4d5e-7abc-8def-0123456789a1";
      const factId = `att_${"1".repeat(64)}`;
      yield* sql.unsafe(
        `INSERT INTO domain_events (
          event_id, project_id, sequence, event_type, event_version,
          occurred_at, aggregate_ref, actor, caused_by_command_id,
          caused_by_event_id, correlation_ref, payload_json
        ) VALUES (?, ?, 90, 'ToolObservationReplayEvidenceEscalated', 1,
          ?, ?, 'system:recovery', NULL, NULL, 'action-p40', '{}')`,
        [eventId, projectId, now, workspaceId],
      );
      yield* sql.unsafe(
        `INSERT INTO tool_observation_replay_attention_facts (
          attention_fact_id, event_id, project_id, execution_id,
          target_workspace_id, logical_action_id, provider_turn_id,
          call_ref, invocation_id, failure_code, first_detected_at
        ) VALUES (?, ?, ?, ?, ?, 'action-p40', 'ptn_018f2b3c-4d5e-7abc-8def-0123456789a1',
          'call-p40', ?, 'Missing', ?)`,
        [
          factId,
          eventId,
          projectId,
          executionId,
          workspaceId,
          invocationId,
          now,
        ],
      );
      const update = yield* Effect.exit(
        sql.unsafe(
          "UPDATE tool_observation_replay_attention_facts SET failure_code = 'Malformed' WHERE attention_fact_id = ?",
          [factId],
        ),
      );
      const deletion = yield* Effect.exit(
        sql.unsafe(
          "DELETE FROM tool_observation_replay_attention_facts WHERE attention_fact_id = ?",
          [factId],
        ),
      );
      return { update, deletion };
    });
    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(Exit.isFailure(result.update)).toBe(true);
    expect(Exit.isFailure(result.deletion)).toBe(true);
  }, 120_000);

  it("rechecks the lease at the fact write boundary using trusted time, not firstDetectedAt", async () => {
    const database = createCurrentSchemaCase();
    const sqlite = layer({ filename: database.databaseFilename });
    const ticks = ["2026-10-11T00:00:01.999Z", "2026-10-11T00:00:02.001Z"];
    const clock = Layer.succeed(Clock, {
      now: () => Effect.sync(() => ticks.shift() ?? "2026-10-11T00:00:02.001Z"),
    });
    const eventId = "evt_218f2b3c-4d5e-7abc-8def-0123456789a1";
    const ids = Layer.succeed(IdGenerator, {
      generate: <T>(_kind: string) => Effect.succeed(eventId as unknown as T),
    });
    const journal = Layer.provide(
      DomainEventJournalLive,
      Layer.mergeAll(sqlite, ids),
    );
    const factStoreLayer = Layer.provide(
      ToolObservationReplayAttentionFactStoreLive,
      Layer.mergeAll(sqlite, journal, ids, clock),
    );
    const app = Layer.mergeAll(
      sqlite,
      Layer.provide(TransactionPortLive, sqlite),
      Layer.provide(ToolInvocationStoreLive, sqlite),
      factStoreLayer,
    );
    const program = Effect.gen(function* () {
      yield* seedWorkspaceExecution;
      const tx = yield* TransactionPort;
      const sql = yield* SqlClient;
      const invocations = yield* ToolInvocationStore;
      const factStore = yield* ToolObservationReplayAttentionFactStore;
      yield* tx.transact(invocations.recordIntent(intent, fence, now));
      yield* bindIntent();
      yield* sql.unsafe(
        "UPDATE execution_leases SET expires_at = ? WHERE execution_id = ?",
        ["2026-10-11T00:00:02.000Z", executionId],
      );
      const firstDetectedAt = "2026-10-11T00:00:01.000Z";
      const rejected = yield* Effect.exit(
        tx.transact(
          factStore.recordFailure({
            projectId,
            executionId,
            targetWorkspaceId: workspaceId,
            logicalActionId: "act_018f2b3c-4d5e-7abc-8def-0123456789a1",
            providerTurnId: "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
            callRef: "call-expiry-race",
            invocationId,
            failureCode: "Missing",
            firstDetectedAt,
            executionFence: fence,
          }),
        ),
      );
      const persisted = yield* sql.unsafe<{
        readonly facts: number;
        readonly events: number;
      }>(
        `SELECT
           (SELECT COUNT(*) FROM tool_observation_replay_attention_facts) AS facts,
           (SELECT COUNT(*) FROM domain_events
             WHERE event_type = 'ToolObservationReplayEvidenceEscalated') AS events`,
      );
      return { rejected, persisted: persisted[0] };
    });
    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(Exit.isFailure(result.rejected)).toBe(true);
    expect(result.persisted).toEqual({ facts: 0, events: 0 });
  }, 120_000);

  it("commits a final NotOccurred selection with its exact RNO Observation and never rewrites the selection", async () => {
    const database = createCurrentSchemaCase();
    const app = makeApp(database.databaseFilename);
    const factId = "f".repeat(64);
    const evidenceRef = "art_018f2b3c-4d5e-7abc-8def-0123456789a3";
    const evidenceSha256 = "c".repeat(64);
    const selectedEvidence = authenticatedRnoEvidence(factId);
    const program = Effect.gen(function* () {
      yield* seedWorkspaceExecution;
      const tx = yield* TransactionPort;
      const invocations = yield* ToolInvocationStore;
      const evidenceStore = yield* ToolObservationEvidenceStore;
      const sql = yield* SqlClient;
      yield* tx.transact(invocations.recordIntent(intent, fence, now));
      yield* bindIntent(selectedEvidence);
      yield* sql.unsafe(
        "UPDATE tool_invocations SET effect_admission_state = 'MayHaveStarted' WHERE invocation_id = ?",
        [invocationId],
      );
      yield* sql.unsafe(
        `INSERT INTO tool_invocation_effect_attempts (
          invocation_id, attempt_no, admission_state, tool_definition_hash,
          side_effect_semantics, profile_id, profile_version, profile_hash,
          profile_protocol, effect_key, binding_sha256, admitted_at,
          admission_source, admission_time_precision
        ) VALUES (?, 1, 'MayHaveStarted', ?, 'Idempotent', ?, '1', ?, ?, ?, ?, ?,
          'P39Admission', 'TransactionTimestamp')`,
        [
          invocationId,
          selectedEvidence.binding.value.toolDefinitionHash,
          selectedEvidence.binding.value.profileId,
          selectedEvidence.binding.value.profileHash,
          selectedEvidence.binding.value.profileProtocol,
          selectedEvidence.binding.value.effectKey,
          selectedEvidence.binding.bindingSha256,
          now,
        ],
      );
      yield* sql.unsafe(
        `INSERT INTO artifacts (
          artifact_id, kind, blob_ref, byte_size, content_hash,
          invocation_id, execution_id, created_at
        ) VALUES (?, 'proof', 'blob:proof', 1, ?, ?, ?, ?)`,
        [evidenceRef, evidenceSha256, invocationId, executionId, now],
      );
      yield* sql.unsafe(
        `INSERT INTO tool_reconciliation_facts (
          fact_id, invocation_id, attempt_no, profile_hash, effect_key,
          fact_origin, fact_disposition, binding_sha256, outcome,
          evidence_ref, evidence_sha256, result_ref, observed_at
        ) VALUES (?, ?, 1, ?, ?,
          'ProfileReconciliation', 'RecoveryInput', ?, 'NotOccurred', ?, ?, NULL, ?)`,
        [
          factId,
          invocationId,
          selectedEvidence.binding.value.profileHash,
          selectedEvidence.binding.value.effectKey,
          selectedEvidence.binding.bindingSha256,
          evidenceRef,
          evidenceSha256,
          now,
        ],
      );
      yield* sql.unsafe(
        `INSERT INTO artifacts (
          artifact_id, kind, blob_ref, byte_size, content_hash,
          invocation_id, execution_id, created_at
        ) VALUES (?, 'tool-result:write_once', 'blob:rno', 4, 'result-hash', ?, ?, ?)`,
        [artifactId, invocationId, executionId, now],
      );
      const observation = {
        _tag: "ReconciledNoEffect" as const,
        reasonCode: "ReplayLimitReached" as const,
        reconciliationFactRef: factId,
        observation: { text: "effect did not occur", truncated: false },
        resultRef: artifactId,
      };
      const applied = yield* tx.transact(
        evidenceStore.settleOrReadWinner({
          invocation: intent,
          settlement: {
            _tag: "ReconciledNoEffect",
            reasonCode: "ReplayLimitReached",
            reconciliationFactRef: factId,
          },
          resultRef: artifactId,
          observation,
          reconciliationSelection: { attemptNo: 1, factId },
          authenticatedRecoveryEvidence: selectedEvidence,
          settledAt: now,
          executionFence: fence,
          fenceNow: now,
        }),
      );
      const replay = yield* tx.transact(evidenceStore.read(intent, fence, now));
      const stopRacer = yield* tx.transact(
        evidenceStore.settleOrReadWinner({
          invocation: intent,
          settlement: { _tag: "Interrupted" },
          resultRef: null,
          observation: { _tag: "Interrupted" },
          settledAt: now,
          executionFence: fence,
          fenceNow: now,
        }),
      );
      const rewritten = yield* Effect.exit(
        sql.unsafe(
          "UPDATE tool_invocations SET selected_fact_id = ? WHERE invocation_id = ?",
          ["a".repeat(64), invocationId],
        ),
      );
      const selection = yield* sql.unsafe<{
        readonly selected_attempt_no: number | null;
        readonly selected_fact_id: string | null;
        readonly p39_result_ref: string | null;
        readonly p4_result_ref: string | null;
      }>(
        `SELECT selected_attempt_no, selected_fact_id,
                (SELECT result_ref FROM tool_reconciliation_facts WHERE fact_id = ?) AS p39_result_ref,
                result_ref AS p4_result_ref
           FROM tool_invocations WHERE invocation_id = ?`,
        [factId, invocationId],
      );
      return { applied, replay, stopRacer, rewritten, selection: selection[0] };
    });
    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(result.applied._tag).toBe("Applied");
    expect(result.replay.observation).toEqual({
      _tag: "ReconciledNoEffect",
      reasonCode: "ReplayLimitReached",
      reconciliationFactRef: factId,
      observation: { text: "effect did not occur", truncated: false },
      resultRef: artifactId,
    });
    expect(result.stopRacer).toMatchObject({
      _tag: "Existing",
      evidence: { observation: { _tag: "ReconciledNoEffect" } },
    });
    expect(Exit.isFailure(result.rewritten)).toBe(true);
    expect(result.selection).toEqual({
      selected_attempt_no: 1,
      selected_fact_id: factId,
      p39_result_ref: null,
      p4_result_ref: artifactId,
    });
  }, 120_000);
});
