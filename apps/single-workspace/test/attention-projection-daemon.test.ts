import { it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect } from "vitest";
import { CURRENT_SCHEMA_VERSION } from "../../../adapters/persistence-sqlite/src/index.js";
import { ProjectId, parse } from "../../../packages/domain/src/index.js";
import {
  type CurrentSchemaTestDatabase,
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import {
  buildSingleWorkspaceLayer,
  ProductionDaemonService,
} from "../src/index.js";

let schema44Factory: CurrentSchemaTestDatabaseFactory | undefined;
let activeDatabase: CurrentSchemaTestDatabase | undefined;

describe("daemon migration wiring", () => {
  beforeAll(async () => {
    schema44Factory = await createCurrentSchemaTestDatabaseFactory();
  }, 120_000);

  afterEach(() => {
    const current = activeDatabase;
    activeDatabase = undefined;
    current?.cleanup();
  });

  afterAll(() => {
    const current = schema44Factory;
    schema44Factory = undefined;
    current?.cleanup();
  }, 120_000);

  it.effect(
    "creates Attention projection storage through real daemon startup",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          if (schema44Factory === undefined) {
            throw new Error("Current schema test database factory is missing.");
          }
          const created = schema44Factory.create();
          activeDatabase = created;
          return created;
        }),
        (database) =>
          Effect.gen(function* () {
            const projectId = parse(ProjectId)(
              "prj_018f2b3c-4d5e-7abc-8def-0123456789ae",
            );
            const app = buildSingleWorkspaceLayer({
              databaseFile: database.databaseFilename,
              projectId,
            });
            const result = yield* Effect.scoped(
              Effect.provide(
                Effect.gen(function* () {
                  const daemon = yield* ProductionDaemonService;
                  yield* daemon.daemon.start;
                  const sql = yield* SqlClient;
                  const version = yield* sql.unsafe<{
                    user_version: number;
                  }>("PRAGMA user_version");
                  const tables = yield* sql.unsafe<{ name: string }>(
                    `SELECT name FROM sqlite_master
                    WHERE type = 'table'
                      AND name IN (
                        'assign_work_target_bindings',
                        'assign_work_binding_attention_facts',
                        'attention_projection_rows'
                      )
                    ORDER BY name`,
                  );
                  return {
                    version: Number(version[0]?.user_version ?? 0),
                    tables: tables.map((row) => row.name),
                  };
                }),
                app,
              ),
            );
            expect(result).toEqual({
              version: CURRENT_SCHEMA_VERSION,
              tables: [
                "assign_work_binding_attention_facts",
                "assign_work_target_bindings",
                "attention_projection_rows",
              ],
            });
          }),
        (database) =>
          Effect.sync(() => {
            if (activeDatabase === database) {
              activeDatabase = undefined;
            }
            database.cleanup();
          }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const current = activeDatabase;
            activeDatabase = undefined;
            current?.cleanup();
          }),
        ),
      ),
    120_000,
  );
});
