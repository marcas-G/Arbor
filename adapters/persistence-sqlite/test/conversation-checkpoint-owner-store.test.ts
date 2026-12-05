import { DatabaseSync } from "node:sqlite";
import { parse, WorkspaceId } from "@arbor/domain";
import {
  ConversationCheckpointStore,
  sha256Hex,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Exit, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CurrentSchemaTestDatabase,
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import {
  answeredAt,
  answeredMessageId,
  childAnsweredExecutionId,
  childAnsweredMessageId,
  childClaimedMessageId,
  childExecutionId,
  childManifestId,
  childProviderTurnId,
  childWorkspaceId,
  claimedAt,
  claimedMessageId,
  executionId,
  laterAnsweredAt,
  laterAnsweredMessageId,
  providerTurnId,
  runStore,
  seed,
  seedChildWorkspaceConversation,
  updateAt,
  workerId,
  workerIncarnationId,
  workspaceId,
} from "./conversation-checkpoint-owner-store.support.js";

const fence = (generation = 3) => ({
  executionId,
  workerId,
  workerIncarnationId,
  fencingGeneration: generation as never,
});

let currentSchemaFactory: CurrentSchemaTestDatabaseFactory | undefined;

beforeAll(async () => {
  currentSchemaFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".p48-ah19-store-current-schema-template-",
  });
}, 120_000);

afterAll(() => {
  currentSchemaFactory?.cleanup();
  currentSchemaFactory = undefined;
}, 120_000);

const createCurrentSchemaCase = (): CurrentSchemaTestDatabase => {
  if (currentSchemaFactory === undefined)
    throw new Error("The current-schema AH19 store template is not ready.");
  return currentSchemaFactory.create();
};

const sourceManifest = (coveredThroughMessageId = answeredMessageId) => ({
  version: 1 as const,
  rootWorkspaceId: workspaceId,
  fromEpoch: 0 as never,
  toEpoch: 1 as never,
  fromFrontier: null,
  coveredThrough: {
    createdAt: answeredAt,
    messageId: coveredThroughMessageId,
  },
  coveredSources: [
    {
      createdAt: answeredAt,
      messageId: answeredMessageId,
      bodyRef: `body:${answeredMessageId}`,
      bodySha256: sha256Hex(`body:${answeredMessageId}`),
      responseBodySha256: sha256Hex(`Job answer:${answeredMessageId}`),
      answeredJobRevision: 2,
      responseExecutionId: `exe:${answeredMessageId}` as never,
      attemptNo: 0,
      admissionJobRevision: 0,
    },
  ],
  currentMessageId: claimedMessageId,
  currentRunningJobRevision: 1,
  currentRunningAttemptNo: 0,
  currentAdmissionJobRevision: 0,
  checkpointKind: "Summary" as const,
  producerExecutionId: executionId,
  producerProviderTurnId: providerTurnId as never,
  producerManifestId: "mfest_ah19_owner_store",
});

const commitInput = (overrides: Record<string, unknown> = {}) => ({
  rootWorkspaceId: workspaceId,
  expectedContextEpoch: 0 as never,
  expectedCoveredThrough: null,
  nextContextEpoch: 1 as never,
  coveredThrough: {
    createdAt: answeredAt,
    messageId: answeredMessageId,
  },
  checkpointKind: "Summary" as const,
  checkpointRef: "a".repeat(64),
  bindingFingerprint: null,
  sourceManifest: sourceManifest(),
  producerExecutionId: executionId,
  producerProviderTurnId: providerTurnId as never,
  updatedAt: updateAt,
  fence: fence(),
  ...overrides,
});

describe("ConversationCheckpointStore owner CAS", () => {
  it("initializes exactly one RootWorkspace owner and commits an inclusive Answered prefix by epoch/frontier CAS", async () => {
    const fixture = createCurrentSchemaCase();
    try {
      await seed(fixture.databaseFilename);
      const committed = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* ConversationCheckpointStore;
          const initial = yield* tx.transact(
            store.initializeIfAbsent({
              rootWorkspaceId: workspaceId,
              initializedAt: claimedAt,
              fence: fence(),
            }),
          );
          const repeated = yield* tx.transact(
            store.initializeIfAbsent({
              rootWorkspaceId: workspaceId,
              initializedAt: updateAt,
              fence: fence(),
            }),
          );
          expect(initial).toMatchObject({
            rootWorkspaceId: workspaceId,
            contextEpoch: 0,
            coveredThrough: null,
            checkpointKind: null,
            checkpointRef: null,
          });
          expect(repeated).toEqual(initial);
          const owner = yield* tx.transact(
            store.commit(commitInput() as never),
          );
          const read = yield* tx.transact(store.findOwner(workspaceId));
          return { owner, read };
        }),
      );
      expect(committed.owner).toMatchObject({
        rootWorkspaceId: workspaceId,
        contextEpoch: 1,
        coveredThrough: { createdAt: answeredAt, messageId: answeredMessageId },
        checkpointKind: "Summary",
        checkpointRef: "a".repeat(64),
        producerExecutionId: executionId,
        producerProviderTurnId: providerTurnId,
      });
      expect(Option.getOrNull(committed.read)).toEqual(committed.owner);
      const db = new DatabaseSync(fixture.databaseFilename, { readOnly: true });
      try {
        expect(
          db
            .prepare(
              "SELECT root_workspace_id, context_epoch FROM conversation_checkpoint_owners",
            )
            .all(),
        ).toEqual([{ root_workspace_id: workspaceId, context_epoch: 1 }]);
      } finally {
        db.close();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("refuses a gap-crossing frontier, stale CAS, invalid Native binding, and expired lease without overwriting the owner", async () => {
    const fixture = createCurrentSchemaCase();
    try {
      await seed(fixture.databaseFilename);
      const results = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* ConversationCheckpointStore;
          yield* tx.transact(
            store.initializeIfAbsent({
              rootWorkspaceId: workspaceId,
              initializedAt: claimedAt,
              fence: fence(),
            }),
          );
          const gap = yield* Effect.exit(
            tx.transact(
              store.commit(
                commitInput({
                  coveredThrough: {
                    createdAt: laterAnsweredAt,
                    messageId: laterAnsweredMessageId,
                  },
                  sourceManifest: sourceManifest(laterAnsweredMessageId),
                }) as never,
              ),
            ),
          );
          const native = yield* Effect.exit(
            tx.transact(
              store.commit(
                commitInput({
                  checkpointKind: "ProviderNative",
                  checkpointRef: "opaque:native-state",
                  bindingFingerprint: null,
                }) as never,
              ),
            ),
          );
          const nativeMissingRef = yield* Effect.exit(
            tx.transact(
              store.commit(
                commitInput({
                  checkpointKind: "ProviderNative",
                  checkpointRef: "",
                  bindingFingerprint: `p16fp_${"b".repeat(64)}`,
                }) as never,
              ),
            ),
          );
          const summaryWrongRef = yield* Effect.exit(
            tx.transact(
              store.commit(
                commitInput({
                  checkpointRef: "opaque:not-a-summary-hash",
                }) as never,
              ),
            ),
          );
          const unknownKind = yield* Effect.exit(
            tx.transact(
              store.commit(
                commitInput({
                  checkpointKind: "CorruptKind",
                  checkpointRef: "opaque:unknown",
                }) as never,
              ),
            ),
          );
          const unknownManifestKind = yield* Effect.exit(
            tx.transact(
              store.commit(
                commitInput({
                  sourceManifest: {
                    ...sourceManifest(),
                    checkpointKind: "CorruptKind",
                  },
                }) as never,
              ),
            ),
          );
          const committed = yield* tx.transact(
            store.commit(commitInput() as never),
          );
          const stale = yield* Effect.exit(
            tx.transact(store.commit(commitInput() as never)),
          );
          const sql = yield* SqlClient;
          yield* sql.unsafe(
            "UPDATE execution_leases SET expires_at = '2026-10-16T00:00:00.000Z' WHERE execution_id = ?",
            [executionId],
          );
          const expired = yield* Effect.exit(
            tx.transact(
              store.commit(
                commitInput({
                  expectedContextEpoch: 1 as never,
                  nextContextEpoch: 2 as never,
                  sourceManifest: {
                    ...sourceManifest(),
                    fromEpoch: 1,
                    toEpoch: 2,
                  },
                  updatedAt: "2026-10-17T00:06:00.000Z",
                }) as never,
              ),
            ),
          );
          return {
            gap,
            native,
            nativeMissingRef,
            summaryWrongRef,
            unknownKind,
            unknownManifestKind,
            committed,
            stale,
            expired,
          };
        }),
      );
      expect(Exit.isFailure(results.gap)).toBe(true);
      expect(Exit.isFailure(results.native)).toBe(true);
      expect(Exit.isFailure(results.nativeMissingRef)).toBe(true);
      expect(Exit.isFailure(results.summaryWrongRef)).toBe(true);
      expect(Exit.isFailure(results.unknownKind)).toBe(true);
      expect(Exit.isFailure(results.unknownManifestKind)).toBe(true);
      expect(results.committed.contextEpoch).toBe(1);
      expect(Exit.isFailure(results.stale)).toBe(true);
      expect(Exit.isFailure(results.expired)).toBe(true);
      const db = new DatabaseSync(fixture.databaseFilename, { readOnly: true });
      try {
        expect(
          db
            .prepare(
              "SELECT context_epoch, covered_through_message_id, checkpoint_kind FROM conversation_checkpoint_owners WHERE root_workspace_id = ?",
            )
            .get(workspaceId),
        ).toEqual({
          context_epoch: 1,
          covered_through_message_id: answeredMessageId,
          checkpoint_kind: "Summary",
        });
      } finally {
        db.close();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("serializes competing owner-frontier commits so exactly one epoch CAS wins", async () => {
    const fixture = createCurrentSchemaCase();
    try {
      await seed(fixture.databaseFilename);
      await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* ConversationCheckpointStore;
          yield* tx.transact(
            store.initializeIfAbsent({
              rootWorkspaceId: workspaceId,
              initializedAt: claimedAt,
              fence: fence(),
            }),
          );
        }),
      );
      const contender = () =>
        runStore(
          fixture.databaseFilename,
          Effect.gen(function* () {
            const tx = yield* TransactionPort;
            const store = yield* ConversationCheckpointStore;
            return yield* tx.transact(store.commit(commitInput() as never));
          }),
        );
      const outcomes = await Promise.allSettled([contender(), contender()]);
      expect(
        outcomes.filter((outcome) => outcome.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        outcomes.filter((outcome) => outcome.status === "rejected"),
      ).toHaveLength(1);
      const read = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* ConversationCheckpointStore;
          return yield* tx.transact(store.findOwner(workspaceId));
        }),
      );
      expect(Option.getOrNull(read)).toMatchObject({
        contextEpoch: 1,
        coveredThrough: { createdAt: answeredAt, messageId: answeredMessageId },
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("fails closed when a persisted owner checkpoint kind is corrupt", async () => {
    const fixture = createCurrentSchemaCase();
    try {
      await seed(fixture.databaseFilename);
      await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* ConversationCheckpointStore;
          yield* tx.transact(
            store.initializeIfAbsent({
              rootWorkspaceId: workspaceId,
              initializedAt: claimedAt,
              fence: fence(),
            }),
          );
          yield* tx.transact(store.commit(commitInput() as never));
        }),
      );
      const db = new DatabaseSync(fixture.databaseFilename);
      try {
        db.exec("PRAGMA ignore_check_constraints = ON");
        db.prepare(
          "UPDATE conversation_checkpoint_owners SET checkpoint_kind = 'CorruptKind' WHERE root_workspace_id = ?",
        ).run(workspaceId);
      } finally {
        db.close();
      }
      const corruptedRead = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* ConversationCheckpointStore;
          return yield* Effect.exit(tx.transact(store.findOwner(workspaceId)));
        }),
      );
      expect(Exit.isFailure(corruptedRead)).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  it("supports child workspace ConversationResponseEpisode initialization and checkpoint commit", async () => {
    const fixture = createCurrentSchemaCase();
    const childFence = {
      executionId: childExecutionId,
      workerId,
      workerIncarnationId,
      fencingGeneration: 1 as never,
    };
    try {
      await seed(fixture.databaseFilename);
      await seedChildWorkspaceConversation(fixture.databaseFilename);
      const committed = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* ConversationCheckpointStore;
          const initial = yield* tx.transact(
            store.initializeIfAbsent({
              rootWorkspaceId: childWorkspaceId,
              initializedAt: claimedAt,
              fence: childFence,
            }),
          );
          const owner = yield* tx.transact(
            store.commit({
              rootWorkspaceId: childWorkspaceId,
              expectedContextEpoch: 0 as never,
              expectedCoveredThrough: null,
              nextContextEpoch: 1 as never,
              coveredThrough: {
                createdAt: answeredAt,
                messageId: childAnsweredMessageId,
              },
              checkpointKind: "Summary",
              checkpointRef: "b".repeat(64),
              bindingFingerprint: null,
              sourceManifest: {
                version: 1,
                rootWorkspaceId: childWorkspaceId,
                fromEpoch: 0 as never,
                toEpoch: 1 as never,
                fromFrontier: null,
                coveredThrough: {
                  createdAt: answeredAt,
                  messageId: childAnsweredMessageId,
                },
                coveredSources: [
                  {
                    createdAt: answeredAt,
                    messageId: childAnsweredMessageId,
                    bodyRef: `body:${childAnsweredMessageId}`,
                    bodySha256: sha256Hex(`body:${childAnsweredMessageId}`),
                    responseBodySha256: sha256Hex(
                      `Job answer:${childAnsweredMessageId}`,
                    ),
                    answeredJobRevision: 2,
                    responseExecutionId: childAnsweredExecutionId,
                    attemptNo: 0,
                    admissionJobRevision: 0,
                  },
                ],
                currentMessageId: childClaimedMessageId,
                currentRunningJobRevision: 1,
                currentRunningAttemptNo: 0,
                currentAdmissionJobRevision: 0,
                checkpointKind: "Summary",
                producerExecutionId: childExecutionId,
                producerProviderTurnId: childProviderTurnId as never,
                producerManifestId: childManifestId,
              },
              producerExecutionId: childExecutionId,
              producerProviderTurnId: childProviderTurnId as never,
              updatedAt: updateAt,
              fence: childFence,
            }),
          );
          return { initial, owner };
        }),
      );
      expect(committed.initial.rootWorkspaceId).toBe(childWorkspaceId);
      expect(committed.owner).toMatchObject({
        rootWorkspaceId: childWorkspaceId,
        contextEpoch: 1,
        coveredThrough: {
          createdAt: answeredAt,
          messageId: childAnsweredMessageId,
        },
        checkpointKind: "Summary",
        checkpointRef: "b".repeat(64),
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("returns ConversationCheckpointOwnerConflict (not LeaseFencingRejected) for structural mismatches under a live lease", async () => {
    const fixture = createCurrentSchemaCase();
    const otherWorkspaceId = parse(WorkspaceId)(
      "ws_018f2b3c-4d5e-7abc-8def-0123456789d9",
    );
    try {
      await seed(fixture.databaseFilename);
      const result = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* ConversationCheckpointStore;
          const wrongWorkspace = yield* Effect.flip(
            tx.transact(
              store.initializeIfAbsent({
                rootWorkspaceId: otherWorkspaceId,
                initializedAt: claimedAt,
                fence: fence(),
              }),
            ),
          );
          const staleGeneration = yield* Effect.flip(
            tx.transact(
              store.initializeIfAbsent({
                rootWorkspaceId: workspaceId,
                initializedAt: claimedAt,
                fence: fence(99),
              }),
            ),
          );
          return { wrongWorkspace, staleGeneration };
        }),
      );
      expect(result.wrongWorkspace).toEqual({
        _tag: "ConversationCheckpointOwnerConflict",
        reason: "InvalidConversationBinding",
      });
      expect(result.staleGeneration).toEqual({
        _tag: "LeaseFencingRejected",
        executionId,
        generation: 99,
      });
    } finally {
      fixture.cleanup();
    }
  });
});
