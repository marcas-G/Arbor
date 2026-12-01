import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BlobStorePort } from "@arbor/ports";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type CurrentSchemaTestDatabase,
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";

describe("production content storage wiring", () => {
  let factory: CurrentSchemaTestDatabaseFactory | undefined;
  let activeFixture: CurrentSchemaTestDatabase | undefined;

  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: "arbor-blob-composition-",
    });
  }, 120_000);

  afterEach(() => {
    const current = activeFixture;
    activeFixture = undefined;
    current?.cleanup();
  });

  afterAll(() => {
    const current = factory;
    factory = undefined;
    current?.cleanup();
  });

  it.each([false, true])(
    "persists and reopens content using the effective root (custom=%s)",
    async (custom) => {
      await Effect.runPromise(
        Effect.acquireUseRelease(
          Effect.sync(() => {
            if (factory === undefined) {
              throw new Error(
                "Current schema test database factory is missing.",
              );
            }
            const created = factory.create();
            activeFixture = created;
            return created;
          }),
          (fixture) =>
            Effect.gen(function* () {
              const root = custom
                ? join(fixture.directory, "custom-blobs")
                : `${fixture.databaseFilename}.blobs`;
              const config = {
                databaseFile: fixture.databaseFilename,
                ...(custom ? { blobRoot: root } : {}),
              };
              const bytes = new TextEncoder().encode(
                "persistent production content",
              );
              const run = <A>(
                action: (
                  store: BlobStorePort["Service"],
                ) => Effect.Effect<A, unknown>,
              ) =>
                Effect.scoped(
                  Effect.provide(
                    Effect.flatMap(BlobStorePort, action),
                    buildSingleWorkspaceLayer(config),
                  ),
                );
              const ref = yield* run((store) => store.put(bytes));
              expect(existsSync(join(root, ref))).toBe(true);
              expect(new Uint8Array(readFileSync(join(root, ref)))).toEqual(
                bytes,
              );
              expect(yield* run((store) => store.get(ref))).toEqual(bytes);
            }),
          (fixture) =>
            Effect.sync(() => {
              if (activeFixture === fixture) {
                activeFixture = undefined;
              }
              fixture.cleanup();
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const current = activeFixture;
              activeFixture = undefined;
              current?.cleanup();
            }),
          ),
        ),
      );
    },
    120_000,
  );
});
