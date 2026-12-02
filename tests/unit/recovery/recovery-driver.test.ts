import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  runMigrations,
  V8_MIGRATIONS,
} from "../../../adapters/persistence-sqlite/src/index.js";
import { newUuid7 } from "../../../packages/application/src/index.js";
import {
  CommandId,
  Principal,
  parse,
} from "../../../packages/domain/dist/index.js";
import {
  preDispatchCheck,
  runRecovery,
  startupRecovery,
  sweepRecovery,
} from "../../../packages/execution-runtime/src/index.js";
import {
  makeV7App,
  p7Project,
  p7SeedProject,
  runV7,
} from "../../support/consumer-harness.js";

const principal = parse(Principal)("user:gov");
const recoveryCommandId = (
  executionId: string,
  branch: "completion" | "stop",
) =>
  parse(CommandId)(`cmd_${newUuid7("recovery", `${executionId}:${branch}`)}`);

const ROOT_WS = "ws_018f2b3c-4d5e-7abc-8def-0123456789c1";
const EXE_B2 = "exe_00000000-0000-7000-8000-0000000000b2";
const EXE_T1 = "exe_00000000-0000-7000-8000-0000000000b1";
const EXE_T2 = "exe_00000000-0000-7000-8000-0000000000b3";
const EXE_T4A = "exe_00000000-0000-7000-8000-00000000004a";
const EXE_T4B = "exe_00000000-0000-7000-8000-00000000004b";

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

/** Durable completion fact (P9 `01` §2 B-2): an `ExecutionSettled(Completed)`
 * journal event persisted for an execution whose row never settled — the
 * crash-window fixture between settlement-trace persistence and row settle. */
const INSERT_COMPLETION_FACT = (executionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const settlement = {
      _tag: "Completed",
      result: {
        _tag: "CompletionClaimed",
        workRevision: 3,
        claimRef: "claim_p9_b2",
      },
    };
    yield* sql.unsafe(
      "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES (?, 1) ON CONFLICT(project_id) DO UPDATE SET last_sequence = last_sequence + 1",
      [p7Project],
    );
    const rows = yield* sql.unsafe<{ last_sequence: number }>(
      "SELECT last_sequence FROM project_event_sequences WHERE project_id = ?",
      [p7Project],
    );
    const sequence = Number(rows[0]?.last_sequence);
    yield* sql.unsafe(
      "INSERT INTO domain_events (event_id, project_id, sequence, event_type, event_version, occurred_at, aggregate_ref, actor, payload_json) VALUES (?,?,?,?,?,?,?,?,?)",
      [
        `evt_${executionId}_${sequence}`,
        p7Project,
        sequence,
        "ExecutionSettled",
        1,
        "t",
        executionId,
        "user:gov",
        JSON.stringify({ executionId, settlement }),
      ],
    );
    return settlement;
  });

const INSERT_LEASE = (executionId: string, expiresAt: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(
      "INSERT INTO execution_leases (execution_id, worker_id, generation, expires_at, updated_at) VALUES (?,?,0,?,'t') ON CONFLICT(execution_id) DO UPDATE SET expires_at = excluded.expires_at, worker_id = excluded.worker_id",
      [executionId, "worker:other", expiresAt],
    );
  });

const executionRow = (executionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{
      settlement_kind: string | null;
      settlement_json: string | null;
    }>(
      "SELECT settlement_kind, settlement_json FROM executions WHERE execution_id = ?",
      [executionId],
    );
    return rows[0]
      ? {
          kind: rows[0].settlement_kind,
          settlement: JSON.parse(rows[0].settlement_json ?? "null") as unknown,
        }
      : { kind: "missing" as const, settlement: null };
  });

const countEvents = (executionId: string, eventType: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ count: number }>(
      "SELECT COUNT(*) AS count FROM domain_events WHERE event_type = ? AND aggregate_ref = ?",
      [eventType, executionId],
    );
    return Number(rows[0]?.count);
  });

const countCommands = (commandId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ count: number }>(
      "SELECT COUNT(*) AS count FROM commands WHERE command_id = ?",
      [commandId],
    );
    return Number(rows[0]?.count);
  });

describe("completion-fact settle + recovery drive (B-2, T1, T4)", () => {
  it("B-2 [crash-injected]: durable Completed(CompletionClaimed) fact on an unsettled execution settles the corresponding Completed form via RecoveryController authority", async () => {
    await runV7(
      Effect.gen(function* () {
        yield* runMigrations(V8_MIGRATIONS);
        yield* p7SeedProject;
        const fact = yield* INSERT_COMPLETION_FACT(EXE_B2);
        yield* INSERT_EXECUTION(EXE_B2, null);
        const result = yield* runRecovery(principal);
        expect(result.settled).toContain(EXE_B2);
        const row = yield* executionRow(EXE_B2);
        expect(row.kind).toBe("Completed");
        expect(row.settlement).toEqual(fact);
        const commandId = recoveryCommandId(EXE_B2, "completion");
        expect(commandId).toMatch(
          /^cmd_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
        expect(yield* countCommands(commandId)).toBe(1);
        expect(yield* countEvents(EXE_B2, "ExecutionSettled")).toBe(2);
      }),
      makeV7App(),
    );
  });

  it("T1 [crash-injected]: startup pass settles the fact and idempotent re-entry converges — no double settlement, no duplicate fact events (D2)", async () => {
    await runV7(
      Effect.gen(function* () {
        yield* runMigrations(V8_MIGRATIONS);
        yield* p7SeedProject;
        yield* INSERT_COMPLETION_FACT(EXE_T1);
        yield* INSERT_EXECUTION(EXE_T1, null);
        const first = yield* startupRecovery(principal);
        expect(first.recovery.settled).toEqual([EXE_T1]);
        // Crash during/after T1 → restart re-runs T1: idempotent re-entry.
        const second = yield* startupRecovery(principal);
        expect(second.recovery.settled).toEqual([]);
        expect(second.recovery.escalated).toEqual([]);
        const row = yield* executionRow(EXE_T1);
        expect(row.kind).toBe("Completed");
        // One seeded fact + one settle event — never two settles.
        expect(yield* countEvents(EXE_T1, "ExecutionSettled")).toBe(2);
        const commandId = recoveryCommandId(EXE_T1, "completion");
        expect(commandId).toMatch(
          /^cmd_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
        expect(yield* countCommands(commandId)).toBe(1);
      }),
      makeV7App(),
    );
  });

  it("T2/T3: the sweep entry is the same pass as T1 (completion fact settles through sweepRecovery too)", async () => {
    await runV7(
      Effect.gen(function* () {
        yield* runMigrations(V8_MIGRATIONS);
        yield* p7SeedProject;
        yield* INSERT_COMPLETION_FACT(EXE_T2);
        yield* INSERT_EXECUTION(EXE_T2, null);
        const swept = yield* sweepRecovery(principal);
        expect(swept.recovery.settled).toEqual([EXE_T2]);
        const row = yield* executionRow(EXE_T2);
        expect(row.kind).toBe("Completed");
      }),
      makeV7App(),
    );
  });

  it("T4 (GQ3): pre-dispatch check is the lease-fence predicate ONLY — zero recovery observables (no journal rows, no settles, no commands)", async () => {
    await runV7(
      Effect.gen(function* () {
        yield* runMigrations(V8_MIGRATIONS);
        yield* p7SeedProject;
        yield* INSERT_EXECUTION(EXE_T4A, null);
        yield* INSERT_EXECUTION(EXE_T4B, null);
        const sql = yield* SqlClient;
        const snapshot = Effect.gen(function* () {
          const events = yield* sql.unsafe<{ count: number }>(
            "SELECT COUNT(*) AS count FROM domain_events",
          );
          const commands = yield* sql.unsafe<{ count: number }>(
            "SELECT COUNT(*) AS count FROM commands",
          );
          const settled = yield* sql.unsafe<{ count: number }>(
            "SELECT COUNT(*) AS count FROM executions WHERE settled_at IS NOT NULL",
          );
          return {
            events: Number(events[0]?.count),
            commands: Number(commands[0]?.count),
            settled: Number(settled[0]?.count),
          };
        });
        const before = yield* snapshot;
        // Live, unexpired lease fences the dispatch → skip.
        yield* INSERT_LEASE(
          EXE_T4A,
          new Date(Date.now() + 60_000).toISOString(),
        );
        expect(yield* preDispatchCheck(EXE_T4A as never)).toBe(false);
        // Expired lease: lazy invalidation at acquisition (P2 `06` §3) → proceed.
        yield* INSERT_LEASE(EXE_T4A, "2000-01-01T00:00:00.000Z");
        expect(yield* preDispatchCheck(EXE_T4A as never)).toBe(true);
        // No lease at all → proceed.
        expect(yield* preDispatchCheck(EXE_T4B as never)).toBe(true);
        const after = yield* snapshot;
        expect(after).toEqual(before);
      }),
      makeV7App(),
    );
  });
});
