import {
  AttentionProjectionStore,
  ConsumerDeadLetterStore,
  ConsumerOffsetStore,
  canonicalizeLegacyActionDispositionSummaryV1,
  DomainEventJournal,
  legacyAdoptionResolutionFactIdV1,
  ProjectionStore,
  RecoveryAttentionFactStore,
  sha256Hex,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pollOnce } from "../../../packages/application/src/consumer-loop.js";
import {
  type CurrentSchemaTestDatabase,
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import {
  layer,
  makeProjectAttentionProjectionStore,
  P10_ATTENTION_CONSUMER_ID,
  rebuildProjection,
} from "../src/index.js";
import {
  evidence,
  executionId,
  input,
  makeApp,
  projectId,
  runStore,
  seed,
  workspaceId,
} from "./legacy-adoption-attention-store-support.js";

let currentSchemaFactory: CurrentSchemaTestDatabaseFactory | undefined;

beforeAll(async () => {
  currentSchemaFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".p47-ah14-projection-current-schema-template-",
  });
}, 120_000);

afterAll(() => {
  currentSchemaFactory?.cleanup();
  currentSchemaFactory = undefined;
}, 120_000);

const createCurrentSchemaCase = (): CurrentSchemaTestDatabase => {
  if (currentSchemaFactory === undefined)
    throw new Error("The current-schema AH14 store template is not ready.");
  return currentSchemaFactory.create();
};

describe("/ legacy-adoption attention projection", () => {
  it("projects the exact fact to one Workspace marker and does not revive a resolved marker", async () => {
    const fixture = createCurrentSchemaCase();
    try {
      await seed(fixture.databaseFilename);
      const fact = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const source = yield* RecoveryAttentionFactStore;
          if (source.recordLegacyAdoptionFailure === undefined)
            throw new Error("AH14 fact writer unavailable");
          return yield* tx.transact(
            source.recordLegacyAdoptionFailure(input()),
          );
        }),
      );
      const projected = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* AttentionProjectionStore;
          if (
            store.putLegacyAdoptionFailure === undefined ||
            store.listLegacyAdoptionFailures === undefined
          )
            throw new Error("AH14 P10 marker route unavailable");
          yield* tx.transact(store.putLegacyAdoptionFailure(fact));
          return yield* tx.transact(
            store.listLegacyAdoptionFailures("prj_ah14_store" as never),
          );
        }),
      );
      expect(projected).toEqual([
        expect.objectContaining({
          projectId,
          attentionFactId: fact.attentionFactId,
          workspaceId,
          failureCode: "LegacyActionDispositionUnproven",
          firstDetectedAt: fact.firstDetectedAt,
          sourceEventId: fact.eventId,
          sourceFactId: fact.attentionFactId,
          sourceExecutionId: executionId,
        }),
      ]);

      const summary = [
        {
          actionOrdinal: 0,
          logicalActionId: evidence.actions[0]?.logicalActionId ?? "missing",
          callRef: evidence.actions[0]?.callRef ?? "missing",
          toolName: evidence.actions[0]?.toolName ?? "missing",
          toolSchemaVersion:
            evidence.actions[0]?.toolSchemaVersion ?? "missing",
          inputHash: evidence.actions[0]?.inputHash ?? "c".repeat(64),
          disposition: "NotAdmitted" as const,
        },
      ];
      const summaryJson = canonicalizeLegacyActionDispositionSummaryV1(summary);
      const summaryHash = sha256Hex(summaryJson);
      const originalHash = fact.evidenceSha256;
      const resolutionEvidenceHash = "d".repeat(64);
      const resolutionCode = "DispositionProvenNotAdmitted" as const;
      const resolutionId = legacyAdoptionResolutionFactIdV1({
        attentionFactId: fact.attentionFactId,
        originalEvidenceSha256: originalHash,
        resolutionEvidenceSha256: resolutionEvidenceHash,
        resolutionCode,
      });
      const resolutionFact = {
        resolutionFactId: resolutionId,
        attentionFactId: fact.attentionFactId,
        eventId: "evt_ah14_resolution",
        projectId,
        executionId,
        workspaceId,
        providerTurnId: evidence.step.providerTurnId,
        originalEvidenceSha256: originalHash,
        resolutionEvidenceSha256: resolutionEvidenceHash,
        actionDispositionSummaryJson: summaryJson,
        actionDispositionSummarySha256: summaryHash,
        resolutionCode,
        resolvedAt: "2026-10-18T00:00:00.000Z",
      } as const;
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const sql = yield* SqlClient;
              yield* sql.unsafe(
                `INSERT INTO legacy_adoption_attention_resolution_facts (
                   resolution_fact_id, attention_fact_id, event_id, project_id,
                   execution_id, workspace_id, provider_turn_id,
                   original_evidence_sha256, resolution_evidence_sha256,
                   action_disposition_summary_json, action_disposition_summary_sha256,
                   resolution_code, resolved_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  resolutionId,
                  fact.attentionFactId,
                  "evt_ah14_resolution",
                  projectId,
                  executionId,
                  workspaceId,
                  evidence.step.providerTurnId,
                  originalHash,
                  resolutionEvidenceHash,
                  summaryJson,
                  summaryHash,
                  resolutionCode,
                  "2026-10-18T00:00:00.000Z",
                ],
              );
            }),
            layer({ filename: fixture.databaseFilename }),
          ),
        ),
      );
      await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* AttentionProjectionStore;
          if (store.removeLegacyAdoptionFailure === undefined)
            throw new Error("AH14 P10 resolution route unavailable");
          yield* tx.transact(
            store.removeLegacyAdoptionFailure(fact, resolutionFact as never),
          );
        }),
      );
      const afterReplay = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* AttentionProjectionStore;
          if (
            store.putLegacyAdoptionFailure === undefined ||
            store.listLegacyAdoptionFailures === undefined
          )
            throw new Error("AH14 P10 marker route unavailable");
          yield* tx.transact(store.putLegacyAdoptionFailure(fact));
          return yield* tx.transact(
            store.listLegacyAdoptionFailures(projectId as never),
          );
        }),
      );
      expect(afterReplay).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });

  it("commits the marker with the offset, rolls back before commit, and rebuilds after event pruning without reviving a resolved row", async () => {
    const fixture = createCurrentSchemaCase();
    try {
      await seed(fixture.databaseFilename);
      const program = Effect.gen(function* () {
        const tx = yield* TransactionPort;
        const sql = yield* SqlClient;
        const source = yield* RecoveryAttentionFactStore;
        const rows = yield* AttentionProjectionStore;
        const journal = yield* DomainEventJournal;
        const offsets = yield* ConsumerOffsetStore;
        const deadLetters = yield* ConsumerDeadLetterStore;
        const projector = makeProjectAttentionProjectionStore(
          projectId as never,
          source,
          rows,
        );
        if (source.recordLegacyAdoptionFailure === undefined)
          throw new Error("AH14 fact writer unavailable");
        if (
          rows.listLegacyAdoptionFailures === undefined ||
          rows.putLegacyAdoptionFailure === undefined ||
          rows.removeLegacyAdoptionFailure === undefined
        )
          throw new Error("AH14 P10 marker store unavailable");
        const fact = yield* tx.transact(
          source.recordLegacyAdoptionFailure(input()),
        );
        const abortedProjector = {
          apply: (batch: Parameters<typeof projector.apply>[0]) =>
            projector.apply(batch).pipe(
              Effect.andThen(
                Effect.fail({
                  _tag: "PersistenceCorruption" as const,
                  repository: "ConsumerOffsetStore" as const,
                  operation: "ah14-injected-abort",
                  reason: "abort after failure marker mutation",
                }),
              ),
            ),
          reset: projector.reset,
        };
        const aborted = yield* Effect.exit(
          pollOnce(P10_ATTENTION_CONSUMER_ID, projectId as never, 10, {
            tx,
            journal,
            offsets,
            deadLetters,
            projection: abortedProjector,
            handlers: () => Effect.succeed([]),
          }),
        );
        const offsetAfterAbort = yield* tx.transact(
          offsets.read(P10_ATTENTION_CONSUMER_ID, projectId as never),
        );
        const rowsAfterAbort = yield* tx.transact(
          rows.listLegacyAdoptionFailures(projectId as never),
        );
        const consumed = yield* pollOnce(
          P10_ATTENTION_CONSUMER_ID,
          projectId as never,
          10,
          {
            tx,
            journal,
            offsets,
            deadLetters,
            projection: projector,
            handlers: () => Effect.succeed([]),
          },
        );
        const rowsAfterCommit = yield* tx.transact(
          rows.listLegacyAdoptionFailures(projectId as never),
        );
        const offsetAfterCommit = yield* tx.transact(
          offsets.read(P10_ATTENTION_CONSUMER_ID, projectId as never),
        );
        const summary = canonicalizeLegacyActionDispositionSummaryV1([
          {
            actionOrdinal: 0,
            logicalActionId: evidence.actions[0]?.logicalActionId ?? "missing",
            callRef: evidence.actions[0]?.callRef ?? "missing",
            toolName: evidence.actions[0]?.toolName ?? "missing",
            toolSchemaVersion:
              evidence.actions[0]?.toolSchemaVersion ?? "missing",
            inputHash: evidence.actions[0]?.inputHash ?? "c".repeat(64),
            disposition: "NotAdmitted" as const,
          },
        ]);
        const summaryHash = sha256Hex(summary);
        const resolutionHash = "e".repeat(64);
        const resolutionCode = "DispositionProvenNotAdmitted" as const;
        const resolutionId = legacyAdoptionResolutionFactIdV1({
          attentionFactId: fact.attentionFactId,
          originalEvidenceSha256: fact.evidenceSha256,
          resolutionEvidenceSha256: resolutionHash,
          resolutionCode,
        });
        const resolvedAt = "2026-10-18T00:00:00.000Z";
        const resolutionEventId = yield* tx.transact(
          Effect.gen(function* () {
            const eventIds = yield* journal.appendReturningIds([
              {
                projectId: projectId as never,
                eventType: "LegacyAdoptionEvidenceResolved",
                eventVersion: 1,
                occurredAt: resolvedAt,
                aggregateRef: executionId,
                actor: "system:recovery" as never,
                correlationRef: fact.attentionFactId,
                causedByEventId: fact.eventId as never,
                payload: {
                  factId: resolutionId,
                  attentionFactId: fact.attentionFactId,
                  projectId,
                  executionId,
                  targetWorkspaceId: workspaceId,
                  providerTurnId: evidence.step.providerTurnId,
                  originalEvidenceSha256: fact.evidenceSha256,
                  resolutionEvidenceSha256: resolutionHash,
                  resolutionCode,
                  resolvedAt,
                },
              },
            ]);
            const eventId = eventIds[0];
            if (eventId === undefined)
              throw new Error("missing resolution event id");
            yield* sql.unsafe(
              `INSERT INTO legacy_adoption_attention_resolution_facts (
                 resolution_fact_id, attention_fact_id, event_id, project_id,
                 execution_id, workspace_id, provider_turn_id,
                 original_evidence_sha256, resolution_evidence_sha256,
                 action_disposition_summary_json, action_disposition_summary_sha256,
                 resolution_code, resolved_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                resolutionId,
                fact.attentionFactId,
                eventId,
                projectId,
                executionId,
                workspaceId,
                evidence.step.providerTurnId,
                fact.evidenceSha256,
                resolutionHash,
                summary,
                summaryHash,
                resolutionCode,
                resolvedAt,
              ],
            );
            return eventId;
          }),
        );
        const abortedResolutionPoll = yield* Effect.exit(
          pollOnce(P10_ATTENTION_CONSUMER_ID, projectId as never, 10, {
            tx,
            journal,
            offsets,
            deadLetters,
            projection: abortedProjector,
            handlers: () => Effect.succeed([]),
          }),
        );
        const offsetAfterResolutionAbort = yield* tx.transact(
          offsets.read(P10_ATTENTION_CONSUMER_ID, projectId as never),
        );
        const rowsAfterResolutionAbort = yield* tx.transact(
          rows.listLegacyAdoptionFailures(projectId as never),
        );
        const resolutionConsumed = yield* pollOnce(
          P10_ATTENTION_CONSUMER_ID,
          projectId as never,
          10,
          {
            tx,
            journal,
            offsets,
            deadLetters,
            projection: projector,
            handlers: () => Effect.succeed([]),
          },
        );
        const offsetAfterResolutionCommit = yield* tx.transact(
          offsets.read(P10_ATTENTION_CONSUMER_ID, projectId as never),
        );
        const rowsAfterResolutionCommit = yield* tx.transact(
          rows.listLegacyAdoptionFailures(projectId as never),
        );
        yield* sql.unsafe("DELETE FROM domain_events WHERE event_id = ?", [
          fact.eventId,
        ]);
        yield* sql.unsafe("DELETE FROM domain_events WHERE event_id = ?", [
          resolutionEventId,
        ]);
        yield* sql.unsafe(
          "DELETE FROM legacy_adoption_attention_rows WHERE project_id = ? AND attention_fact_id = ?",
          [projectId, fact.attentionFactId],
        );
        const rebuild = yield* rebuildProjection(
          P10_ATTENTION_CONSUMER_ID,
          projectId as never,
        ).pipe(
          Effect.provideService(TransactionPort, tx),
          Effect.provideService(DomainEventJournal, journal),
          Effect.provideService(ConsumerOffsetStore, offsets),
          Effect.provideService(ConsumerDeadLetterStore, deadLetters),
          Effect.provideService(ProjectionStore, projector),
          Effect.provideService(SqlClient, sql),
        );
        return {
          fact,
          aborted,
          offsetAfterAbort,
          rowsAfterAbort,
          consumed,
          rowsAfterCommit,
          offsetAfterCommit,
          abortedResolutionPoll,
          offsetAfterResolutionAbort,
          rowsAfterResolutionAbort,
          resolutionConsumed,
          offsetAfterResolutionCommit,
          rowsAfterResolutionCommit,
          rebuild,
          rowsAfterRebuild: yield* tx.transact(
            rows.listLegacyAdoptionFailures(projectId as never),
          ),
          offsetAfterRebuild: yield* tx.transact(
            offsets.read(P10_ATTENTION_CONSUMER_ID, projectId as never),
          ),
        };
      });
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.provide(program, makeApp(fixture.databaseFilename)),
        ),
      );
      expect(Exit.isFailure(result.aborted)).toBe(true);
      expect(result.offsetAfterAbort).toBe(0);
      expect(result.rowsAfterAbort).toEqual([]);
      expect(result.consumed.applied).toBe(1);
      expect(result.offsetAfterCommit).toBe(1);
      expect(result.rowsAfterCommit).toHaveLength(1);
      expect(result.rowsAfterCommit[0]?.attentionFactId).toBe(
        result.fact.attentionFactId,
      );
      expect(Exit.isFailure(result.abortedResolutionPoll)).toBe(true);
      expect(result.offsetAfterResolutionAbort).toBe(1);
      expect(result.rowsAfterResolutionAbort).toHaveLength(1);
      expect(result.resolutionConsumed.applied).toBe(1);
      expect(result.offsetAfterResolutionCommit).toBe(2);
      expect(result.rowsAfterResolutionCommit).toEqual([]);
      expect(result.rebuild.replayed).toBe(0);
      expect(result.rebuild.floor).toBe(0);
      expect(result.offsetAfterRebuild).toBe(0);
      expect(result.rowsAfterRebuild).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });
});
