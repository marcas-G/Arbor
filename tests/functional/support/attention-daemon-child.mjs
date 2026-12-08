import { writeFileSync } from "node:fs";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  V10_ATTENTION_CONSUMER_ID,
  withSerializedSqliteRead,
} from "../../../adapters/persistence-sqlite/dist/index.js";
import {
  buildSingleWorkspaceLayer,
  ProductionDaemonService,
} from "../../../apps/single-workspace/dist/index.js";

const [databaseFile, projectId, mode, markerFile] = process.argv.slice(2);
if (!databaseFile || !projectId || !mode || !markerFile) {
  throw new Error("expected databaseFile, projectId, mode, and markerFile");
}

const config = {
  databaseFile,
  projectId,
  attentionPollPolicy: {
    leaseTtlMs: 300,
    queueBatchSize: 64,
    baseBackoffMs: 50,
    maxBackoffMs: 200,
    backoffExponentCap: 2,
  },
  ...(mode === "hold-before-commit"
    ? {
        attentionProjectionQualificationProbe: async (event) => {
          if (
            event.boundary ===
              "P10AfterAttentionRowWriteBeforeConsumerCommit" &&
            event.projectId === projectId
          ) {
            writeFileSync(markerFile, event.attentionFactId, "utf8");
            await new Promise(() => {});
          }
        },
      }
    : {}),
};

const layer = buildSingleWorkspaceLayer(config);
await Effect.runPromise(
  Effect.scoped(
    Effect.provide(
      Effect.gen(function* () {
        const daemon = yield* ProductionDaemonService;
        const sql = yield* SqlClient;
        yield* daemon.daemon.start;
        if (mode === "hold-after-poll") {
          for (let attempt = 0; attempt < 200; attempt += 1) {
            yield* daemon.daemon.pollConsumers;
            const pending = yield* withSerializedSqliteRead(
              sql,
              sql.unsafe(
                `SELECT 1 AS pending
                   FROM projects AS p
                  WHERE p.lifecycle = 'Open'
                    AND (
                      EXISTS (
                        SELECT 1 FROM deliver_replay_attention_pending AS q
                         WHERE q.project_id = p.project_id
                      )
                      OR EXISTS (
                        SELECT 1
                          FROM project_event_sequences AS seq
                          LEFT JOIN consumer_offsets AS off
                            ON off.consumer_id = ? AND off.project_id = seq.project_id
                         WHERE seq.project_id = p.project_id
                           AND seq.last_sequence > COALESCE(off.last_sequence, 0)
                      )
                    )
                  LIMIT 1`,
                [V10_ATTENTION_CONSUMER_ID],
              ),
            );
            if (pending.length === 0) break;
            yield* Effect.sleep("50 millis");
          }
        } else {
          yield* daemon.daemon.pollConsumers;
        }
        writeFileSync(markerFile, "poll-committed", "utf8");
        yield* Effect.promise(() => new Promise(() => {}));
      }),
      layer,
    ),
  ),
);
