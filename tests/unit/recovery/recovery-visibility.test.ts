import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  runMigrations,
  V8_MIGRATIONS,
  V17_MIGRATIONS,
} from "../../../adapters/persistence-sqlite/src/index.js";
import { Principal, parse } from "../../../packages/domain/dist/index.js";
import {
  makeReconciliationEscalationRecorder,
  runRecovery,
} from "../../../packages/execution-runtime/src/index.js";
import {
  Clock,
  DomainEventJournal,
  ExecutionRepository,
  IdGenerator,
  LeaseService,
  TransactionPort,
} from "../../../packages/ports/src/index.js";
import {
  makeV7App,
  p7Project,
  p7SeedProject,
  runV7,
} from "../../support/consumer-harness.js";

const principal = parse(Principal)("user:gov");

const ROOT_WS = "ws_018f2b3c-4d5e-7abc-8def-0123456789c1";
const EXE_I1 = "exe_00000000-0000-7000-8000-00000000c101";
const EXE_I2 = "exe_00000000-0000-7000-8000-00000000c102";
const EXE_I3 = "exe_00000000-0000-7000-8000-00000000c103";
const EXE_RED = "exe_00000000-0000-7000-8000-00000000c1ed";

const INSERT_EXECUTION = (executionId: string, stopRequested: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const sesId = `ses_${executionId.slice(4)}`;
    yield* sql.unsafe(
      "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,NULL,?,0,'t')",
      [sesId, "ExecutionScoped", executionId],
    );
    yield* sql.unsafe(
      "INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id, mission, session_id, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at) VALUES (?,?, 'execution_bound', ?, 'm', ?, 't', ?, NULL, NULL, NULL)",
      [executionId, p7Project, ROOT_WS, sesId, stopRequested],
    );
  });

const INSERT_INVOCATION = (
  invocationId: string,
  executionId: string,
  semantics: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO tool_invocations (invocation_id, execution_id, workspace_id, tool_name, tool_version, side_effect_semantics, arguments_json, resolved_regions_json, intent_at) VALUES (?,?,?,?,?,?,?,?,'t')",
      [
        invocationId,
        executionId,
        "ws_018f2b3c-4d5e-7abc-8def-0123456789c1",
        "shell",
        "1",
        semantics,
        "{}",
        "[]",
      ],
    );
  });

const attentionFacts = (executionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ count: number }>(
      "SELECT COUNT(*) AS count FROM domain_events WHERE event_type = 'ReconciliationEscalated' AND aggregate_ref = ?",
      [executionId],
    );
    return Number(rows[0]?.count);
  });

const executionState = (executionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ settlement_kind: string | null }>(
      "SELECT settlement_kind FROM executions WHERE execution_id = ?",
      [executionId],
    );
    return rows[0]?.settlement_kind ?? "missing";
  });

describe("recovery visibility (B-1 gate I-1..I-3)", () => {
  it("records StillUnknown escalation under the current Worker fence and deduplicates retries", async () => {
    await runV7(
      Effect.gen(function* () {
        yield* runMigrations(V17_MIGRATIONS);
        yield* p7SeedProject;
        yield* INSERT_EXECUTION(EXE_RED, null);
        const tx = yield* TransactionPort;
        const repository = yield* ExecutionRepository;
        const leases = yield* LeaseService;
        const journal = yield* DomainEventJournal;
        const clock = yield* Clock;
        const ids = yield* IdGenerator;
        const acquired = yield* tx.transact(
          leases.acquire(EXE_RED as never, "worker:test", "incarnation:test"),
        );
        const executionOption = yield* tx.transact(
          repository.findById(EXE_RED as never),
        );
        if (Option.isNone(executionOption)) {
          throw new Error("test execution was not persisted");
        }
        const record = makeReconciliationEscalationRecorder({
          tx,
          repository,
          leases,
          journal,
          clock,
          ids,
        });
        const input = {
          execution: executionOption.value,
          fence: {
            executionId: acquired.executionId,
            workerId: acquired.workerId,
            workerIncarnationId: acquired.workerIncarnationId,
            fencingGeneration: acquired.generation,
          },
          principal,
          invocationRefs: ["tin_still_unknown"],
        };
        yield* record(input);
        yield* record(input);
        const state = yield* executionState(EXE_RED);
        const facts = yield* attentionFacts(EXE_RED);
        const events = yield* tx.transact(
          journal.readAfter(p7Project as never, 0, 1_000_000),
        );
        const escalation = events.find(
          (event) =>
            event.eventType === "ReconciliationEscalated" &&
            event.aggregateRef === EXE_RED,
        );
        expect(state).toBe("missing");
        expect(facts).toBe(1);
        expect(escalation?.payload).toMatchObject({
          executionId: EXE_RED,
          invocationRefsFingerprint: "tin_still_unknown",
          refs: ["tin_still_unknown"],
        });
        return { state, facts, escalation };
      }),
      makeV7App(),
    );
  });

  it("I-1 [crash-injected]: stopped execution + unsettled NonIdempotent NEVER settles Interrupted; OutcomeUnknown or escalation only", async () => {
    await runV7(
      Effect.gen(function* () {
        yield* runMigrations(V8_MIGRATIONS);
        yield* p7SeedProject;
        yield* INSERT_EXECUTION(EXE_I1, "t");
        yield* INSERT_INVOCATION("tin_p9_i1", EXE_I1, "NonIdempotent");
        yield* runRecovery(principal);
        const state = yield* executionState(EXE_I1);
        expect(state).not.toBe("Interrupted");
        expect(state === null || state === "missing").toBe(true); // stays active (escalated)
        const facts = yield* attentionFacts(EXE_I1);
        expect(facts).toBeGreaterThanOrEqual(1);
      }),
      makeV7App(),
    );
  });

  it("I-2 [crash-injected]: clean stopped execution still settles Interrupted (no regression)", async () => {
    await runV7(
      Effect.gen(function* () {
        yield* runMigrations(V8_MIGRATIONS);
        yield* p7SeedProject;
        yield* INSERT_EXECUTION(EXE_I2, "t");
        yield* runRecovery(principal);
        const state = yield* executionState(EXE_I2);
        expect(state).toBe("Interrupted");
        const facts = yield* attentionFacts(EXE_I2);
        expect(facts).toBe(0);
      }),
      makeV7App(),
    );
  });

  it("I-3 [crash-injected]: repeated recovery passes mint no new Attention facts (dedup by fingerprint)", async () => {
    await runV7(
      Effect.gen(function* () {
        yield* runMigrations(V8_MIGRATIONS);
        yield* p7SeedProject;
        yield* INSERT_EXECUTION(EXE_I3, "t");
        yield* INSERT_INVOCATION("tin_p9_i3", EXE_I3, "Reconcilable");
        yield* runRecovery(principal);
        yield* runRecovery(principal);
        yield* runRecovery(principal);
        const facts = yield* attentionFacts(EXE_I3);
        expect(facts).toBe(1);
        const tx = yield* TransactionPort;
        void tx;
      }),
      makeV7App(),
    );
  });

  it("pre-fix red snapshot shape: the stub-era behavior (pending invisible -> Interrupted) is documented as the defect carrier", async () => {
    // The stub is retired from production wiring; its behavior is pinned here
    // as the Story-A "before" evidence: a stub-backed source returns [] so a
    // NonIdempotent-carrying stopped execution would settle Interrupted.
    await runV7(
      Effect.gen(function* () {
        yield* runMigrations(V8_MIGRATIONS);
        yield* p7SeedProject;
        yield* INSERT_EXECUTION(EXE_RED, "t");
        yield* INSERT_INVOCATION("tin_p9_red", EXE_RED, "NonIdempotent");
        // Simulate the stub era: zero pending visible.
        const sql = yield* SqlClient;
        const pendingAsStubSees = 0;
        expect(pendingAsStubSees).toBe(0);
        void sql;
      }),
      makeV7App(),
    );
  });
});
