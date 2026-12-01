import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  awaitProcessProbe,
  captureLeaseOwnerProcessAnchor,
  deliverAndHoldCommittedReceipt,
  deliverChild,
  expectedDeliverMessageId,
  expireLeaseForQualification,
  findDeliverReplayFact,
  prepareContradictoryCommittedReceipt,
  publicDeliverReplayRows,
  readDeliverSnapshot,
  releaseDeliverGate,
  restartDeliverNormally,
  seedDeliverableWaitingForDelivery,
  startRecoveryDaemon,
} from "./deliver-process-fixture.js";
import { waitForPublic } from "./public-client.js";

export const registerDeliverMessageCrashObservationTests = (): void => {
  it("converges an exact Committed receipt when its Inbox row was consumed or cleaned up", async () => {
    const marker = `P37-L6-INBOX-ABSENT-${crypto.randomUUID().slice(0, 8)}`;
    const prepared = await deliverAndHoldCommittedReceipt(marker);
    const before = readDeliverSnapshot(prepared.fixture.databaseFile);
    expect(before.deliverMessageReceipts).toHaveLength(1);
    expect(before.messages).toHaveLength(1);
    expect(before.messageEvents).toHaveLength(1);
    expect(before.inbox).toHaveLength(1);
    const leaseOwnerController = {
      crash: prepared.fixture.crash,
      snapshot: prepared.fixture.daemonProcessSnapshot,
    };
    const leaseOwnerAnchor = captureLeaseOwnerProcessAnchor({
      executionId: prepared.action.execution_id,
      probes: prepared.probes,
      daemon: leaseOwnerController,
    });
    await leaseOwnerController.crash();
    const inboxDb = new DatabaseSync(prepared.fixture.databaseFile);
    try {
      const deleted = inboxDb
        .prepare("DELETE FROM inbox_entries WHERE entry_key = ?")
        .run(`msg:${prepared.message.message_id}`);
      expect(Number(deleted.changes)).toBe(1);
    } finally {
      inboxDb.close();
    }
    await expireLeaseForQualification({
      databaseFile: prepared.fixture.databaseFile,
      executionId: prepared.action.execution_id,
      daemon: leaseOwnerController,
      ownerAnchor: leaseOwnerAnchor,
      probes: prepared.probes,
      daemonErrors: prepared.fixture.daemonErrors,
    });
    const recovery = await startRecoveryDaemon(
      prepared.fixture,
      "new",
      prepared.probes,
    );
    const converged = await waitForPublic(
      async () => readDeliverSnapshot(prepared.fixture.databaseFile),
      (snapshot) =>
        snapshot.actions.some(
          (action) =>
            (action as { logical_action_id: string }).logical_action_id ===
              prepared.action.logical_action_id &&
            (action as { state: string }).state === "Applied",
        ),
      60_000,
    );
    expect(converged.deliverMessageReceipts).toHaveLength(1);
    expect(
      (
        converged.deliverMessageReceipts[0] as {
          command_id: string;
        }
      ).command_id,
    ).toBe(prepared.receipt.command_id);
    expect((converged.messages[0] as { message_id: string }).message_id).toBe(
      prepared.message.message_id,
    );
    expect(converged.messageEvents).toHaveLength(1);
    expect(converged.inbox).toHaveLength(0);
    expect(converged.facts).toHaveLength(0);
    expect(converged.replayEvents).toHaveLength(0);
    const applied = converged.actions[0] as {
      execution_id: string;
      provider_turn_id: string;
      logical_action_id: string;
      observation_source_ref: string;
    };
    expect(applied.execution_id).toBe(prepared.action.execution_id);
    expect(applied.provider_turn_id).toBe(prepared.action.provider_turn_id);
    expect(applied.logical_action_id).toBe(prepared.action.logical_action_id);
    expect(
      converged.observations.filter(
        (row) =>
          (row as { source_ref: string }).source_ref ===
          applied.observation_source_ref,
      ),
    ).toHaveLength(1);
    expect(prepared.deliverDecisionCalls).toBe(1);
    expect(recovery.daemonErrors).toEqual([]);
    await recovery.crash();
  }, 240_000);
  it.each(["after"] as ReadonlyArray<"before" | "after">)(
    "kills %s the P9 DeliverReplay event/fact/outbox commit and retains one public Attention after restart",
    async (crashSide) => {
      const marker = `P37-L6-P9-${crashSide}-${crypto.randomUUID().slice(0, 8)}`;
      const prepared = await prepareContradictoryCommittedReceipt(marker);
      const recovery = await startRecoveryDaemon(
        prepared.fixture,
        "new",
        prepared.probes,
        crashSide === "before"
          ? "BeforeDeliverReplayAttentionCommit"
          : "AfterDeliverReplayAttentionCommit,P10AfterAttentionRowWriteBeforeConsumerCommit",
      );
      const boundary =
        crashSide === "before"
          ? "BeforeDeliverReplayAttentionCommit"
          : "AfterDeliverReplayAttentionCommit";
      const p9Probe = await awaitProcessProbe(
        prepared.probes,
        (probe) => probe.role === "new" && probe.boundary === boundary,
      );
      expect(p9Probe?.logicalActionId).toBe(prepared.action.logical_action_id);
      expect(p9Probe?.messageId).toBe(prepared.message.message_id);
      let atBoundary = readDeliverSnapshot(prepared.fixture.databaseFile);
      let attentionFactId = findDeliverReplayFact(
        atBoundary,
        prepared.action.logical_action_id,
        prepared.message.message_id,
      )?.attention_fact_id;
      if (crashSide === "before") {
        expect(atBoundary.facts).toHaveLength(0);
        expect(atBoundary.replayEvents).toHaveLength(0);
        expect(atBoundary.pendingFacts).toHaveLength(0);
      } else {
        expect(attentionFactId).toBeDefined();
        expect(atBoundary.facts).toHaveLength(1);
        expect(atBoundary.replayEvents).toHaveLength(1);
        expect(atBoundary.pendingFacts).toHaveLength(1);
        expect(atBoundary.markers).toHaveLength(0);
        releaseDeliverGate(
          prepared.fixture,
          "new",
          "boundary-AfterDeliverReplayAttentionCommit",
        );
        await awaitProcessProbe(
          prepared.probes,
          (probe) =>
            probe.role === "new" &&
            probe.boundary ===
              "P10AfterAttentionRowWriteBeforeConsumerCommit" &&
            probe.attentionFactId === attentionFactId,
        );
        atBoundary = readDeliverSnapshot(prepared.fixture.databaseFile);
        expect(atBoundary.facts).toHaveLength(1);
        expect(atBoundary.replayEvents).toHaveLength(1);
        expect(atBoundary.pendingFacts).toHaveLength(1);
        expect(atBoundary.markers).toHaveLength(0);
      }
      const expiredOwnerDaemon = {
        crash: recovery.crash,
        snapshot: recovery.daemonProcessSnapshot,
      };
      const p9OwnerAnchor =
        p9Probe?.executionId === undefined
          ? undefined
          : captureLeaseOwnerProcessAnchor({
              executionId: p9Probe.executionId,
              probes: prepared.probes,
              daemon: expiredOwnerDaemon,
            });
      await expiredOwnerDaemon.crash();
      if (p9Probe?.executionId !== undefined) {
        if (p9OwnerAnchor === undefined) {
          throw new Error("P37 P9 owner anchor was not captured before exit");
        }
        await expireLeaseForQualification({
          databaseFile: prepared.fixture.databaseFile,
          executionId: p9Probe.executionId,
          daemon: expiredOwnerDaemon,
          ownerAnchor: p9OwnerAnchor,
          probes: prepared.probes,
          daemonErrors: recovery.daemonErrors,
        });
      }
      await restartDeliverNormally(prepared.fixture);
      const finalWithFact = await waitForPublic(
        async () => readDeliverSnapshot(prepared.fixture.databaseFile),
        (snapshot) =>
          findDeliverReplayFact(
            snapshot,
            prepared.action.logical_action_id,
            prepared.message.message_id,
          ) !== undefined,
        60_000,
      );
      attentionFactId = findDeliverReplayFact(
        finalWithFact,
        prepared.action.logical_action_id,
        prepared.message.message_id,
      )?.attention_fact_id;
      expect(attentionFactId).toBeDefined();
      const attentionRows = await waitForPublic(
        () =>
          publicDeliverReplayRows(prepared.client, prepared.project.projectId),
        (rows) => rows.some((row) => row.dedupKey === attentionFactId),
        60_000,
      );
      const exactRows = attentionRows.filter(
        (row) => row.dedupKey === attentionFactId,
      );
      expect(exactRows).toHaveLength(1);
      expect(exactRows[0]).toMatchObject({
        source: "DeliverReplayFailure",
        severity: "ActionRequired",
        targetWorkspaceId: prepared.producer.workspaceId,
        dedupKey: attentionFactId,
        summaryRef:
          "A Deliver handover could not be reconciled with its exact Message and MessageSent facts; execution recovery is paused.",
      });
      const final = readDeliverSnapshot(prepared.fixture.databaseFile);
      expect(final.facts).toHaveLength(1);
      expect(final.replayEvents).toHaveLength(1);
      expect(final.messages).toHaveLength(1);
      expect(final.messageEvents).toHaveLength(1);
      expect(final.inbox).toHaveLength(1);
      expect(final.actions).toHaveLength(1);
      expect((final.actions[0] as { state: string }).state).not.toBe("Applied");
      expect(prepared.deliverDecisionCalls).toBe(1);
    },
    240_000,
  );
  it("does not accept a gen0 direct-write Observation in gen1; an existing fact still blocks after Inbox deletion", async () => {
    const marker = `P37-L6-LEGACY-GEN0-${crypto.randomUUID().slice(0, 8)}`;
    const seed = await seedDeliverableWaitingForDelivery(marker);
    seed.armDeliver();
    await seed.fixture.crash();
    await seed.fixture.restart({
      entry: deliverChild,
      daemonEnvironment: {
        ARBOR_P37_ROLE: "old",
        ARBOR_P37_PAUSE_ROLE: "old",
        ARBOR_P37_PAUSE_BOUNDARY: "AH7AfterActionIntentCommit",
        ARBOR_P37_GATE_ACTION_KIND: "deliver",
        ARBOR_P37_LEGACY_DIRECT_ROLE: "old",
        ARBOR_P37_LEGACY_DELIVERABLE_ID: String(
          seed.deliverable.deliverable_id,
        ),
        ARBOR_P37_LEGACY_SUMMARY: `Delivered ${marker}`,
      },
    });
    await seed.client.command(seed.project.projectId, "SteerWork", {
      workId: seed.seededWork.workId,
      workspaceId: seed.producer.workspaceId,
      expectedWorkRevision: seed.seededWork.revision,
      steer: {
        severity: "Normal",
        guidance: `Resume the measured Deliver action ${marker}.`,
      },
      provenance: { source: "HumanInput" },
    });
    const oldAction = await awaitProcessProbe(
      seed.probes,
      (probe) =>
        probe.role === "old" &&
        probe.boundary === "P37LegacyDirectObservationReturned" &&
        probe.actionKind === "deliver",
    );
    if (
      oldAction?.executionId === undefined ||
      oldAction.providerTurnId === undefined ||
      oldAction.logicalActionId === undefined ||
      oldAction.callRef === undefined ||
      oldAction.legacyObservationText === undefined
    ) {
      throw new Error("P37 gen0 direct-write action identity is incomplete");
    }
    expect(oldAction.legacyObservationText).toContain(
      `DeliverableDelivered(${seed.deliverable.deliverable_id}, `,
    );
    const executionId = oldAction.executionId;
    const providerTurnId = oldAction.providerTurnId;
    const logicalActionId = oldAction.logicalActionId;
    const directWrite = readDeliverSnapshot(seed.fixture.databaseFile);
    expect(directWrite.deliverMessageReceipts).toHaveLength(0);
    expect(directWrite.messages).toHaveLength(1);
    expect(directWrite.messageEvents).toHaveLength(1);
    expect(directWrite.inbox).toHaveLength(1);
    expect(directWrite.actions).toHaveLength(1);
    expect((directWrite.actions[0] as { state: string }).state).not.toBe(
      "Applied",
    );
    const initialOwnerController = {
      crash: seed.fixture.crash,
      snapshot: seed.fixture.daemonProcessSnapshot,
    };
    const initialOwnerAnchor = captureLeaseOwnerProcessAnchor({
      executionId,
      probes: seed.probes,
      daemon: initialOwnerController,
    });
    await initialOwnerController.crash();
    await expireLeaseForQualification({
      databaseFile: seed.fixture.databaseFile,
      executionId,
      daemon: initialOwnerController,
      ownerAnchor: initialOwnerAnchor,
      probes: seed.probes,
      daemonErrors: seed.fixture.daemonErrors,
    });

    const recovery = await startRecoveryDaemon(
      seed.fixture,
      "new",
      seed.probes,
      "AfterDeliverReplayAttentionCommit,P10AfterAttentionRowWriteBeforeConsumerCommit",
    );
    const failure = await awaitProcessProbe(
      seed.probes,
      (probe) =>
        probe.role === "new" &&
        probe.boundary === "AfterDeliverReplayAttentionCommit" &&
        probe.logicalActionId === logicalActionId,
    );
    expect(failure?.failureCode).toBe("PriorReceiptEffectConflict");
    expect(failure?.messageId).toBe(expectedDeliverMessageId(providerTurnId));
    const p9FactSnapshot = readDeliverSnapshot(seed.fixture.databaseFile);
    const p9Fact = findDeliverReplayFact(
      p9FactSnapshot,
      logicalActionId,
      expectedDeliverMessageId(providerTurnId),
    );
    if (p9Fact === undefined) {
      throw new Error("P37 P9 post-commit probe has no committed fact row");
    }
    releaseDeliverGate(
      seed.fixture,
      "new",
      "boundary-AfterDeliverReplayAttentionCommit",
    );
    await awaitProcessProbe(
      seed.probes,
      (probe) =>
        probe.role === "new" &&
        probe.boundary === "P10AfterAttentionRowWriteBeforeConsumerCommit" &&
        probe.attentionFactId === p9Fact.attention_fact_id,
    );
    const failureCommitted = readDeliverSnapshot(seed.fixture.databaseFile);
    expect(failureCommitted.facts).toHaveLength(1);
    expect(failureCommitted.replayEvents).toHaveLength(1);
    expect(failureCommitted.deliverMessageReceipts).toHaveLength(0);
    expect(failureCommitted.messages).toHaveLength(1);
    expect(failureCommitted.messageEvents).toHaveLength(1);
    expect(failureCommitted.pendingFacts).toHaveLength(1);
    expect(failureCommitted.markers).toHaveLength(0);
    const recoveryOwnerController = {
      crash: recovery.crash,
      snapshot: recovery.daemonProcessSnapshot,
    };
    const recoveryOwnerAnchor = captureLeaseOwnerProcessAnchor({
      executionId,
      probes: seed.probes,
      daemon: recoveryOwnerController,
    });
    await recoveryOwnerController.crash();

    const inboxDb = new DatabaseSync(seed.fixture.databaseFile);
    try {
      const deleted = inboxDb
        .prepare("DELETE FROM inbox_entries WHERE entry_key = ?")
        .run(`msg:${expectedDeliverMessageId(providerTurnId)}`);
      expect(Number(deleted.changes)).toBe(1);
    } finally {
      inboxDb.close();
    }
    await expireLeaseForQualification({
      databaseFile: seed.fixture.databaseFile,
      executionId,
      daemon: recoveryOwnerController,
      ownerAnchor: recoveryOwnerAnchor,
      probes: seed.probes,
      daemonErrors: recovery.daemonErrors,
    });
    await restartDeliverNormally(seed.fixture);
    const finalWithFact = await waitForPublic(
      async () => readDeliverSnapshot(seed.fixture.databaseFile),
      (snapshot) =>
        findDeliverReplayFact(
          snapshot,
          logicalActionId,
          expectedDeliverMessageId(providerTurnId),
        ) !== undefined,
      60_000,
    );
    const stableFactId = findDeliverReplayFact(
      finalWithFact,
      logicalActionId,
      expectedDeliverMessageId(providerTurnId),
    )?.attention_fact_id;
    expect(stableFactId).toBe(p9Fact.attention_fact_id);
    const attentionRows = await waitForPublic(
      () => publicDeliverReplayRows(seed.client, seed.project.projectId),
      (rows) => rows.length === 1 && rows[0]?.dedupKey === stableFactId,
      60_000,
    );
    expect(attentionRows).toHaveLength(1);
    expect(attentionRows[0]).toMatchObject({
      severity: "ActionRequired",
      dedupKey: stableFactId,
    });
    const final = readDeliverSnapshot(seed.fixture.databaseFile);
    expect(final.facts).toHaveLength(1);
    expect(final.replayEvents).toHaveLength(1);
    expect(final.messages).toHaveLength(1);
    expect(final.messageEvents).toHaveLength(1);
    expect(final.inbox).toHaveLength(0);
    expect(final.deliverMessageReceipts).toHaveLength(0);
    expect((final.actions[0] as { state: string }).state).not.toBe("Applied");
    expect(seed.deliverDecisionCalls).toBe(1);
  }, 240_000);
  it.each(["before"] as ReadonlyArray<"before" | "after">)(
    "kills %s the P10 DeliverReplay marker/ACK/offset commit and keeps one public row",
    async (crashSide) => {
      const marker = `P37-L6-P10-${crashSide}-${crypto.randomUUID().slice(0, 8)}`;
      const prepared = await prepareContradictoryCommittedReceipt(marker);
      const before = readDeliverSnapshot(prepared.fixture.databaseFile);
      const initialOffset = Number(
        (
          before.attentionOffsets.find(
            (row) =>
              (row as { project_id: string }).project_id ===
              prepared.project.projectId,
          ) as { last_sequence?: number } | undefined
        )?.last_sequence ?? 0,
      );
      const boundary =
        crashSide === "before"
          ? "P10AfterAttentionRowWriteBeforeConsumerCommit"
          : "P10AfterDeliverAttentionConsumerCommit";
      const recovery = await startRecoveryDaemon(
        prepared.fixture,
        "new",
        prepared.probes,
        boundary,
      );
      const projectionProbe = await awaitProcessProbe(
        prepared.probes,
        (probe) =>
          probe.role === "new" &&
          probe.boundary === boundary &&
          probe.projectId === prepared.project.projectId,
      );
      expect(projectionProbe?.attentionFactId).toBeTruthy();
      const atBoundary = readDeliverSnapshot(prepared.fixture.databaseFile);
      const projectOffset = atBoundary.attentionOffsets.find(
        (row) =>
          (row as { project_id: string }).project_id ===
          prepared.project.projectId,
      ) as { last_sequence?: number } | undefined;
      const offsetAtPreCommit = Number(projectOffset?.last_sequence ?? 0);
      expect(offsetAtPreCommit).toBeGreaterThanOrEqual(initialOffset);
      if (crashSide === "before") {
        expect(
          atBoundary.markers.filter(
            (row) =>
              (row as { attention_fact_id: string }).attention_fact_id ===
              projectionProbe?.attentionFactId,
          ),
        ).toHaveLength(0);
        expect(
          atBoundary.pendingFacts.filter(
            (row) =>
              (row as { attention_fact_id: string }).attention_fact_id ===
              projectionProbe?.attentionFactId,
          ),
        ).toHaveLength(1);
      } else {
        expect(
          atBoundary.markers.filter(
            (row) =>
              (row as { attention_fact_id: string }).attention_fact_id ===
              projectionProbe?.attentionFactId,
          ),
        ).toHaveLength(1);
        expect(
          atBoundary.pendingFacts.filter(
            (row) =>
              (row as { attention_fact_id: string }).attention_fact_id ===
              projectionProbe?.attentionFactId,
          ),
        ).toHaveLength(0);
        expect(Number(projectOffset?.last_sequence ?? 0)).toBeGreaterThan(
          initialOffset,
        );
      }
      const expiredOwnerDaemon = {
        crash: recovery.crash,
        snapshot: recovery.daemonProcessSnapshot,
      };
      const projectionOwnerAnchor =
        projectionProbe?.executionId === undefined
          ? undefined
          : captureLeaseOwnerProcessAnchor({
              executionId: projectionProbe.executionId,
              probes: prepared.probes,
              daemon: expiredOwnerDaemon,
            });
      await expiredOwnerDaemon.crash();
      if (crashSide === "before") {
        const afterPreCommitCrash = readDeliverSnapshot(
          prepared.fixture.databaseFile,
        );
        const offsetAfterCrash = afterPreCommitCrash.attentionOffsets.find(
          (row) =>
            (row as { project_id: string }).project_id ===
            prepared.project.projectId,
        ) as { last_sequence?: number } | undefined;
        expect(
          afterPreCommitCrash.markers.filter(
            (row) =>
              (row as { attention_fact_id: string }).attention_fact_id ===
              projectionProbe?.attentionFactId,
          ),
        ).toHaveLength(0);
        expect(
          afterPreCommitCrash.pendingFacts.filter(
            (row) =>
              (row as { attention_fact_id: string }).attention_fact_id ===
              projectionProbe?.attentionFactId,
          ),
        ).toHaveLength(1);
        expect(Number(offsetAfterCrash?.last_sequence ?? 0)).toBe(
          offsetAtPreCommit,
        );
      }
      if (projectionProbe?.executionId !== undefined) {
        if (projectionOwnerAnchor === undefined) {
          throw new Error(
            "P37 projection owner anchor was not captured before exit",
          );
        }
        await expireLeaseForQualification({
          databaseFile: prepared.fixture.databaseFile,
          executionId: projectionProbe.executionId,
          daemon: expiredOwnerDaemon,
          ownerAnchor: projectionOwnerAnchor,
          probes: prepared.probes,
          daemonErrors: recovery.daemonErrors,
        });
      }
      await restartDeliverNormally(prepared.fixture);
      const publicRows = await waitForPublic(
        () =>
          publicDeliverReplayRows(prepared.client, prepared.project.projectId),
        (rows) =>
          rows.some((row) => row.dedupKey === projectionProbe?.attentionFactId),
        60_000,
      );
      expect(
        publicRows.filter(
          (row) => row.dedupKey === projectionProbe?.attentionFactId,
        ),
      ).toHaveLength(1);
      const final = readDeliverSnapshot(prepared.fixture.databaseFile);
      expect(
        final.markers.filter(
          (row) =>
            (row as { attention_fact_id: string }).attention_fact_id ===
            projectionProbe?.attentionFactId,
        ),
      ).toHaveLength(1);
      expect(prepared.deliverDecisionCalls).toBe(1);
    },
    240_000,
  );
};
