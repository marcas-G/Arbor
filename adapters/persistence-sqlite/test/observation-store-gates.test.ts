import {
  type InvocationAuthority,
  ToolInvocationStore,
  type ToolObservationEvidenceObservation,
  ToolObservationEvidenceStore,
  type ToolObservationSettlement,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  createSchema42TestDatabase,
  type Schema42TestDatabase,
  type Schema42TestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import { CURRENT_MIGRATIONS } from "../src/index.js";
import { encodeToolObservationEvidence } from "../src/tool-observation-evidence-codec.js";
import {
  artifactId,
  bindIntent,
  executionId,
  fence,
  intent,
  invocationId,
  makeApp,
  now,
  seedWorkspaceExecution,
  workspaceId,
} from "./observation-store-gates-support.js";

const databases: Schema42TestDatabase[] = [];
let currentSchemaFactory: Schema42TestDatabaseFactory | undefined;

beforeAll(async () => {
  currentSchemaFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".p40-observation-store-template-",
  });
}, 120_000);

afterAll(() => {
  currentSchemaFactory?.cleanup();
  currentSchemaFactory = undefined;
}, 120_000);

const createCurrentSchemaCase = (): Schema42TestDatabase => {
  if (currentSchemaFactory === undefined) {
    throw new Error("The current-schema P40 test database is not ready.");
  }
  const database = currentSchemaFactory.create();
  databases.push(database);
  return database;
};

describe("persistent observation admission gates", () => {
  afterEach(() => {
    for (const database of databases.splice(0)) database.cleanup();
  });

  it("keeps the maintenance-only descriptor outside runtime migration prefixes", () => {
    expect(CURRENT_MIGRATIONS.some(({ id }) => id === 39)).toBe(false);
  });

  it("rejects a NotAdmitted Success before artifact materialization or settlement writes", async () => {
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
      const missingFence = yield* Effect.exit(
        tx.transact(evidenceStore.read(intent, undefined as never, now)),
      );
      yield* sql.unsafe(
        `INSERT INTO artifacts (
          artifact_id, kind, blob_ref, byte_size, content_hash,
          invocation_id, execution_id, created_at
        ) VALUES (?, 'tool-result:write_once', 'blob:p40', 1, 'hash', ?, ?, ?)`,
        [artifactId, invocationId, executionId, now],
      );
      let materializeCalls = 0;
      const candidate = {
        invocation: intent,
        settlement: { _tag: "Success" as const },
        resultRef: artifactId,
        observation: {
          _tag: "Success" as const,
          observation: { text: "forged", truncated: false },
          resultRef: artifactId,
        },
        materializeResultRef: () => {
          materializeCalls += 1;
          return Effect.succeed(artifactId);
        },
        settledAt: now,
        executionFence: fence,
        fenceNow: now,
      };
      const rejected = yield* Effect.exit(
        tx.transact(evidenceStore.settleOrReadWinner(candidate)),
      );
      const encoded = encodeToolObservationEvidence({
        settlement: { _tag: "Success" },
        observation: {
          _tag: "Success",
          observation: { text: "forged", truncated: false },
          resultRef: artifactId,
        },
        resultRef: artifactId,
      });
      if (encoded._tag !== "Encoded") throw new Error("bad fixture");
      const directStoreBypass = yield* Effect.exit(
        sql.unsafe(
          `UPDATE tool_invocations SET
             settled_at = ?, settlement_kind = 'Success',
             settlement_json = ?, result_ref = ?,
             observation_format_version = ?, observation_json = ?,
             observation_sha256 = ?, settlement_provenance = 'Ordinary'
           WHERE invocation_id = ?`,
          [
            now,
            JSON.stringify({ _tag: "Success" }),
            artifactId,
            encoded.evidence.formatVersion,
            encoded.evidence.bytes,
            encoded.evidence.sha256,
            invocationId,
          ],
        ),
      );
      const row = yield* sql.unsafe<{
        readonly settled_at: string | null;
        readonly settlement_provenance: string | null;
        readonly result_ref: string | null;
        readonly observation_json: Uint8Array | null;
      }>(
        `SELECT settled_at, settlement_provenance, result_ref, observation_json
           FROM tool_invocations WHERE invocation_id = ?`,
        [invocationId],
      );
      return {
        missingFence,
        rejected,
        directStoreBypass,
        row: row[0],
        materializeCalls,
      };
    });
    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(Exit.isFailure(result.rejected)).toBe(true);
    expect(Exit.isFailure(result.missingFence)).toBe(true);
    expect(Exit.isFailure(result.directStoreBypass)).toBe(true);
    expect(result.materializeCalls).toBe(0);
    expect(result.row).toEqual({
      settled_at: null,
      settlement_provenance: null,
      result_ref: null,
      observation_json: null,
    });
  }, 120_000);

  it("rejects a 2,001-unit candidate before materializing its Artifact", async () => {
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
      let materializeCalls = 0;
      const rejected = yield* Effect.exit(
        tx.transact(
          evidenceStore.settleOrReadWinner({
            invocation: intent,
            settlement: { _tag: "Success" },
            resultRef: null,
            observation: {
              _tag: "Success",
              observation: { text: "x".repeat(24_577), truncated: false },
              resultRef: null,
            },
            materializeResultRef: () => {
              materializeCalls += 1;
              return Effect.succeed(artifactId);
            },
            settledAt: now,
            executionFence: fence,
            fenceNow: now,
          }),
        ),
      );
      const state = yield* sql.unsafe<{
        readonly settled_at: string | null;
        readonly result_artifacts: number;
      }>(
        `SELECT settled_at,
                (SELECT COUNT(*) FROM artifacts WHERE artifact_id = ?) AS result_artifacts
           FROM tool_invocations WHERE invocation_id = ?`,
        [artifactId, invocationId],
      );
      return { rejected, materializeCalls, state: state[0] };
    });
    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(Exit.isFailure(result.rejected)).toBe(true);
    expect(result.materializeCalls).toBe(0);
    expect(result.state).toEqual({ settled_at: null, result_artifacts: 0 });
  }, 120_000);

  it("persists and idempotently replays a Stop-winning NotAdmitted Interrupted observation", async () => {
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
        "UPDATE executions SET stop_requested_at = ? WHERE execution_id = ?",
        [now, executionId],
      );
      const authority: InvocationAuthority = {
        principal: "user:p40" as never,
        workspaceId,
        executionId,
        toolName: intent.toolName,
        toolVersion: intent.toolVersion,
        resourceSpaceIds: [],
        allowedCapabilities: [],
        controlBasisDigest: "control-basis",
        expiresAt: "2999-01-01T00:00:00.000Z",
        delegationDepth: 0,
        sourceRevision: "source-revision",
      };
      const admission = yield* tx.transact(
        invocations.admitEffect(invocationId, authority, now, fence),
      );
      const candidate = {
        invocation: intent,
        settlement: { _tag: "Interrupted" as const },
        resultRef: null,
        observation: { _tag: "Interrupted" as const },
        settledAt: now,
        executionFence: fence,
        fenceNow: now,
      };
      const first = yield* tx.transact(
        evidenceStore.settleOrReadWinner(candidate),
      );
      const replay = yield* tx.transact(evidenceStore.read(intent, fence, now));
      const repeated = yield* tx.transact(
        evidenceStore.settleOrReadWinner(candidate),
      );
      if (first._tag !== "Applied" || repeated._tag !== "Existing") {
        throw new Error(
          "Interrupted Stop candidate did not preserve its winner",
        );
      }
      const rows = yield* sql.unsafe<{
        readonly effect_admission_state: string;
        readonly settlement_kind: string | null;
        readonly observation_format_version: string | null;
        readonly observation_json: Uint8Array | null;
        readonly observation_sha256: string | null;
      }>(
        `SELECT effect_admission_state, settlement_kind,
                observation_format_version, observation_json,
                observation_sha256
           FROM tool_invocations WHERE invocation_id = ?`,
        [invocationId],
      );
      return { admission, first, replay, repeated, row: rows[0] };
    });
    const result = await Effect.runPromise(Effect.provide(program, app));
    expect(result.admission).toEqual({ _tag: "ExecutionStopping" });
    expect(result.first._tag).toBe("Applied");
    expect(result.replay.observation).toEqual({ _tag: "Interrupted" });
    expect(result.repeated._tag).toBe("Existing");
    expect(result.repeated.evidence).toEqual(result.first.evidence);
    expect(result.row).toMatchObject({
      effect_admission_state: "NotAdmitted",
      settlement_kind: "Interrupted",
      observation_format_version: "p4-canonical-tool-observation-v1",
      observation_sha256: result.first.evidence.sha256,
    });
    expect(
      new TextDecoder().decode(
        result.row?.observation_json ?? new Uint8Array(),
      ),
    ).toBe('{"_tag":"Interrupted"}');
  }, 120_000);

  it.each([
    {
      name: "Success",
      effectAdmissionState: "MayHaveStarted",
      settlement: { _tag: "Success" },
      observation: {
        _tag: "Success",
        observation: { text: "committed-success", truncated: false },
        resultRef: null,
      },
    },
    {
      name: "ExpectedFailure",
      effectAdmissionState: "MayHaveStarted",
      settlement: { _tag: "ExpectedFailure" },
      observation: {
        _tag: "ExpectedFailure",
        observation: { text: "committed-failure", truncated: false },
      },
    },
    {
      name: "OutcomeUnknown",
      effectAdmissionState: "MayHaveStarted",
      settlement: {
        _tag: "OutcomeUnknown",
        reconciliationRefs: [String(invocationId)],
      },
      observation: {
        _tag: "OutcomeUnknown",
        reconciliationRefs: [String(invocationId)],
      },
    },
    {
      name: "RuntimeFailure",
      effectAdmissionState: "MayHaveStarted",
      settlement: { _tag: "RuntimeFailure", cause: "committed-runtime-error" },
      observation: { _tag: "RuntimeFailure", cause: "committed-runtime-error" },
    },
  ] as const)(
    "a Stop candidate preserves an already committed $name P40 winner",
    async (winnerCase) => {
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
        if (winnerCase.effectAdmissionState === "MayHaveStarted") {
          yield* sql.unsafe(
            "UPDATE tool_invocations SET effect_admission_state = 'MayHaveStarted' WHERE invocation_id = ?",
            [invocationId],
          );
        }
        const winningObservation =
          winnerCase.observation as ToolObservationEvidenceObservation;
        const winningSettlement =
          winnerCase.settlement as ToolObservationSettlement;
        const winner = yield* tx.transact(
          evidenceStore.settleOrReadWinner({
            invocation: intent,
            settlement: winningSettlement,
            resultRef: null,
            observation: winningObservation,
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
        const rows = yield* sql.unsafe<{
          readonly effect_admission_state: string;
          readonly settlement_kind: string | null;
        }>(
          `SELECT effect_admission_state, settlement_kind
             FROM tool_invocations WHERE invocation_id = ?`,
          [invocationId],
        );
        return { winner, stopRacer, row: rows[0] };
      });
      const result = await Effect.runPromise(Effect.provide(program, app));
      expect(result.winner._tag).toBe("Applied");
      expect(result.stopRacer._tag).toBe("Existing");
      if (result.stopRacer._tag !== "Existing") {
        throw new Error("Stop candidate did not return the committed winner");
      }
      expect(result.stopRacer.evidence.observation).toEqual(
        winnerCase.observation,
      );
      expect(result.row).toEqual({
        effect_admission_state: winnerCase.effectAdmissionState,
        settlement_kind: winnerCase.name,
      });
    },
  );

  it.each(["InvocationAuthorityDenied", "ApprovalRejected"] as const)(
    "returns a committed P4 $0 row as ExistingDenied to a later Stop candidate",
    async (reasonCode) => {
      const database = await createSchema42TestDatabase({
        targetSchemaVersion: 44,
      });
      databases.push(database);
      const app = makeApp(database.databaseFilename);
      const program = Effect.gen(function* () {
        yield* seedWorkspaceExecution;
        const tx = yield* TransactionPort;
        const invocations = yield* ToolInvocationStore;
        const evidenceStore = yield* ToolObservationEvidenceStore;
        yield* tx.transact(
          invocations.recordNoEffectDenial(intent, reasonCode, now, fence, now),
        );
        return yield* tx.transact(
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
      });
      const result = await Effect.runPromise(Effect.provide(program, app));
      expect(result).toEqual({
        _tag: "ExistingDenied",
        reasonCode,
      });
    },
    120_000,
  );
});
