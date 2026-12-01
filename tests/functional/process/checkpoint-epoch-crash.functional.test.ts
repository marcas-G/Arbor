import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Ah17Probe,
  ah17Child,
  readAh17Snapshot,
  readExecutionIds,
  startCompactionProvider,
} from "../support/checkpoint-epoch-crash-helpers.js";
import { expireExecutionLeaseAfterOwnerExitForQualification } from "../support/lease-qualification.js";
import {
  type ProductionFixture,
  startProductionFixture,
} from "../support/production-fixture.js";
import {
  admitRootWorkThroughPublicConversation,
  createFunctionalProject,
  makePublicClient,
  waitForPublic,
} from "../support/public-client.js";

const fixtures: ProductionFixture[] = [];
const providerServers: Server[] = [];
const probes: Ah17Probe[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.stop();
  for (const server of providerServers.splice(0)) {
    if (!server.listening) continue;
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => {
        if (error !== undefined) rejectClose(error);
        else resolveClose();
      });
    });
  }
});

describe("CompactionCheckpoint and ContextEpoch process crash", () => {
  it.each(["before", "after"] as const)(
    "recovers one atomic checkpoint/epoch boundary after killing the old owner %s commit",
    async (crashSide) => {
      const marker = `AH17-${crypto.randomUUID().slice(0, 8)}`;
      probes.length = 0;
      const providerState = { probeArmed: false };
      const provider = await startCompactionProvider(marker, providerState);
      providerServers.push(provider.server);
      const fixture = await startProductionFixture({
        reply: () => ({ _tag: "HttpError", status: 500 }),
        daemonEnvironment: {
          ARBOR_MODEL_BASE_URL: provider.baseUrl,
        },
        onDaemonStdout: (line) => {
          try {
            const probe = JSON.parse(line) as Ah17Probe;
            if (probe.tag === "AH17_PROBE") probes.push(probe);
          } catch {
            // Keep daemon diagnostics in the fixture on non-probe lines.
          }
        },
      });
      fixtures.push(fixture);
      const client = makePublicClient(fixture.baseUrl);
      const project = await createFunctionalProject(
        client,
        fixture.workspaceDirectory,
        `AH17 atomic compaction ${marker}`,
      );
      const seededWork = await admitRootWorkThroughPublicConversation(
        client,
        project,
        marker,
        `Please exercise one compaction checkpoint boundary for ${marker}.`,
      );
      const workId = seededWork.workId;
      expect(seededWork).toMatchObject({ revision: 0, status: "Open" });
      await waitForPublic(
        async () =>
          provider.requests.filter((request) => request.kind === "seed-wait"),
        (requests) => requests.length === 1,
      );
      const seedWork = await waitForPublic(
        () =>
          client.view<{
            workId?: string;
            revision: number;
            status: string;
            activeExecution?: { executionId: string };
          } | null>("current-work", {
            workspaceId: project.rootWorkspaceId,
          }),
        (work) =>
          work?.workId === workId &&
          work.revision === 0 &&
          work.status === "Open" &&
          work.activeExecution === undefined,
      );
      if (seedWork?.workId !== workId) {
        throw new Error("AH17 public seed Work did not reach Manual wait");
      }
      const seedExecutionIds = new Set(readExecutionIds(fixture.databaseFile));
      expect(providerState.probeArmed).toBe(false);
      await fixture.crash();
      providerState.probeArmed = true;
      await fixture.restart({
        entry: ah17Child,
        daemonEnvironment: {
          ARBOR_AH17_BOUNDARY:
            crashSide === "before"
              ? "AH17BeforeCheckpointEpochCommit"
              : "AH17AfterCheckpointEpochCommit",
          ARBOR_MODEL_BASE_URL: provider.baseUrl,
        },
      });
      await client.command(project.projectId, "SteerWork", {
        workId,
        workspaceId: project.rootWorkspaceId,
        expectedWorkRevision: seedWork.revision,
        steer: {
          severity: "Normal",
          guidance: `Resume compaction checkpoint qualification ${marker}.`,
        },
        provenance: { source: "HumanInput" },
      });

      const boundary = await waitForPublic(
        async () => probes.find((probe) => probe.boundary.startsWith("AH17")),
        (probe) =>
          probe !== undefined &&
          probe.boundary ===
            (crashSide === "before"
              ? "AH17BeforeCheckpointEpochCommit"
              : "AH17AfterCheckpointEpochCommit"),
        60_000,
      ).catch((error: unknown) => {
        throw new Error(
          `AH17 compaction boundary absent: ${error instanceof Error ? error.message : String(error)}; requests=${JSON.stringify(provider.requests.map((request) => request.kind))}; daemon=${fixture.daemonErrors.join(" | ")}`,
        );
      });
      if (boundary === undefined) throw new Error("AH17 boundary probe absent");
      expect(seedExecutionIds.has(boundary.executionId)).toBe(false);
      const ids = {
        sessionId: project.rootSessionId,
        executionId: boundary.executionId,
        workId,
      };
      const compactionProviderTurnId = boundary.providerTurnId;
      expect(compactionProviderTurnId).toMatch(
        new RegExp(`^ptn_${boundary.executionId}_0_compact_0$`, "u"),
      );

      const beforeKill = readAh17Snapshot(fixture.databaseFile, ids);
      expect(beforeKill.session).toBeDefined();
      expect(beforeKill.checkpoints).toHaveLength(
        crashSide === "before" ? 0 : 1,
      );
      expect(beforeKill.session?.context_epoch).toBe(
        crashSide === "before" ? 0 : 1,
      );
      expect(beforeKill.providerLinks).toEqual([
        {
          role: "Inference",
          overflow_ordinal: 0,
          provider_turn_id: `ptn_${boundary.executionId}_0`,
          predecessor_provider_turn_id: null,
          context_epoch: 0,
          state: "SettledFailure",
        },
        {
          role: "OverflowCompaction",
          overflow_ordinal: 0,
          provider_turn_id: compactionProviderTurnId,
          predecessor_provider_turn_id: `ptn_${boundary.executionId}_0`,
          context_epoch: 0,
          state: "Prepared",
        },
      ]);
      if (crashSide === "after") {
        const checkpoint = JSON.parse(
          beforeKill.checkpoints[0]?.payload_json ?? "{}",
        ) as { fromEpoch?: number; toEpoch?: number; summaryText?: string };
        expect(checkpoint).toMatchObject({
          _tag: "CompactionCheckpoint",
          implementation: "Summary",
          fromEpoch: 0,
          toEpoch: 1,
        });
        expect(checkpoint.summaryText).toContain(marker);
      }
      expect(
        beforeKill.providerAttempts.filter(
          (attempt) =>
            attempt.provider_turn_id === compactionProviderTurnId &&
            attempt.outcome === "Success",
        ),
      ).toEqual([
        expect.objectContaining({
          attempt_no: 0,
          settled_at: expect.any(String),
        }),
      ]);
      expect(
        provider.requests.filter((request) => request.kind === "summary"),
      ).toHaveLength(1);

      await fixture.crash();
      const afterOldKill = readAh17Snapshot(fixture.databaseFile, ids);
      expect(afterOldKill.session).toEqual(beforeKill.session);
      expect(afterOldKill.checkpoints).toEqual(beforeKill.checkpoints);
      const oldLease = afterOldKill.leases.find(
        (lease) => lease.execution_id === boundary.executionId,
      );
      if (oldLease === undefined)
        throw new Error("AH17 old execution lease is absent after daemon exit");
      const expiredLease =
        await expireExecutionLeaseAfterOwnerExitForQualification({
          databaseFile: fixture.databaseFile,
          executionId: boundary.executionId,
          expected: {
            generation: Number(oldLease.generation),
            expiresAt: oldLease.expires_at,
          },
          daemon: {
            crash: fixture.crash,
            snapshot: fixture.daemonProcessSnapshot,
          },
        });
      expect(expiredLease.before).toMatchObject({
        execution_id: boundary.executionId,
        generation: oldLease.generation,
        expires_at: oldLease.expires_at,
      });
      expect(expiredLease.after).toMatchObject({
        execution_id: boundary.executionId,
        generation: oldLease.generation,
        worker_id: expiredLease.before.worker_id,
        worker_incarnation_id: expiredLease.before.worker_incarnation_id,
        expires_at: "1970-01-01T00:00:00.000Z",
      });
      await fixture.restart().catch((error: unknown) => {
        throw new Error(
          `AH17 daemon did not restart after ${crashSide} boundary: ${error instanceof Error ? error.message : String(error)}; daemon=${fixture.daemonErrors.join(" | ")}`,
        );
      });

      const recovered = await waitForPublic(
        async () => readAh17Snapshot(fixture.databaseFile, ids),
        (snapshot) =>
          snapshot.session?.context_epoch === 1 &&
          snapshot.checkpoints.length === 1 &&
          snapshot.execution?.settled_at !== null &&
          snapshot.execution?.settlement_kind === "Completed" &&
          snapshot.workWait !== undefined,
        60_000,
      ).catch((error: unknown) => {
        throw new Error(
          `AH17 did not resume to a settled Manual Wait: ${error instanceof Error ? error.message : String(error)}; snapshot=${JSON.stringify(readAh17Snapshot(fixture.databaseFile, ids))}; requests=${JSON.stringify(provider.requests.map((request) => request.kind))}; daemon=${fixture.daemonErrors.join(" | ")}`,
        );
      });

      expect(recovered.session?.context_epoch).toBe(1);
      const replacementProviderTurnId = `ptn_${boundary.executionId}_0_overflow_0`;
      expect(recovered.checkpoints).toHaveLength(1);
      expect(recovered.checkpoints[0]).toMatchObject({
        context_epoch: 1,
        source_kind: "CompactionTurn",
        source_ref: compactionProviderTurnId,
      });
      expect(
        JSON.parse(recovered.checkpoints[0]?.payload_json ?? "{}"),
      ).toMatchObject({
        fromEpoch: 0,
        toEpoch: 1,
      });
      const checkpointPayload = JSON.parse(
        recovered.checkpoints[0]?.payload_json ?? "{}",
      ) as { summaryText?: string };
      const compactionSuccess = recovered.providerAttempts.find(
        (attempt) =>
          attempt.provider_turn_id === compactionProviderTurnId &&
          attempt.outcome === "Success",
      );
      const compactionCanonicalEvents = JSON.parse(
        compactionSuccess?.canonical_event_prefix_json ?? "[]",
      ) as ReadonlyArray<{ _tag: string; text?: string }>;
      const canonicalSummaryText = compactionCanonicalEvents
        .flatMap((event) =>
          event._tag === "TextDelta" && typeof event.text === "string"
            ? [event.text]
            : [],
        )
        .join("")
        .trim();
      expect(checkpointPayload.summaryText).toBe(canonicalSummaryText);
      expect(canonicalSummaryText).toBe(
        `Compacted continuation for ${marker}.`,
      );
      expect(
        recovered.providerAttempts.filter(
          (attempt) =>
            attempt.provider_turn_id === compactionProviderTurnId &&
            attempt.outcome === "Success",
        ),
      ).toEqual([
        expect.objectContaining({
          attempt_no: 0,
          settled_at: expect.any(String),
        }),
      ]);
      expect(
        recovered.providerTurns.map(
          (providerTurn) => providerTurn.provider_turn_id,
        ),
      ).toEqual([
        `ptn_${boundary.executionId}_0`,
        compactionProviderTurnId,
        replacementProviderTurnId,
      ]);
      expect(
        recovered.providerAttempts.filter(
          (attempt) =>
            attempt.provider_turn_id === replacementProviderTurnId &&
            attempt.outcome === "Success",
        ),
      ).toHaveLength(1);
      expect(recovered.providerLinks).toEqual([
        {
          role: "Inference",
          overflow_ordinal: 0,
          provider_turn_id: `ptn_${boundary.executionId}_0`,
          predecessor_provider_turn_id: null,
          context_epoch: 0,
          state: "SettledFailure",
        },
        {
          role: "OverflowCompaction",
          overflow_ordinal: 0,
          provider_turn_id: compactionProviderTurnId,
          predecessor_provider_turn_id: `ptn_${boundary.executionId}_0`,
          context_epoch: 0,
          state: "Prepared",
        },
        {
          role: "OverflowReplacement",
          overflow_ordinal: 0,
          provider_turn_id: replacementProviderTurnId,
          predecessor_provider_turn_id: compactionProviderTurnId,
          context_epoch: 1,
          state: "Prepared",
        },
      ]);
      expect(recovered.step).toMatchObject({
        logical_step_no: 0,
        repair_attempt: 0,
        provider_turn_id: `ptn_${boundary.executionId}_0`,
      });
      expect(
        provider.requests.filter(
          (request) => request.kind === "context-overflow",
        ),
      ).toHaveLength(1);
      expect(
        provider.requests.filter((request) => request.kind === "summary"),
      ).toHaveLength(1);
      expect(
        provider.requests.filter((request) => request.kind === "seed-wait"),
      ).toHaveLength(1);
      expect(
        provider.requests.some(
          (request) =>
            request.kind === "root-work" &&
            request.tools.some((tool) => tool.function?.name === "assign_work"),
        ),
      ).toBe(true);
      expect(
        provider.requests.filter((request) => request.kind === "wait"),
      ).toHaveLength(1);
      expect(
        provider.requests
          .filter((request) =>
            ["context-overflow", "summary", "wait"].includes(request.kind),
          )
          .map((request) => request.kind),
      ).toEqual(["context-overflow", "summary", "wait"]);
      expect(recovered.workWait).toMatchObject({
        work_id: workId,
        wait_mode: "Any",
      });
      expect(JSON.parse(recovered.workWait?.conditions_json ?? "[]")).toEqual([
        { _tag: "Manual" },
      ]);
      expect(recovered.work?.lifecycle).toBe("Open");
      expect(fixture.daemonErrors).toEqual([]);
      await fixture.crash();
    },
    180_000,
  );
});
