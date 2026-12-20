import { join } from "node:path";
import { CommandHandlerRegistry } from "@arbor/application";
import {
  WorkspaceSandboxAuthorizationStore,
  WorkspaceSandboxPolicyBindingPort,
} from "@arbor/ports";
import { Duration, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, describe, expect, it } from "vitest";
import * as PersistenceSqlite from "../../../adapters/persistence-sqlite/src/index.js";
import { PersistenceHealthProbe } from "../../../packages/ports/src/health.js";
import { createSchema48TestDatabase } from "../../../tests/support/schema44-database.js";
import {
  createV39PrivateTestFile,
  makeV39PrivateTestDirectory,
  removeV39PrivateTestDirectory,
} from "../../../tests/support/windows-deployment-qualification.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import {
  PersistenceHealthProbeSqliteLive,
  T1RecoveryStateLive,
} from "../src/health.js";
import { runDaemonOnce } from "../src/main.js";
import { ProductionDaemonService } from "../src/production.js";

let temporaryDirectory: string | undefined;
let databaseSequence = 0;

const databaseFile = () => {
  temporaryDirectory ??= makeV39PrivateTestDirectory(
    process.cwd(),
    ".schema-42-boundary-",
  );
  databaseSequence += 1;
  const filename = join(temporaryDirectory, `slice-${databaseSequence}.db`);
  createV39PrivateTestFile(filename);
  return filename;
};

afterAll(() => {
  if (temporaryDirectory !== undefined)
    removeV39PrivateTestDirectory(temporaryDirectory);
});

const runWithRawDatabase = <A>(
  filename: string,
  program: Effect.Effect<A, unknown, SqlClient>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.provide(program, PersistenceSqlite.layer({ filename })),
    ),
  );

const seedVersion = (filename: string, version: number) =>
  runWithRawDatabase(
    filename,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql.unsafe(`PRAGMA user_version = ${version}`);
    }),
  );

const readVersion = (filename: string) =>
  runWithRawDatabase(
    filename,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const rows = yield* sql.unsafe<{ user_version: number }>(
        "PRAGMA user_version",
      );
      return Number(rows[0]?.user_version ?? 0);
    }),
  );

const upgradeSchema48FixtureToCurrent = (filename: string) =>
  runWithRawDatabase(
    filename,
    PersistenceSqlite.runMigrations(
      [
        PersistenceSqlite.V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_MIGRATION,
        PersistenceSqlite.V50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_MIGRATION,
        PersistenceSqlite.V51_VERIFICATION_V2_CONSUMER_RECONCILIATION_MIGRATION,
        PersistenceSqlite.V52_WORK_CONTRACT_REVISION_MIGRATION,
        PersistenceSqlite.V53_CANONICAL_OWNERSHIP_CARVEOUTS_MIGRATION,
        PersistenceSqlite.V54_NATIVE_PROCESS_MODE_NO_EFFECT_DENIAL_MIGRATION,
        PersistenceSqlite.V55_SESSION_CAUSAL_PROVENANCE_MIGRATION,
        PersistenceSqlite.V56_LINUX_WORKSPACE_NETWORK_V2_MIGRATION,
        PersistenceSqlite.V57_WORKSPACE_SANDBOX_AUTHORIZATION_MIGRATION,
        PersistenceSqlite.V58_WORKSPACE_PERMISSION_MODE_MIGRATION,
        PersistenceSqlite.V59_RELEASE_LINEAGE_AND_SEALING_MIGRATION,
        PersistenceSqlite.V60_SEMANTIC_CPU_AND_DREAMING_MIGRATION,
        PersistenceSqlite.V61_LONG_HORIZON_AUTONOMY_MIGRATION,
        PersistenceSqlite.V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION,
      ],
      { allowOfflineOnly: true },
    ),
  );

const readReadiness = (filename: string) => {
  const infrastructure = Layer.merge(
    PersistenceSqlite.layer({ filename }),
    T1RecoveryStateLive,
  );
  const services = Layer.provideMerge(
    PersistenceHealthProbeSqliteLive,
    infrastructure,
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const probe = yield* PersistenceHealthProbe;
          return yield* probe.probe();
        }),
        services,
      ),
    ),
  );
};

describe("schema 62 runtime startup boundary", () => {
  it.each([38, 48, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61])(
    "refuses schema %i during composition before exposing runtime services",
    async (version) => {
      const filename = databaseFile();
      await seedVersion(filename, version);

      let failure: unknown;
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* ProductionDaemonService;
              }),
              buildSingleWorkspaceLayer({ databaseFile: filename }),
            ),
          ),
        );
      } catch (cause) {
        failure = cause;
      }

      expect(JSON.stringify(failure)).toContain(
        `database user_version ${version} requires an offline upgrade to schema 62`,
      );
      expect(await readVersion(filename)).toBe(version);
    },
    60_000,
  );

  it.each([38, 48, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61])(
    "refuses schema %i on the direct --once path before migration or Web bind",
    async (version) => {
      const filename = databaseFile();
      await seedVersion(filename, version);
      let webListening = false;

      let failure: unknown;
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.timeout(Duration.seconds(20))(
                runDaemonOnce({
                  databaseFile: filename,
                  webTransport: { port: 0 },
                  onWebTransportListening: () => {
                    webListening = true;
                  },
                }),
              ),
              buildSingleWorkspaceLayer({ databaseFile: filename }),
            ),
          ),
        );
      } catch (cause) {
        failure = cause;
      }

      expect(JSON.stringify(failure)).toContain(
        `database user_version ${version} requires an offline upgrade to schema 62`,
      );
      expect(webListening).toBe(false);
      expect(await readVersion(filename)).toBe(version);
    },
    60_000,
  );

  it("admits schema62, composes mandatory Workspace policy services and keeps runtime migration a no-op", async () => {
    const fixture = await createSchema48TestDatabase();
    const filename = fixture.databaseFilename;
    try {
      await upgradeSchema48FixtureToCurrent(filename);
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* ProductionDaemonService;
              yield* WorkspaceSandboxPolicyBindingPort;
              yield* WorkspaceSandboxAuthorizationStore;
              const registry = yield* CommandHandlerRegistry;
              expect(
                Option.isSome(registry.lookup("BindWorkspaceSandboxPolicy")),
              ).toBe(true);
              expect(
                Option.isSome(registry.lookup("AuthorizeWorkspaceSandbox")),
              ).toBe(true);
              expect(
                Option.isSome(
                  registry.lookup("RevokeWorkspaceSandboxAuthorization"),
                ),
              ).toBe(true);
              return yield* PersistenceSqlite.runMigrations(
                PersistenceSqlite.CURRENT_MIGRATIONS,
              );
            }),
            buildSingleWorkspaceLayer({ databaseFile: filename }),
          ),
        ),
      );

      expect(result).toBe(0);
      expect(await readVersion(filename)).toBe(62);
    } finally {
      fixture.cleanup();
    }
  }, 120_000);

  it("completes a real --once daemon startup and Web bind from the schema-62 fixture", async () => {
    const fixture = await createSchema48TestDatabase({
      prefix: ".schema-48-runtime-once-",
    });
    const startupDiagnosticProbe = (_phase: string) => {
      throw new Error("test-only startup observer failure");
    };
    let listeningPort: number | undefined;
    try {
      await upgradeSchema48FixtureToCurrent(fixture.databaseFilename);
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.timeout(Duration.seconds(45))(
              runDaemonOnce({
                databaseFile: fixture.databaseFilename,
                webTransport: { host: "127.0.0.1", port: 0 },
                startupDiagnosticProbe,
                onWebTransportListening: (port) => {
                  listeningPort = port;
                },
              }),
            ),
            buildSingleWorkspaceLayer({
              databaseFile: fixture.databaseFilename,
              startupDiagnosticProbe,
            }),
          ),
        ),
      );
      expect(listeningPort).toBeGreaterThan(0);
      expect(await readVersion(fixture.databaseFilename)).toBe(62);
    } finally {
      fixture.cleanup();
    }
  }, 120_000);

  it("rejects schemas newer than the explicit runtime target", async () => {
    const filename = databaseFile();
    await seedVersion(filename, 63);

    let failure: unknown;
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* ProductionDaemonService;
            }),
            buildSingleWorkspaceLayer({ databaseFile: filename }),
          ),
        ),
      );
    } catch (cause) {
      failure = cause;
    }

    expect(JSON.stringify(failure)).toContain(
      "database user_version 63 is newer than latest migration 62",
    );
    expect(await readVersion(filename)).toBe(63);
  });

  it("marks readiness only when user_version exactly matches schema 62", async () => {
    const filename = databaseFile();
    await seedVersion(filename, 41);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });

    await seedVersion(filename, 45);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });

    await seedVersion(filename, 46);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });

    await seedVersion(filename, 47);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });

    await seedVersion(filename, 48);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });
    await seedVersion(filename, 49);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });
    await seedVersion(filename, 50);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });
    await seedVersion(filename, 51);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });
    await seedVersion(filename, 52);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });
    await seedVersion(filename, 53);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });
    await seedVersion(filename, 55);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });
    await seedVersion(filename, 59);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });
    await seedVersion(filename, 60);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });
    await seedVersion(filename, 61);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: false,
      t1RecoveryComplete: false,
    });
    await seedVersion(filename, 62);
    expect(await readReadiness(filename)).toEqual({
      dbOpen: true,
      migrationBaseline: true,
      t1RecoveryComplete: false,
    });
  });

  it("keeps maintenance outside the ordinary 40–62 schema suffix", () => {
    expect(PersistenceSqlite.CURRENT_SCHEMA_VERSION).toBe(62);
    expect(PersistenceSqlite.CURRENT_MIGRATION_BASELINE).toBe(62);
    expect(PersistenceSqlite.V38_MIGRATIONS.at(-1)?.id).toBe(38);
    expect(PersistenceSqlite.CURRENT_MIGRATIONS.map(({ id }) => id)).toEqual([
      ...PersistenceSqlite.V38_MIGRATIONS.map(({ id }) => id),
      40,
      41,
      42,
      43,
      44,
      45,
      46,
      47,
      48,
      49,
      50,
      51,
      52,
      53,
      54,
      55,
      56,
      57,
      58,
      59,
      60,
      61,
      62,
    ]);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.some(({ id }) => id === 39),
    ).toBe(false);
    expect(
      PersistenceSqlite.V39_MAINTENANCE_MIGRATIONS.map(({ id }) => id),
    ).toEqual([37, 38, 39]);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 40)
        ?.requiresUserVersion,
    ).toBe(39);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 41)
        ?.requiresUserVersion,
    ).toBe(40);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 52)
        ?.requiresUserVersion,
    ).toBe(51);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 46)
        ?.requiresUserVersion,
    ).toBe(45);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 47)
        ?.requiresUserVersion,
    ).toBe(46);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 48)
        ?.requiresUserVersion,
    ).toBe(47);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 42)
        ?.requiresUserVersion,
    ).toBe(41);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 43)
        ?.requiresUserVersion,
    ).toBe(42);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 44)
        ?.requiresUserVersion,
    ).toBe(43);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 45)
        ?.requiresUserVersion,
    ).toBe(44);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 45)
        ?.offlineOnly,
    ).toBe(true);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 47)
        ?.offlineOnly,
    ).toBe(true);
    expect(
      PersistenceSqlite.CURRENT_MIGRATIONS.find(({ id }) => id === 48)
        ?.offlineOnly,
    ).toBe(true);
  });
});
