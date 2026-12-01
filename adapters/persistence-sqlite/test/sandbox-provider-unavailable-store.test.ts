import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeCanonicalSandboxPolicyDecisionCommittedInternalV1,
  decodeEffectivePolicySummaryV1,
  encodeEffectivePolicySummaryV1,
} from "@arbor/domain";
import {
  AttentionProjectionStore as AttentionProjectionStorePort,
  DomainEventJournal,
  SandboxProviderUnavailableAttentionQueue as SandboxQueuePort,
  SandboxProviderUnavailableStore as SandboxStorePort,
  sha256Hex,
  TransactionPort,
} from "@arbor/ports";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { makeProjectAttentionProjectionStore } from "../src/index.js";
import {
  episodeBinding,
  executionId,
  factInput,
  factInput2,
  makeApp,
  now,
  projectId,
  resultFor,
  seed,
  sqlMarkerCount,
  sqlQueueState,
  workspaceId,
} from "./sandbox-provider-unavailable-store-support.js";

describe("sandbox provider-unavailable fact and Attention queue", () => {
  it("commits one fenced fact, queue row and wake event; exact retry reuses them", async () => {
    const rawResult = JSON.parse(
      resultFor(
        "cmd_018f2b3c-4d5e-7abc-8def-0123456789a1",
        executionId,
        workspaceId,
        episodeBinding,
      ),
    ) as {
      readonly effectivePolicySnapshot: unknown;
      readonly policyDigest: string;
    };
    expect(JSON.stringify(rawResult.effectivePolicySnapshot)).toBe(
      encodeEffectivePolicySummaryV1(
        rawResult.effectivePolicySnapshot as never,
      ),
    );
    expect(
      decodeEffectivePolicySummaryV1(
        rawResult.effectivePolicySnapshot,
        sha256Hex,
      ),
    ).toBeDefined();
    expect(
      decodeCanonicalSandboxPolicyDecisionCommittedInternalV1(
        resultFor(
          "cmd_018f2b3c-4d5e-7abc-8def-0123456789a1",
          executionId,
          workspaceId,
          episodeBinding,
        ),
        sha256Hex,
      ),
    ).toBeDefined();
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient;
          const tx = yield* TransactionPort;
          const facts = yield* SandboxStorePort;
          const journal = yield* DomainEventJournal;
          const first = yield* tx.transact(facts.record(factInput()));
          const retry = yield* tx.transact(
            facts.record({
              ...factInput(),
              firstDetectedAt: "2026-10-19T10:01:00.000Z",
            }),
          );
          expect(retry).toEqual(first);
          expect(yield* tx.transact(facts.list(projectId))).toEqual([first]);
          const events = yield* tx.transact(
            journal.readAfter(projectId, 0, 10),
          );
          expect(events).toHaveLength(1);
          expect(events[0]).toMatchObject({
            eventType: "SandboxProviderUnavailable",
            eventVersion: 1,
            projectId,
            aggregateRef: executionId,
            actor: "system:recovery",
            correlationRef: first.attentionFactId,
            payload: {
              attentionFactId: first.attentionFactId,
              executionId,
              workspaceId,
              policyRevision: 1,
            },
          });
          expect(Object.keys(events[0]?.payload as object).sort()).toEqual([
            "attentionFactId",
            "executionId",
            "policyRevision",
            "workspaceId",
          ]);
          expect(
            yield* sql.unsafe<{
              readonly state: string;
              readonly attempt_count: number;
            }>(
              `SELECT state, attempt_count FROM sandbox_provider_unavailable_attention_queue
                WHERE project_id = ? AND attention_fact_id = ?`,
              [projectId, first.attentionFactId],
            ),
          ).toEqual([{ state: "Pending", attempt_count: 0 }]);
        }),
        makeApp(),
      ),
    );
  });

  it("rejects stale fences and non-identical retries without appending another wake", async () => {
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seed;
          const tx = yield* TransactionPort;
          const facts = yield* SandboxStorePort;
          const journal = yield* DomainEventJournal;
          yield* tx.transact(facts.record(factInput()));
          const conflict = yield* Effect.result(
            tx.transact(facts.record(factInput("DifferentFailure"))),
          );
          expect(conflict._tag).toBe("Failure");
          if (conflict._tag === "Failure") {
            expect(conflict.failure).toMatchObject({
              _tag: "SandboxProviderUnavailableFactInvariantConflict",
            });
          }
          const stale = yield* Effect.result(
            tx.transact(
              facts.record({
                ...factInput("SecondPolicyAttempt"),
                outcome: { ...factInput().outcome, policyRevision: 2 },
                fence: { ...factInput().fence, fencingGeneration: 0 as never },
              }),
            ),
          );
          expect(stale._tag).toBe("Failure");
          if (stale._tag === "Failure") {
            expect(stale.failure).toMatchObject({
              _tag: "LeaseFencingRejected",
              generation: 0,
            });
          }
          expect(
            yield* tx.transact(journal.readAfter(projectId, 0, 10)),
          ).toHaveLength(1);
          expect(yield* tx.transact(facts.list(projectId))).toHaveLength(1);
        }),
        makeApp(),
      ),
    );
  });

  it("serializes concurrent claims from independent SQLite connections", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arbor-p50-queue-"));
    const filename = join(directory, "queue.sqlite");
    try {
      const prepare = Effect.gen(function* () {
        yield* seed;
        const tx = yield* TransactionPort;
        const facts = yield* SandboxStorePort;
        yield* tx.transact(facts.record(factInput()));
      });
      await Effect.runPromise(
        Effect.scoped(Effect.provide(prepare, makeApp(filename))),
      );
      const claimOnce = (app: ReturnType<typeof makeApp>) =>
        Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const tx = yield* TransactionPort;
                const queue = yield* SandboxQueuePort;
                return yield* tx.transact(
                  queue.claimBatch({
                    projectId,
                    now,
                    claimTtlMs: 30_000,
                    limit: 1,
                  }),
                );
              }),
              app,
            ),
          ),
        );
      const [left, right] = await Promise.all([
        claimOnce(makeApp(filename)),
        claimOnce(makeApp(filename)),
      ]);
      expect(left.length + right.length).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("honors a bounded batch size and leaves later facts pending", async () => {
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seed;
          const tx = yield* TransactionPort;
          const facts = yield* SandboxStorePort;
          const queue = yield* SandboxQueuePort;
          const firstFact = yield* tx.transact(facts.record(factInput()));
          const secondFact = yield* tx.transact(facts.record(factInput2()));
          const firstBatch = yield* tx.transact(
            queue.claimBatch({ projectId, now, claimTtlMs: 30_000, limit: 1 }),
          );
          expect(firstBatch).toHaveLength(1);
          const secondBatch = yield* tx.transact(
            queue.claimBatch({ projectId, now, claimTtlMs: 30_000, limit: 1 }),
          );
          expect(secondBatch).toHaveLength(1);
          expect(
            new Set([
              firstBatch[0]?.attentionFactId,
              secondBatch[0]?.attentionFactId,
            ]),
          ).toEqual(
            new Set([firstFact.attentionFactId, secondFact.attentionFactId]),
          );
        }),
        makeApp(),
      ),
    );
  });

  it("rejects non-contract TTL and expiry overflow before mutating queue state", async () => {
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seed;
          const tx = yield* TransactionPort;
          const facts = yield* SandboxStorePort;
          const queue = yield* SandboxQueuePort;
          const fact = yield* tx.transact(facts.record(factInput()));
          const invalidTtl = yield* Effect.result(
            tx.transact(
              queue.claimBatch({
                projectId,
                now,
                claimTtlMs: 30_001,
                limit: 1,
              }),
            ),
          );
          expect(invalidTtl._tag).toBe("Failure");
          const overflow = yield* Effect.result(
            tx.transact(
              queue.claimBatch({
                projectId,
                now: "+275760-09-13T00:00:00.000Z",
                claimTtlMs: 30_000,
                limit: 1,
              }),
            ),
          );
          expect(overflow._tag).toBe("Failure");
          if (overflow._tag === "Failure") {
            expect(overflow.failure).toMatchObject({
              _tag: "PersistenceCorruption",
              operation: "queue-claim",
            });
          }
          const state = yield* sqlQueueState(projectId, fact.attentionFactId);
          expect(state).toMatchObject({ state: "Pending", attempt_count: 0 });
        }),
        makeApp(),
      ),
    );
  });

  it("reclaims expired claims, consumes only the current claim, and re-arms after rebuild", async () => {
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient;
          const tx = yield* TransactionPort;
          const facts = yield* SandboxStorePort;
          const queue = yield* SandboxQueuePort;
          const projection = yield* AttentionProjectionStorePort;
          const listUnavailable =
            projection.listProjectedSandboxProviderUnavailableFailures;
          if (listUnavailable === undefined) {
            throw new Error("sandbox unavailable projection is unavailable");
          }
          const fact = yield* tx.transact(facts.record(factInput()));
          yield* sql.unsafe(
            `INSERT INTO agent_loop_steps VALUES (?, 0, 0, 'StepEffectsCommitted', 1)`,
            [executionId],
          );
          yield* sql.unsafe(
            `INSERT INTO agent_loop_step_actions VALUES (?, 0, 0, 0, 'TerminalRejected', ?)`,
            [
              executionId,
              JSON.stringify({
                _tag: "SandboxUnavailableV1",
                attentionFactId: fact.attentionFactId,
                policyRevision: fact.policyRevision,
                policyDigest: fact.policyDigest,
                profile: fact.profileId,
                providerId: fact.providerId,
                providerVersion: fact.providerVersion,
                capabilityRevision: "1",
                probeEvidenceRef: fact.probeEvidenceRef,
                failureCode: fact.failureCode,
              }),
            ],
          );
          const claims = yield* tx.transact(
            queue.claimBatch({
              projectId,
              now,
              claimTtlMs: 30_000,
              limit: 1,
            }),
          );
          expect(claims).toHaveLength(1);
          const claim = claims[0];
          if (claim === undefined)
            throw new Error("queue did not return a claim");
          expect(claim.attemptCount).toBe(1);
          const reclaimTime = "2026-10-19T10:00:31.000Z";
          const reclaimed = yield* tx.transact(
            queue.claimBatch({
              projectId,
              now: reclaimTime,
              claimTtlMs: 30_000,
              limit: 1,
            }),
          );
          const activeClaim = reclaimed[0];
          if (activeClaim === undefined) {
            throw new Error("expired queue claim was not reclaimed");
          }
          expect(activeClaim.attemptCount).toBe(2);
          expect(activeClaim.claimId).not.toBe(claim.claimId);
          expect(
            yield* tx.transact(queue.consume({ claim, now: reclaimTime })),
          ).toBeUndefined();
          expect(
            yield* tx.transact(
              queue.consume({ claim: activeClaim, now: reclaimTime }),
            ),
          ).toEqual(fact);
          expect(
            yield* tx.transact(
              queue.consume({ claim: activeClaim, now: reclaimTime }),
            ),
          ).toBeUndefined();
          expect(
            yield* tx.transact(listUnavailable(projectId, now)),
          ).toMatchObject([
            {
              projectId,
              attentionFactId: fact.attentionFactId,
              executionId,
              workspaceId,
              policyRevision: 1,
              firstDetectedAt: now,
            },
          ]);

          const rebuildStore = makeProjectAttentionProjectionStore(
            projectId,
            {
              listLegacyAdoptionFailures: () => Effect.succeed([]),
              listLegacyAdoptionResolutions: () => Effect.succeed([]),
              listDeliverReplayFailures: () => Effect.succeed([]),
              listPendingDeliverReplayAttention: () => Effect.succeed([]),
              acknowledgePendingDeliverReplayAttention: () => Effect.void,
            } as never,
            {
              ...projection,
              listLegacyAdoptionFailures: () => Effect.succeed([]),
              putLegacyAdoptionFailure: () => Effect.void,
              reconcileStaleWorkRevisionRows: () => Effect.void,
            },
            undefined,
            undefined,
            facts,
            queue,
          );
          yield* tx.transact(rebuildStore.reset());
          const rearmed = yield* sqlQueueState(projectId, fact.attentionFactId);
          expect(rearmed).toMatchObject({ state: "Pending", attempt_count: 2 });
          expect(rearmed?.enqueued_at).toBe(now);
          expect(
            yield* tx.transact(sqlMarkerCount(projectId, fact.attentionFactId)),
          ).toBe(0);
          const second = yield* tx.transact(
            queue.claimBatch({
              projectId,
              now: "2026-10-19T10:00:32.000Z",
              claimTtlMs: 30_000,
              limit: 1,
            }),
          );
          expect(second[0]?.attemptCount).toBe(3);
          const secondClaim = second[0];
          if (secondClaim === undefined) {
            throw new Error("re-armed queue row was not claimable");
          }
          expect(
            yield* tx.transact(
              queue.consume({
                claim: secondClaim,
                now: "2026-10-19T10:00:32.000Z",
              }),
            ),
          ).toEqual(fact);
          expect(
            yield* tx.transact(sqlMarkerCount(projectId, fact.attentionFactId)),
          ).toBe(1);
        }),
        makeApp(),
      ),
    );
  });
});
