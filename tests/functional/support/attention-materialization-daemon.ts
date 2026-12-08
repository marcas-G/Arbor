import type { spawn } from "node:child_process";
import { join } from "node:path";
import { Effect } from "effect";
import { expect, it } from "vitest";
import {
  runMigrations,
  V37_MIGRATIONS,
} from "../../../adapters/persistence-sqlite/src/index.js";
import {
  DomainEventJournal,
  ProjectionStore,
  TransactionPort,
} from "../../../packages/ports/src/index.js";
import {
  firstFixture,
  inspectFileProjectionState,
  killDaemonChild,
  makeApp,
  queryPublicAttentionAndTree,
  rebuildAttention,
  runAttentionPoll,
  secondFixture,
  seedFailureFactAndEvent,
  seedSourceOwner,
  startDaemonChildUntilMarker,
  upgradeHistoricalAttentionFixtureToSchema51,
} from "./attention-materialization-helpers.js";
import {
  createFunctionalFixtureDirectory,
  removeFunctionalFixtureDirectory,
} from "./schema44-bootstrap.js";

export const registerRealDaemonAttentionTest = (): void => {
  it("real daemon discovers projects, survives pre/post-commit kills, and rebuilds to the same public Attention/Tree view", async () => {
    const directory = createFunctionalFixtureDirectory();
    const databaseFile = join(directory, "daemon.sqlite");
    let runningChild: ReturnType<typeof spawn> | undefined;
    try {
      const seed = Effect.gen(function* () {
        yield* runMigrations(V37_MIGRATIONS);
        yield* seedSourceOwner(firstFixture);
        yield* seedSourceOwner(secondFixture);
        const firstFact = yield* seedFailureFactAndEvent(firstFixture);
        const secondFact = yield* seedFailureFactAndEvent(secondFixture);
        return { firstFact, secondFact };
      });
      const seeded = await Effect.runPromise(
        Effect.scoped(Effect.provide(seed, makeApp(databaseFile))),
      );
      await upgradeHistoricalAttentionFixtureToSchema51(
        databaseFile,
        directory,
      );

      const prime = Effect.gen(function* () {
        // Prime only Project B through P10, and put a P1 marker there. The
        // real daemon must later discover B's second pending event from the
        // Open-project scan while configured only for Project A.
        yield* runAttentionPoll(secondFixture.projectId);
        const secondPendingFact = yield* seedFailureFactAndEvent(
          secondFixture,
          `${secondFixture.logicalActionId}:pending`,
        );
        const tx = yield* TransactionPort;
        const journal = yield* DomainEventJournal;
        const p1Projection = yield* ProjectionStore;
        const secondEvents = yield* tx.transact(
          journal.readAfter(secondFixture.projectId, 0, 1),
        );
        yield* tx.transact(p1Projection.apply(secondEvents));
        return { ...seeded, secondPendingFact };
      });
      const facts = await Effect.runPromise(
        Effect.scoped(Effect.provide(prime, makeApp(databaseFile))),
      );

      const beforeCommitMarker = join(directory, "before-commit.marker");
      const beforeCommit = await startDaemonChildUntilMarker(
        databaseFile,
        String(firstFixture.projectId),
        "hold-before-commit",
        beforeCommitMarker,
      );
      runningChild = beforeCommit.child;
      expect(beforeCommit.marker).toBe(facts.firstFact.attentionFactId);
      await killDaemonChild(runningChild);
      runningChild = undefined;

      const afterPreCommitKill = await inspectFileProjectionState(databaseFile);
      expect(afterPreCommitKill.firstOffset).toBe(0);
      expect(afterPreCommitKill.firstRows).toEqual([]);
      expect(afterPreCommitKill.secondOffset).toBe(1);
      expect(afterPreCommitKill.secondRows).toHaveLength(1);
      // ProductionDaemonServiceLive runs "dynamic-project-consumers" across open
      // projects (applying Project B's seq 2 P1 marker) before V10_ATTENTION_CONSUMER_ID
      // runs runAttentionPollOnce and holds on Project A's P10 pre-commit probe.
      expect(afterPreCommitKill.secondProjectP1Markers).toEqual([
        { sequence: 1 },
        { sequence: 2 },
      ]);

      const afterCommitMarker = join(directory, "after-commit.marker");
      const afterCommit = await startDaemonChildUntilMarker(
        databaseFile,
        String(firstFixture.projectId),
        "hold-after-poll",
        afterCommitMarker,
      );
      runningChild = afterCommit.child;
      expect(afterCommit.marker).toBe("poll-committed");
      await killDaemonChild(runningChild);
      runningChild = undefined;

      const afterPostCommitKill =
        await inspectFileProjectionState(databaseFile);
      expect(afterPostCommitKill.firstOffset).toBe(1);
      expect(afterPostCommitKill.firstRows).toHaveLength(1);
      expect(afterPostCommitKill.firstRows[0]?.dedupKey).toBe(
        facts.firstFact.attentionFactId,
      );
      expect(afterPostCommitKill.secondOffset).toBe(2);
      expect(afterPostCommitKill.secondRows.map((row) => row.dedupKey)).toEqual(
        expect.arrayContaining([
          facts.secondFact.attentionFactId,
          facts.secondPendingFact.attentionFactId,
        ]),
      );
      expect(afterPostCommitKill.secondRows).toHaveLength(2);
      expect(afterPostCommitKill.secondProjectP1Markers).toHaveLength(2);

      const restartMarker = join(directory, "restart.marker");
      const restart = await startDaemonChildUntilMarker(
        databaseFile,
        String(firstFixture.projectId),
        "hold-after-poll",
        restartMarker,
      );
      runningChild = restart.child;
      expect(restart.marker).toBe("poll-committed");
      await killDaemonChild(runningChild);
      runningChild = undefined;

      const afterRestart = await inspectFileProjectionState(databaseFile);
      expect(afterRestart.firstOffset).toBe(1);
      expect(afterRestart.firstRows).toHaveLength(1);
      expect(afterRestart.secondOffset).toBe(2);
      expect(afterRestart.secondRows).toHaveLength(2);
      expect(afterRestart.secondProjectP1Markers).toHaveLength(2);
      const beforeRebuildView = await queryPublicAttentionAndTree(databaseFile);

      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            rebuildAttention(firstFixture.projectId),
            makeApp(databaseFile),
          ),
        ),
      );

      const afterRebuild = await inspectFileProjectionState(databaseFile);
      const afterRebuildView = await queryPublicAttentionAndTree(databaseFile);
      expect(afterRebuild.firstOffset).toBe(1);
      expect(afterRebuild.firstRows).toHaveLength(1);
      expect(afterRebuild.secondOffset).toBe(2);
      expect(afterRebuild.secondRows).toHaveLength(2);
      expect(afterRebuild.secondProjectP1Markers).toEqual(
        afterRestart.secondProjectP1Markers,
      );
      expect(afterRebuildView).toEqual(beforeRebuildView);
      expect(afterRebuildView.firstAttention).toHaveLength(1);
      expect(afterRebuildView.firstAttention[0]?.dedupKey).toBe(
        facts.firstFact.attentionFactId,
      );
      expect(afterRebuildView.secondAttention).toHaveLength(2);
      expect(afterRebuildView.treeRoot?.subtreeAttention).toEqual({
        attention: 0,
        actionRequired: 1,
      });
    } finally {
      if (runningChild !== undefined) await killDaemonChild(runningChild);
      removeFunctionalFixtureDirectory(directory);
    }
  }, 240_000);
};
