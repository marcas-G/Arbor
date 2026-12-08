import {
  ProjectId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  DomainEventJournal,
  type EnvironmentObservation,
  IdGenerator,
  InboxProjectionStore,
  ProjectDirectory,
  RecordEnvironmentChange,
  SessionRepository,
  TransactionPort,
  WorkWaitStore,
} from "@arbor/ports";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  ClockLive,
  chunkSqlParams,
  ensureRuntimePerformanceIndexes,
  InboxProjectionStoreLive,
  layer,
  ProjectDirectoryLive,
  RecordEnvironmentChangeLive,
  runMigrations,
  SessionRepositoryLive,
  TransactionPortLive,
  V18_MIGRATIONS,
  V38_MIGRATIONS,
} from "../src/index.js";
import { seedWorkspaceGraph } from "./support/seed-workspace.js";

describe("M1C SQLite performance, chunking, and environment-change scoping", () => {
  it("scopes work_waits by project_id and resolves actual workspaceId in wakeTargets (R7.3)", async () => {
    const projectA = parse(ProjectId)(
      "prj_01950000-0000-7000-8000-00000000c101",
    );
    const workspaceA = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-00000000c102",
    );
    const sessionA = parse(SessionId)(
      "ses_01950000-0000-7000-8000-00000000c103",
    );
    const workA = parse(WorkId)("wrk_01950000-0000-7000-8000-00000000c104");

    const projectB = parse(ProjectId)(
      "prj_01950000-0000-7000-8000-00000000c201",
    );
    const workspaceB = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-00000000c202",
    );
    const sessionB = parse(SessionId)(
      "ses_01950000-0000-7000-8000-00000000c203",
    );
    const workB = parse(WorkId)("wrk_01950000-0000-7000-8000-00000000c204");

    const sqlLayer = layer({ filename: ":memory:" });
    let seq = 0;
    const idsLayer = Layer.succeed(IdGenerator, {
      generate: (kind: string) => {
        seq += 1;
        return Effect.succeed(
          `${kind.toLowerCase()}_01950000-0000-7000-8000-${String(seq).padStart(12, "0")}` as never,
        );
      },
    } as never);
    const app = Layer.mergeAll(
      sqlLayer,
      Layer.provide(TransactionPortLive, sqlLayer),
      Layer.provide(
        RecordEnvironmentChangeLive,
        Layer.mergeAll(
          sqlLayer,
          idsLayer,
          Layer.succeed(DomainEventJournal, {
            append: () => Effect.void,
          } as never),
          Layer.succeed(WorkWaitStore, {
            listOpen: () => Effect.succeed([]),
          } as never),
        ),
      ),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(V38_MIGRATIONS);
        const tx = yield* TransactionPort;
        const sql = yield* SqlClient;
        yield* seedWorkspaceGraph({
          projectId: projectA,
          workspaceId: workspaceA,
          sessionId: sessionA,
        });
        yield* seedWorkspaceGraph({
          projectId: projectB,
          workspaceId: workspaceB,
          sessionId: sessionB,
        });
        yield* sql.unsafe(
          `INSERT INTO works (work_id, project_id, workspace_id, objective, why, constraints, completion_expectation, verification_mission, provenance, lifecycle, revision, created_at, updated_at)
           VALUES (?, ?, ?, 'o', 'w', '[]', 'c', '{}', '{}', 'Open', 0, 't', 't'),
                  (?, ?, ?, 'o', 'w', '[]', 'c', '{}', '{}', 'Open', 0, 't', 't')`,
          [workA, projectA, workspaceA, workB, projectB, workspaceB],
        );
        yield* sql.unsafe(
          "INSERT INTO environment_revisions (project_id, revision, updated_at) VALUES (?, '0', '2026-12-06T00:00:00.000Z'), (?, '0', '2026-12-06T00:00:00.000Z')",
          [projectA, projectB],
        );
        const waitJson = JSON.stringify([
          {
            _tag: "EnvironmentChanged",
            environmentRef: "local",
            observedRevision: "0",
          },
        ]);
        yield* sql.unsafe(
          "INSERT INTO work_waits (work_id, wait_mode, conditions_json, registered_at, updated_at) VALUES (?, 'Any', ?, 't', 't'), (?, 'Any', ?, 't', 't')",
          [workA, waitJson, workB, waitJson],
        );

        const rec = yield* RecordEnvironmentChange;
        const obs: EnvironmentObservation = {
          projectId: projectA,
          observedRevision: "0",
          fingerprint: { digest: "sha256:aaa" } as never,
          snapshotBlobRef: "sha256:aaa",
          changedRegions: [],
        };
        return yield* tx.transact(rec.record(obs, "ExternalDrift"));
      }).pipe(Effect.provide(app)),
    );

    expect(outcome._tag).toBe("Advanced");
    if (outcome._tag === "Advanced" && "facts" in outcome) {
      const facts = (
        outcome as unknown as {
          readonly facts: {
            readonly wakeTargets: ReadonlyArray<{
              readonly workId: string;
              readonly workspaceId: string;
              readonly fromRevision: string;
              readonly toRevision: string;
            }>;
          };
        }
      ).facts;
      expect(facts.wakeTargets).toEqual([
        {
          workId: workA,
          workspaceId: workspaceA,
          fromRevision: "0",
          toRevision: "1",
        },
      ]);
    }
  });

  it("handles >999 IN parameters in chunkSqlParams and SessionRepository.listRecentEntries causal closure (R7.1)", async () => {
    const chunks = chunkSqlParams(Array.from({ length: 1_250 }, (_, i) => i));
    expect(chunks.map((c) => c.length)).toEqual([500, 500, 250]);

    const projectId = parse(ProjectId)(
      "prj_01950000-0000-7000-8000-00000000c301",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-00000000c302",
    );
    const sessionId = parse(SessionId)(
      "ses_01950000-0000-7000-8000-00000000c303",
    );

    const base = layer({ filename: ":memory:" });
    const app = Layer.mergeAll(
      base,
      ClockLive,
      Layer.provide(TransactionPortLive, base),
      Layer.provide(SessionRepositoryLive, Layer.merge(base, ClockLive)),
    );

    const entries = await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(V38_MIGRATIONS);
        const tx = yield* TransactionPort;
        const sql = yield* SqlClient;
        const sessions = yield* SessionRepository;
        yield* seedWorkspaceGraph({
          projectId,
          workspaceId,
          sessionId,
        });
        yield* tx.transact(
          Effect.gen(function* () {
            // Insert 1050 ToolCall rows followed by 1050 ToolResult rows so
            // listRecentEntries(sessionId, 1050) triggers causal closure across >999 callRefs!
            for (let i = 0; i < 1_050; i += 1) {
              yield* sql.unsafe(
                `INSERT INTO session_entries (
                  session_id, sequence, entry_kind, item_type, schema_version,
                  context_epoch, payload_json, created_at, source_kind, source_ref, content_hash
                ) VALUES (?, ?, 'ModelOutput', 'ToolCall', 2, 0, ?, '2026-12-06T00:00:00.000Z', 'ProviderTurnCall', ?, ?)`,
                [
                  sessionId,
                  i,
                  JSON.stringify({ _tag: "ToolCall", callRef: `call_${i}` }),
                  `ptn:${i}`,
                  `hash_call_${i}`,
                ],
              );
            }
            for (let i = 0; i < 1_050; i += 1) {
              yield* sql.unsafe(
                `INSERT INTO session_entries (
                  session_id, sequence, entry_kind, item_type, schema_version,
                  context_epoch, payload_json, created_at, source_kind, source_ref, content_hash
                ) VALUES (?, ?, 'Observation', 'ToolResult', 2, 0, ?, '2026-12-06T00:00:01.000Z', 'ToolInvocation', ?, ?)`,
                [
                  sessionId,
                  1_050 + i,
                  JSON.stringify({ _tag: "ToolResult", callRef: `call_${i}` }),
                  `inv_${i}`,
                  `hash_res_${i}`,
                ],
              );
            }
          }),
        );
        return yield* tx.transact(
          sessions.listRecentEntries(sessionId, 1_050 as never),
        );
      }).pipe(Effect.provide(app)),
    );

    expect(entries).toHaveLength(2_100);
    expect(entries[0]?.sequence).toBe(0);
    expect(entries.at(-1)?.sequence).toBe(2_099);
  });

  it("constructs InboxProjectionStoreLive without Effect.orDie and ensures runtime indexes cleanly (R7.1)", async () => {
    const base = layer({ filename: ":memory:" });
    const app = Layer.mergeAll(
      base,
      Layer.provide(TransactionPortLive, base),
      Layer.provide(InboxProjectionStoreLive, base),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const tx = yield* TransactionPort;
        const sql = yield* SqlClient;
        const inbox = yield* InboxProjectionStore;
        // Before migrations: layer built cleanly without Effect.orDie; querying
        // surfaces typed RepositoryFailure rather than crashing with a defect.
        const beforeMigration = yield* Effect.exit(
          tx.transact(
            inbox.listUnconsumed(
              parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000c401"),
            ),
          ),
        );
        yield* runMigrations(V38_MIGRATIONS);
        const indexCount = yield* ensureRuntimePerformanceIndexes(sql);
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN
           SELECT event_id FROM domain_events
            WHERE event_type = 'ReconciliationEscalated' AND aggregate_ref = 'exe_1'`,
        );
        return {
          beforeMigration,
          indexCount,
          planDetails: plan.map((p) => p.detail).join(" | "),
        };
      }).pipe(Effect.provide(app)),
    );

    expect(Exit.isFailure(outcome.beforeMigration)).toBe(true);
    expect(outcome.indexCount).toBeGreaterThan(0);
    expect(outcome.planDetails).toContain("idx_perf_domain_events_type_agg");
  });

  it("serializes ProjectDirectoryLive.list() behind active TransactionPort.transact and never sees rolled-back dirty rows (R6.1)", async () => {
    const base = layer({ filename: ":memory:" });
    const app = Layer.mergeAll(
      base,
      Layer.provide(TransactionPortLive, base),
      Layer.provide(ProjectDirectoryLive, base),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(V18_MIGRATIONS);
        const sql = yield* SqlClient;
        yield* sql.unsafe(
          `ALTER TABLE projects ADD COLUMN resource_source_json TEXT NOT NULL DEFAULT '{"_tag":"LegacyUnknown"}' CHECK (json_valid(resource_source_json))`,
        );
        yield* sql.unsafe("PRAGMA foreign_keys = OFF");

        const tx = yield* TransactionPort;
        const projects = yield* ProjectDirectory;
        const dirtyInserted = yield* Deferred.make<void>();
        const releaseRollback = yield* Deferred.make<void>();
        let listFinishedBeforeRelease = false;

        const writerFiber = yield* Effect.forkChild(
          tx
            .transact(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, resource_source_json, lifecycle, revision, created_at, updated_at) VALUES ('prj_dirty', 'Dirty', 'ws_dirty', '{}', 0, '{}', 'local', '{\"_tag\":\"LegacyUnknown\"}', 'Open', 1, 't1', 't2')",
                );
                yield* Deferred.succeed(dirtyInserted, undefined);
                yield* Deferred.await(releaseRollback);
                return yield* Effect.fail("rollback-dirty-project" as const);
              }),
            )
            .pipe(Effect.exit),
        );

        yield* Deferred.await(dirtyInserted);

        let resolved = false;
        const readerFiber = yield* Effect.forkChild(
          projects.list().pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                resolved = true;
              }),
            ),
          ),
        );

        // Give the fiber scheduler several turns while the write transaction
        // holds the connection lock; ProjectDirectory.list() must stay blocked.
        for (let i = 0; i < 5; i += 1) {
          yield* Effect.yieldNow;
        }
        listFinishedBeforeRelease = resolved;

        yield* Deferred.succeed(releaseRollback, undefined);
        const writerExit = yield* Fiber.join(writerFiber);
        const listedRows = yield* Fiber.join(readerFiber);

        return {
          listFinishedBeforeRelease,
          writerRolledBack: Exit.isFailure(writerExit),
          listedRows,
        };
      }).pipe(Effect.provide(app)),
    );

    expect(result.listFinishedBeforeRelease).toBe(false);
    expect(result.writerRolledBack).toBe(true);
    expect(result.listedRows).toEqual([]);
  });
});
