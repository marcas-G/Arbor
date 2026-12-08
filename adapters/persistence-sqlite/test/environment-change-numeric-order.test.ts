import { ProjectId, parse, SessionId, WorkspaceId } from "@arbor/domain";
import {
  DomainEventJournal,
  type EnvironmentObservation,
  IdGenerator,
  RecordEnvironmentChange,
  TransactionPort,
  WorkWaitStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  layer,
  RecordEnvironmentChangeLive,
  runMigrations,
  TransactionPortLive,
  V38_MIGRATIONS,
} from "../src/index.js";
import { seedWorkspaceGraph } from "./support/seed-workspace.js";

describe("RecordEnvironmentChangeLive numeric revision ordering", () => {
  it("orders revision 10 after revision 9 rather than lexicographically", async () => {
    const projectId = parse(ProjectId)(
      "prj_01950000-0000-7000-8000-000000000301",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000302",
    );
    const sessionId = parse(SessionId)(
      "ses_01950000-0000-7000-8000-000000000303",
    );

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
    const txLayer = Layer.provide(TransactionPortLive, sqlLayer);
    const recLayer = Layer.provide(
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
    );
    const app = Layer.mergeAll(sqlLayer, txLayer, recLayer);

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(V38_MIGRATIONS);
        const tx = yield* TransactionPort;
        yield* seedWorkspaceGraph({
          projectId,
          workspaceId,
          sessionId,
        });
        const sql = yield* SqlClient;
        yield* sql.unsafe(
          "INSERT INTO environment_revisions (project_id, revision, updated_at) VALUES (?,?,?)",
          [projectId, "0", "2026-12-06T00:00:00.000Z"],
        );

        const recorder = yield* RecordEnvironmentChange;
        for (let rev = 1; rev <= 10; rev += 1) {
          const digest = `sha256:${String(rev).padStart(64, "0")}`;
          const obs = {
            projectId,
            observedRevision: String(rev - 1),
            fingerprint: { digest } as never,
            snapshotBlobRef: digest,
            changedRegions: [],
          } satisfies EnvironmentObservation;
          yield* tx.transact(recorder.record(obs, "ExternalDrift"));
        }

        const latest = yield* tx.transact(recorder.latestChange(projectId));
        expect(Option.isSome(latest)).toBe(true);
        if (Option.isSome(latest)) {
          expect(latest.value.toRevision).toBe("10");
        }
      }).pipe(Effect.provide(app)),
    );
  });
});
