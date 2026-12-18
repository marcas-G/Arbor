import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  makeProjectAttentionProjectionStore,
  runMigrations,
  V37_MIGRATIONS,
} from "../../../adapters/persistence-sqlite/src/index.js";
import { pollOnce } from "../../../packages/application/src/consumer-loop.js";
import {
  AttentionProjectionStore,
  ConsumerDeadLetterStore,
  ConsumerOffsetStore,
  DomainEventJournal,
  ProjectionStore,
  RecoveryAttentionFactStore,
  TransactionPort,
} from "../../../packages/ports/src/index.js";
import { subtreeAttentionAggregate } from "../../../packages/projection-runtime/src/attention.js";
import { registerRealDaemonAttentionTest } from "../support/attention-materialization-daemon.js";
import {
  consumerId,
  executionId,
  firstFixture,
  makeApp,
  parentWorkspaceId,
  projectId,
  queryPublicAttention,
  queryPublicAttentionAndTree,
  readAttentionRows,
  readDeliverAttentionRows,
  readMaterializedAttentionView,
  readOffset,
  rebuildAttention,
  runAttentionPoll,
  runDeliverAttentionPoll,
  secondFixture,
  seedDeliverReplayFailure,
  seedFailureFactAndEvent,
  seedSourceOwner,
  upgradeHistoricalAttentionFixtureToSchema51,
  workId,
} from "../support/attention-materialization-helpers.js";
import {
  createFunctionalFixtureDirectory,
  removeFunctionalFixtureDirectory,
} from "../support/schema44-bootstrap.js";

describe("/P10 Attention materialization", () => {
  it.each([
    {
      field: "aggregate_ref",
      value: "ws_018f2b3c-4d5e-7abc-8def-0123456789ff",
    },
    {
      field: "correlation_ref",
      value: "act_018f2b3c-4d5e-7abc-8def-0123456789ff",
    },
    {
      field: "caused_by_command_id",
      value: "cmd_018f2b3c-4d5e-7abc-8def-0123456789ff",
    },
    {
      field: "caused_by_event_id",
      value: "evt_018f2b3c-4d5e-7abc-8def-0123456789ff",
    },
    { field: "actor", value: "user:forged" },
    { field: "occurred_at", value: "2026-10-10T00:00:00.000Z-mismatch" },
  ])(
    "fails closed when P9 event envelope field $field conflicts with its fact",
    async ({ field, value }) => {
      const program = Effect.gen(function* () {
        yield* runMigrations(V37_MIGRATIONS);
        yield* seedSourceOwner(firstFixture);
        const fact = yield* seedFailureFactAndEvent(firstFixture);
        const sql = yield* SqlClient;
        yield* sql.unsafe(
          `UPDATE domain_events SET ${field} = ? WHERE event_id = ?`,
          [value, fact.eventId],
        );
        const failed = yield* Effect.exit(runAttentionPoll());
        const queryFailure = yield* Effect.exit(
          readMaterializedAttentionView(),
        );
        const tx = yield* TransactionPort;
        const journal = yield* DomainEventJournal;
        const attentionRows = yield* AttentionProjectionStore;
        const sourceFacts = yield* RecoveryAttentionFactStore;
        const events = yield* tx.transact(journal.readAfter(projectId, 0, 10));
        const directApplyFailed = yield* Effect.exit(
          tx.transact(
            makeProjectAttentionProjectionStore(
              projectId,
              sourceFacts,
              attentionRows,
            ).apply(events),
          ),
        );
        return {
          failed,
          queryFailure,
          directApplyFailed,
          offset: yield* readOffset(),
          rows: yield* readAttentionRows(),
        };
      });

      const result = await Effect.runPromise(
        Effect.provide(program, makeApp()),
      );
      expect(Exit.isFailure(result.failed)).toBe(true);
      expect(Exit.isFailure(result.queryFailure)).toBe(true);
      if (Exit.isFailure(result.queryFailure)) {
        expect(Cause.squash(result.queryFailure.cause)).toMatchObject({
          _tag: "ProjectionIntegrityFailure",
          reasonCode: "SourceFactEventMismatch",
          executionId,
        });
      }
      expect(Exit.isFailure(result.directApplyFailed)).toBe(true);
      expect(result.offset).toBe(0);
      expect(result.rows).toEqual([]);
    },
  );

  it("quarantines an unsupported event version while typed P10 reads fail closed", async () => {
    const program = Effect.gen(function* () {
      yield* runMigrations(V37_MIGRATIONS);
      yield* seedSourceOwner(firstFixture);
      const fact = yield* seedFailureFactAndEvent(firstFixture);
      const sql = yield* SqlClient;
      yield* sql.unsafe(
        "UPDATE domain_events SET event_version = 2 WHERE event_id = ?",
        [fact.eventId],
      );

      const poll = yield* runAttentionPoll();
      const tx = yield* TransactionPort;
      const journal = yield* DomainEventJournal;
      const typedJournalRead = yield* Effect.exit(
        tx.transact(journal.readAfter(projectId, 0, 10)),
      );
      const publicAttentionRead = yield* Effect.exit(
        readMaterializedAttentionView(),
      );
      const deadLetters = yield* sql.unsafe<{ readonly reason: string }>(
        `SELECT reason FROM consumer_dead_letters
         WHERE consumer_id = ? AND project_id = ? AND sequence = 1`,
        [consumerId, projectId],
      );
      return {
        poll,
        typedJournalRead,
        publicAttentionRead,
        deadLetterReason: deadLetters[0]?.reason,
        offset: yield* readOffset(),
        rows: yield* readAttentionRows(),
      };
    });

    const result = await Effect.runPromise(Effect.provide(program, makeApp()));
    expect(result.poll).toMatchObject({
      fromSequence: 0,
      lastSequence: 1,
      applied: 0,
      quarantined: 1,
    });
    expect(result.deadLetterReason).toBe("unsupported eventVersion 2");
    expect(result.offset).toBe(1);
    expect(result.rows).toEqual([]);
    expect(Exit.isFailure(result.typedJournalRead)).toBe(true);
    if (Exit.isFailure(result.typedJournalRead)) {
      expect(Cause.squash(result.typedJournalRead.cause)).toMatchObject({
        _tag: "PersistenceCorruption",
        repository: "DomainEventJournal",
        operation: "read-event-version-pair",
      });
    }
    expect(Exit.isFailure(result.publicAttentionRead)).toBe(true);
    if (Exit.isFailure(result.publicAttentionRead)) {
      expect(Cause.squash(result.publicAttentionRead.cause)).toMatchObject({
        _tag: "ProjectionReadFailure",
        cause: {
          _tag: "PersistenceCorruption",
          repository: "DomainEventJournal",
          operation: "read-event-version-pair",
        },
      });
    }
  });

  it("rolls back the row and offset together when the projection apply aborts", async () => {
    const program = Effect.gen(function* () {
      yield* runMigrations(V37_MIGRATIONS);
      yield* seedSourceOwner(firstFixture);
      yield* seedFailureFactAndEvent(firstFixture);
      const tx = yield* TransactionPort;
      const journal = yield* DomainEventJournal;
      const offsets = yield* ConsumerOffsetStore;
      const deadLetters = yield* ConsumerDeadLetterStore;
      const attentionRows = yield* AttentionProjectionStore;
      const sourceFacts = yield* RecoveryAttentionFactStore;
      const p10Projection = makeProjectAttentionProjectionStore(
        projectId,
        sourceFacts,
        attentionRows,
      );
      const abortedProjection = {
        apply: (batch: Parameters<typeof p10Projection.apply>[0]) =>
          p10Projection.apply(batch).pipe(
            Effect.andThen(
              Effect.fail({
                _tag: "PersistenceCorruption" as const,
                repository: "ConsumerOffsetStore" as const,
                operation: "injected-abort",
                reason: "test abort after Attention row write",
              }),
            ),
          ),
        reset: p10Projection.reset,
      };
      const failed = yield* Effect.exit(
        pollOnce(consumerId, projectId, 10, {
          tx,
          journal,
          offsets,
          deadLetters,
          projection: abortedProjection,
          handlers: () => Effect.succeed([]),
        }),
      );
      const offsetAfterAbort = yield* readOffset();
      const rowsAfterAbort = yield* readAttentionRows();
      const sql = yield* SqlClient;
      const p1Markers = yield* sql.unsafe(
        "SELECT sequence FROM projection_state WHERE project_id = ?",
        [projectId],
      );
      yield* runAttentionPoll();
      return {
        failed,
        offsetAfterAbort,
        rowsAfterAbort,
        p1Markers,
        offsetAfterRetry: yield* readOffset(),
        rowsAfterRetry: yield* readAttentionRows(),
      };
    });

    const result = await Effect.runPromise(Effect.provide(program, makeApp()));
    expect(Exit.isFailure(result.failed)).toBe(true);
    expect(result.offsetAfterAbort).toBe(0);
    expect(result.rowsAfterAbort).toEqual([]);
    expect(result.p1Markers).toEqual([]);
    expect(result.offsetAfterRetry).toBe(1);
    expect(result.rowsAfterRetry).toHaveLength(1);
  });

  it("projects the real P9 fact/event once with its consumer offset", async () => {
    const program = Effect.gen(function* () {
      yield* runMigrations(V37_MIGRATIONS);
      yield* seedSourceOwner(firstFixture);
      const fact = yield* seedFailureFactAndEvent(firstFixture);
      const consumed = yield* runAttentionPoll();
      const tx = yield* TransactionPort;
      const offsets = yield* ConsumerOffsetStore;
      yield* tx.transact(offsets.advance(consumerId, projectId, 0));
      const replayed = yield* runAttentionPoll();
      return {
        fact,
        consumed,
        replayed,
        offset: yield* readOffset(),
        rows: yield* readAttentionRows(),
        viewRows: yield* readMaterializedAttentionView(),
      };
    });

    const { fact, consumed, replayed, offset, rows, viewRows } =
      await Effect.runPromise(Effect.provide(program, makeApp()));

    expect(consumed.lastSequence).toBe(1);
    expect(replayed.applied).toBe(1);
    expect(offset).toBe(1);
    expect(rows).toEqual([
      {
        projectId,
        dedupKey: fact.attentionFactId,
        source: "AssignWorkTargetBindingFailure",
        severity: "ActionRequired",
        targetWorkspaceId: parentWorkspaceId,
        summary:
          "A committed AssignWork could not be proven to match its exact target; recovery is paused.",
        failureCode: "MissingBinding",
        occurredAt: "2026-10-10T00:00:00.000Z",
        sourceEventId: fact.eventId,
        sourceFactId: fact.attentionFactId,
        sourceExecutionId: executionId,
      },
    ]);
    expect(viewRows).toEqual([
      {
        source: "AssignWorkTargetBindingFailure",
        severity: "ActionRequired",
        targetWorkspaceId: parentWorkspaceId,
        dedupKey: fact.attentionFactId,
        summary:
          "A committed AssignWork could not be proven to match its exact target; recovery is paused.",
        occurredAt: "2026-10-10T00:00:00.000Z",
        executionId,
      },
    ]);
    expect(Object.keys(viewRows[0] ?? {})).not.toContain("failureCode");
    expect(
      subtreeAttentionAggregate(viewRows, () => null).get(parentWorkspaceId),
    ).toEqual({ attention: 0, actionRequired: 1 });
  });

  it("makes Deliver replay failure ActionRequired and rebuilds from the retained P9 fact after event pruning", async () => {
    const directory = createFunctionalFixtureDirectory();
    const databaseFile = join(directory, "arbor.sqlite");
    try {
      const seedProgram = Effect.gen(function* () {
        yield* runMigrations(V37_MIGRATIONS);
        yield* seedSourceOwner(firstFixture);
        return yield* seedDeliverReplayFailure();
      });
      const fact = await Effect.runPromise(
        Effect.provide(seedProgram, makeApp(databaseFile)),
      );
      await upgradeHistoricalAttentionFixtureToSchema51(
        databaseFile,
        directory,
      );

      const program = Effect.gen(function* () {
        const poll = yield* runDeliverAttentionPoll();
        const firstRows = yield* readDeliverAttentionRows();
        const firstView = yield* readMaterializedAttentionView();
        const pending = yield* Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const facts = yield* RecoveryAttentionFactStore;
          return yield* tx.transact(
            facts.listPendingDeliverReplayAttention(projectId, 64),
          );
        });
        const sql = yield* SqlClient;
        const blockedHandoverRows = {
          messages: yield* sql.unsafe<{ readonly count: number }>(
            "SELECT COUNT(*) AS count FROM messages WHERE sender_workspace_id = ? OR recipient_workspace_id = ?",
            [parentWorkspaceId, parentWorkspaceId],
          ),
          inbox: yield* sql.unsafe<{ readonly count: number }>(
            "SELECT COUNT(*) AS count FROM inbox_entries WHERE workspace_id = ?",
            [parentWorkspaceId],
          ),
          messageSent: yield* sql.unsafe<{ readonly count: number }>(
            "SELECT COUNT(*) AS count FROM domain_events WHERE event_type = 'MessageSent' AND project_id = ?",
            [projectId],
          ),
        };
        return {
          fact,
          poll,
          firstRows,
          firstView,
          pending,
          blockedHandoverRows,
        };
      });

      const result = await Effect.runPromise(
        Effect.provide(program, makeApp(databaseFile)),
      );
      const publicBeforePrune = await queryPublicAttentionAndTree(databaseFile);
      const rebuildAfterPrune = Effect.gen(function* () {
        const sql = yield* SqlClient;
        // Simulate P1 journal pruning while preserving the P9 fact source.
        yield* sql.unsafe("DELETE FROM domain_events WHERE event_id = ?", [
          result.fact.eventId,
        ]);
        yield* sql.unsafe(
          "DELETE FROM deliver_replay_attention_rows WHERE attention_fact_id = ?",
          [result.fact.attentionFactId],
        );
        yield* rebuildAttention();
        return {
          rows: yield* readDeliverAttentionRows(),
          view: yield* readMaterializedAttentionView(),
        };
      });
      const rebuilt = await Effect.runPromise(
        Effect.provide(rebuildAfterPrune, makeApp(databaseFile)),
      );
      const publicAfterPrune = await queryPublicAttentionAndTree(databaseFile);
      const expectedAttention = {
        source: "DeliverReplayFailure",
        severity: "ActionRequired",
        targetWorkspaceId: parentWorkspaceId,
        dedupKey: result.fact.attentionFactId,
        summary:
          "A Deliver handover could not be reconciled with its exact Message and MessageSent facts; execution recovery is paused.",
        occurredAt: "2026-10-10T00:00:00.000Z",
        failureCode: "LegacyMessageMissingEvent",
        executionId,
      };
      const expectedPublicAttention = {
        source: "DeliverReplayFailure",
        severity: "ActionRequired",
        targetWorkspaceId: parentWorkspaceId,
        dedupKey: result.fact.attentionFactId,
        summaryRef:
          "A Deliver handover could not be reconciled with its exact Message and MessageSent facts; execution recovery is paused.",
        occurredAt: "2026-10-10T00:00:00.000Z",
        failureCode: "LegacyMessageMissingEvent",
        executionId,
      };

      expect(result.poll.lastSequence).toBe(1);
      expect(result.firstRows).toHaveLength(1);
      expect(result.pending).toEqual([]);
      expect(result.firstView).toEqual([expectedAttention]);
      expect(result.blockedHandoverRows).toEqual({
        messages: [{ count: 0 }],
        inbox: [{ count: 0 }],
        messageSent: [{ count: 0 }],
      });
      expect(result.firstView).toEqual([expectedAttention]);
      expect(publicBeforePrune.firstAttention).toEqual([
        expect.objectContaining({
          source: "DeliverReplayFailure",
          dedupKey: result.fact.attentionFactId,
        }),
      ]);
      expect(publicBeforePrune.treeRoot?.subtreeAttention).toEqual({
        attention: 0,
        actionRequired: 1,
      });
      expect(rebuilt.rows).toHaveLength(1);
      expect(rebuilt.rows[0]?.dedupKey).toBe(result.fact.attentionFactId);
      expect(rebuilt.view).toEqual([expectedAttention]);
      expect(publicAfterPrune.firstAttention).toEqual([
        expectedPublicAttention,
      ]);
      expect(publicAfterPrune.treeRoot?.subtreeAttention).toEqual({
        attention: 0,
        actionRequired: 1,
      });
      expect(JSON.stringify(rebuilt.view)).not.toContain(result.fact.messageId);
      expect(JSON.stringify(rebuilt.view)).not.toContain(result.fact.eventId);
    } finally {
      removeFunctionalFixtureDirectory(directory);
    }
  });

  it("keeps stale materialized sources out across WorkSteered lag, rebuild, and SQLite reopen", async () => {
    const directory = createFunctionalFixtureDirectory();
    const databaseFile = join(directory, "arbor.sqlite");
    try {
      const seedProgram = Effect.gen(function* () {
        yield* runMigrations(V37_MIGRATIONS);
        yield* seedSourceOwner(firstFixture);
        yield* seedFailureFactAndEvent(firstFixture);
        yield* seedDeliverReplayFailure();
      });
      await Effect.runPromise(
        Effect.provide(seedProgram, makeApp(databaseFile)),
      );
      await upgradeHistoricalAttentionFixtureToSchema51(
        databaseFile,
        directory,
      );

      const program = Effect.gen(function* () {
        yield* runDeliverAttentionPoll();
        const before = yield* readMaterializedAttentionView();
        const tx = yield* TransactionPort;
        const sql = yield* SqlClient;
        const journal = yield* DomainEventJournal;
        yield* sql.unsafe("UPDATE works SET revision = 1 WHERE work_id = ?", [
          workId,
        ]);
        const afterSteerBeforeCatchup = yield* readMaterializedAttentionView();
        yield* tx.transact(
          journal.append([
            {
              projectId,
              eventType: "WorkSteered",
              eventVersion: 1,
              occurredAt: "2026-10-11T00:00:00.000Z",
              aggregateRef: workId,
              actor: "user:test" as never,
              payload: {
                _tag: "WorkSteered",
                workId,
                fromRevision: 0,
                toRevision: 1,
                severity: "Normal",
              },
            },
          ]),
        );
        yield* runDeliverAttentionPoll();
        const rowsAfterCatchup = yield* readAttentionRows();
        const deliverRowsAfterCatchup = yield* readDeliverAttentionRows();
        const retainedSources = yield* sql.unsafe<{
          readonly assign_count: number;
          readonly deliver_count: number;
        }>(
          `SELECT
             (SELECT COUNT(*) FROM assign_work_binding_attention_facts WHERE project_id = ?) AS assign_count,
             (SELECT COUNT(*) FROM deliver_replay_attention_facts WHERE project_id = ?) AS deliver_count`,
          [projectId, projectId],
        );
        yield* rebuildAttention();
        return {
          before,
          afterSteerBeforeCatchup,
          rowsAfterCatchup,
          deliverRowsAfterCatchup,
          retainedSources: retainedSources[0],
          rowsAfterRebuild: yield* readAttentionRows(),
          deliverRowsAfterRebuild: yield* readDeliverAttentionRows(),
        };
      });
      const result = await Effect.runPromise(
        Effect.provide(program, makeApp(databaseFile)),
      );
      expect(result.before.map((row) => row.source)).toEqual([
        "AssignWorkTargetBindingFailure",
        "DeliverReplayFailure",
      ]);
      expect(result.afterSteerBeforeCatchup).toEqual([]);
      expect(result.rowsAfterCatchup).toEqual([]);
      expect(result.deliverRowsAfterCatchup).toEqual([]);
      expect(result.retainedSources).toEqual({
        assign_count: 1,
        deliver_count: 1,
      });
      expect(result.rowsAfterRebuild).toEqual([]);
      expect(result.deliverRowsAfterRebuild).toEqual([]);

      const afterReopen = await queryPublicAttention(databaseFile);
      expect(afterReopen.rows).toEqual([]);
    } finally {
      removeFunctionalFixtureDirectory(directory);
    }
  });

  it("rebuilds the fact-backed row without clearing another project's rows", async () => {
    const directory = createFunctionalFixtureDirectory();
    const databaseFile = join(directory, "arbor.sqlite");
    try {
      const seedProgram = Effect.gen(function* () {
        yield* runMigrations(V37_MIGRATIONS);
        yield* seedSourceOwner(firstFixture);
        yield* seedSourceOwner(secondFixture);
        yield* seedFailureFactAndEvent(firstFixture);
        yield* seedFailureFactAndEvent(secondFixture);
      });
      await Effect.runPromise(
        Effect.provide(seedProgram, makeApp(databaseFile)),
      );
      await upgradeHistoricalAttentionFixtureToSchema51(
        databaseFile,
        directory,
      );

      const program = Effect.gen(function* () {
        yield* runAttentionPoll(firstFixture.projectId);
        yield* runAttentionPoll(secondFixture.projectId);
        const incremental = yield* readAttentionRows();
        const otherProjectBeforeRebuild = yield* readAttentionRows(
          secondFixture.projectId,
        );
        const tx = yield* TransactionPort;
        const journal = yield* DomainEventJournal;
        const genericProjection = yield* ProjectionStore;
        const secondProjectEvents = yield* tx.transact(
          journal.readAfter(secondFixture.projectId, 0, 10),
        );
        yield* tx.transact(genericProjection.apply(secondProjectEvents));
        yield* rebuildAttention(firstFixture.projectId);
        const sql = yield* SqlClient;
        return {
          offset: yield* readOffset(firstFixture.projectId),
          otherProjectOffset: yield* readOffset(secondFixture.projectId),
          incremental,
          rebuilt: yield* readAttentionRows(),
          otherProjectBeforeRebuild,
          otherProjectAfterRebuild: yield* readAttentionRows(
            secondFixture.projectId,
          ),
          otherProjectP1Markers: yield* sql.unsafe(
            "SELECT sequence FROM projection_state WHERE project_id = ? ORDER BY sequence",
            [secondFixture.projectId],
          ),
        };
      });

      const {
        offset,
        otherProjectOffset,
        incremental,
        rebuilt,
        otherProjectBeforeRebuild,
        otherProjectAfterRebuild,
        otherProjectP1Markers,
      } = await Effect.runPromise(
        Effect.provide(program, makeApp(databaseFile)),
      );
      expect(offset).toBe(1);
      expect(otherProjectOffset).toBe(1);
      expect(rebuilt).toEqual(incremental);
      expect(rebuilt).toHaveLength(1);
      expect(otherProjectAfterRebuild).toEqual(otherProjectBeforeRebuild);
      expect(otherProjectAfterRebuild).toHaveLength(1);
      expect(otherProjectP1Markers).toHaveLength(1);
    } finally {
      removeFunctionalFixtureDirectory(directory);
    }
  });

  it("retains the exact projected row and offset after a database close/reopen", async () => {
    const directory = mkdtempSync(join(tmpdir(), "arbor-p10-attention-"));
    const filename = join(directory, "attention.sqlite");
    try {
      const firstProcess = Effect.gen(function* () {
        yield* runMigrations(V37_MIGRATIONS);
        yield* seedSourceOwner(firstFixture);
        yield* seedFailureFactAndEvent(firstFixture);
        yield* runAttentionPoll();
      });
      await Effect.runPromise(
        Effect.scoped(Effect.provide(firstProcess, makeApp(filename))),
      );

      const reopened = Effect.gen(function* () {
        return {
          offset: yield* readOffset(),
          rows: yield* readAttentionRows(),
        };
      });
      const state = await Effect.runPromise(
        Effect.scoped(Effect.provide(reopened, makeApp(filename))),
      );
      expect(state.offset).toBe(1);
      expect(state.rows).toHaveLength(1);
      expect(state.rows[0]?.dedupKey).toMatch(/^att_[0-9a-f]{64}$/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  registerRealDaemonAttentionTest();
});
