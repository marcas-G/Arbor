import { existsSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Cause, Effect, Exit, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  CURRENT_SCHEMA_VERSION,
  makeV51ActivationHighwaterFact,
  preflightVerificationEvidenceSnapshot,
  runMigrations,
  runV39SqliteMaintenance,
  splitStatements,
  layer as sqliteLayer,
  V38_MIGRATIONS,
  V43_MIGRATION,
  V44_APPROVAL_REJECTED_NO_EFFECT_DENIAL_MIGRATION,
  V45_RETRY_VERIFICATION_ORIGIN_MIGRATION,
  V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION,
  V47_Case14_LEGACY_ADOPTION_ATTENTION_MIGRATION,
  V48_Case19_CONVERSATION_CHECKPOINT_OWNER_MIGRATION,
  V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_MIGRATION,
  V50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_MIGRATION,
  V51_VERIFICATION_V2_CONSUMER_RECONCILIATION_MIGRATION,
  V52_WORK_CONTRACT_REVISION_MIGRATION,
  V53_CANONICAL_OWNERSHIP_CARVEOUTS_MIGRATION,
  V54_NATIVE_PROCESS_MODE_NO_EFFECT_DENIAL_MIGRATION,
  V55_SESSION_CAUSAL_PROVENANCE_MIGRATION,
  V56_LINUX_WORKSPACE_NETWORK_V2_MIGRATION,
  V57_WORKSPACE_SANDBOX_AUTHORIZATION_MIGRATION,
  V58_WORKSPACE_PERMISSION_MODE_MIGRATION,
  V59_RELEASE_LINEAGE_AND_SEALING_MIGRATION,
  V60_SEMANTIC_CPU_AND_DREAMING_MIGRATION,
  V61_LONG_HORIZON_AUTONOMY_MIGRATION,
  V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION,
} from "../../../adapters/persistence-sqlite/src/index.js";
import { backfillRetryVerificationOrigins } from "../../../apps/single-workspace/src/retry-verification-origin-backfill.js";
import { HISTORICAL_SCHEMA42_SUFFIX_MIGRATIONS } from "../schema-prefix-contract.js";
import { Schema42TestDatabaseSetupError } from "./temp-root.js";

export type BeforeOfflineMaintenanceHook = (input: {
  readonly databaseFilename: string;
  readonly p39ReportFilename: string;
}) => void;

export const runPrimary = <A>(
  filename: string,
  effect: Effect.Effect<A, unknown, SqlClient>,
) =>
  Effect.runPromise(
    Effect.scoped(Effect.provide(effect, sqliteLayer({ filename }))),
  );

export const readUserVersion = (filename: string) =>
  runPrimary(
    filename,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const rows = yield* sql.unsafe<{ user_version: number }>(
        "PRAGMA user_version",
      );
      return Number(rows[0]?.user_version ?? 0);
    }),
  );

export const checkpointSqlite = (filename: string) =>
  runPrimary(
    filename,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const rows = yield* sql.unsafe<{ busy: number }>(
        "PRAGMA wal_checkpoint(TRUNCATE)",
      );
      if (Number(rows[0]?.busy ?? 0) !== 0) {
        throw new Error("SQLite WAL checkpoint remained busy.");
      }
    }),
  );

const failureValue = (exit: Exit.Failure<unknown, unknown>) =>
  Option.getOrNull(Cause.findErrorOption(exit.cause));

const isUnsupportedMaintenanceDeployment = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  "code" in value &&
  value.code === "P39_UNSUPPORTED_DEPLOYMENT";

/** Offline-upgrades an owned, disposable historical image to the exact
 * production schema-42 shape. P39 remains a separate maintenance step; this
 * helper never changes user_version directly or runs from the daemon. */
export const upgradeSchema42TestDatabase = async (input: {
  readonly databaseFilename: string;
  readonly p39ReportFilename: string;
  readonly beforeP39Maintenance?: BeforeOfflineMaintenanceHook | undefined;
}): Promise<void> => {
  await runPrimary(
    input.databaseFilename,
    Effect.gen(function* () {
      yield* runMigrations(V38_MIGRATIONS);
    }),
  );
  const version38 = await readUserVersion(input.databaseFilename);
  if (version38 !== 38) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-42 offline upgrade prefix ended at user_version ${version38}; expected 38.`,
      version38,
    );
  }

  input.beforeP39Maintenance?.({
    databaseFilename: input.databaseFilename,
    p39ReportFilename: input.p39ReportFilename,
  });

  const p39 = await Effect.runPromiseExit(
    runV39SqliteMaintenance({
      primaryFilename: input.databaseFilename,
      sidecarFilename: input.p39ReportFilename,
      protectedStoreFilenames: [],
    }),
  );
  if (Exit.isFailure(p39)) {
    const reason = failureValue(p39);
    if (isUnsupportedMaintenanceDeployment(reason)) {
      throw new Schema42TestDatabaseSetupError(
        "P39_UNSUPPORTED_DEPLOYMENT",
        `P39 maintenance is unsupported for this test environment; the disposable database remains at schema 38 and schema 42 was not fabricated.`,
        38,
        { cause: Cause.squash(p39.cause) },
      );
    }
    throw Cause.squash(p39.cause);
  }
  if (!existsSync(input.p39ReportFilename)) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      "P39 maintenance completed without creating its separate report database.",
      39,
    );
  }
  if (
    realpathSync.native(input.databaseFilename) ===
    realpathSync.native(input.p39ReportFilename)
  ) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      "P39 report database aliases the primary database.",
      39,
    );
  }

  for (const migration of HISTORICAL_SCHEMA42_SUFFIX_MIGRATIONS) {
    await runPrimary(
      input.databaseFilename,
      Effect.gen(function* () {
        yield* runMigrations([migration]);
      }),
    );
  }
  const version42 = await readUserVersion(input.databaseFilename);
  if (version42 !== 42) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-42 offline upgrade ended at user_version ${version42}, expected 42.`,
      version42,
    );
  }
  await checkpointSqlite(input.databaseFilename);
  await checkpointSqlite(input.p39ReportFilename);
};

const upgradeSchema44Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    Effect.gen(function* () {
      yield* runMigrations([
        V43_MIGRATION,
        V44_APPROVAL_REJECTED_NO_EFFECT_DENIAL_MIGRATION,
      ]);
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 44) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-44 offline upgrade ended at user_version ${version}, expected 44.`,
      version,
    );
  }
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema44TestDatabase = async (input: {
  readonly databaseFilename: string;
  readonly p39ReportFilename: string;
  readonly beforeP39Maintenance?: BeforeOfflineMaintenanceHook | undefined;
}): Promise<void> => {
  await upgradeSchema42TestDatabase(input);
  await upgradeSchema44Suffix(input.databaseFilename);
};

export const upgradeSchema45Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  const database = new DatabaseSync(databaseFilename);
  try {
    database.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
    const version = Number(
      (
        database.prepare("PRAGMA user_version").get() as {
          user_version: number;
        }
      ).user_version,
    );
    if (version !== 44) {
      throw new Error(`Schema-45 migration requires 44, found ${version}.`);
    }
    for (const statement of splitStatements(
      V45_RETRY_VERIFICATION_ORIGIN_MIGRATION.sql,
    )) {
      database.exec(statement);
    }
    backfillRetryVerificationOrigins(database);
    database.exec("PRAGMA user_version = 45");
    if (database.prepare("PRAGMA foreign_key_check").all().length > 0) {
      throw new Error("Schema-45 migration produced foreign-key violations.");
    }
    database.exec("COMMIT");
  } catch (cause) {
    try {
      if (database.isTransaction) database.exec("ROLLBACK");
    } catch {
      // Closing the connection also rolls back an interrupted transaction.
    }
    throw cause;
  } finally {
    database.close();
  }
  const version = await readUserVersion(databaseFilename);
  if (version !== 45) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-45 disposable fixture upgrade ended at user_version ${version}, expected 45.`,
      version,
    );
  }
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema46Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  const database = new DatabaseSync(databaseFilename);
  try {
    database.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
    const version = Number(
      (
        database.prepare("PRAGMA user_version").get() as {
          user_version: number;
        }
      ).user_version,
    );
    if (version !== 45)
      throw new Error(`Schema-46 migration requires 45, found ${version}.`);
    preflightVerificationEvidenceSnapshot(database);
    for (const statement of splitStatements(
      V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION.sql,
    ))
      database.exec(statement);
    database.exec("PRAGMA user_version = 46");
    if (database.prepare("PRAGMA foreign_key_check").all().length > 0)
      throw new Error("Schema-46 migration produced foreign-key violations.");
    database.exec("COMMIT");
  } catch (cause) {
    try {
      if (database.isTransaction) database.exec("ROLLBACK");
    } catch {
      // Closing the connection also rolls back an interrupted transaction.
    }
    throw cause;
  } finally {
    database.close();
  }
  if ((await readUserVersion(databaseFilename)) !== 46)
    throw new Error("Schema-46 fixture did not reach user_version 46.");
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema47Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    Effect.gen(function* () {
      yield* runMigrations([V47_Case14_LEGACY_ADOPTION_ATTENTION_MIGRATION], {
        allowOfflineOnly: true,
      });
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 47) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-47 disposable fixture upgrade ended at user_version ${version}, expected 47.`,
      version,
    );
  }
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema48Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    Effect.gen(function* () {
      yield* runMigrations(
        [V48_Case19_CONVERSATION_CHECKPOINT_OWNER_MIGRATION],
        {
          allowOfflineOnly: true,
        },
      );
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 48) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-48 disposable fixture upgrade ended at user_version ${version}, expected 48.`,
      version,
    );
  }
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema50Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    Effect.gen(function* () {
      yield* runMigrations(
        [
          V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_MIGRATION,
          V50_SANDBOX_PROVIDER_UNAVAILABLE_FACT_MIGRATION,
        ],
        { allowOfflineOnly: true },
      );
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 50) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-50 disposable fixture upgrade ended at user_version ${version}, expected 50.`,
      version,
    );
  }
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema51Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    Effect.gen(function* () {
      yield* runMigrations(
        [V51_VERIFICATION_V2_CONSUMER_RECONCILIATION_MIGRATION],
        { allowOfflineOnly: true },
      );
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 51) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-51 disposable fixture upgrade ended at user_version ${version}, expected 51.`,
      version,
    );
  }
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema52Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    Effect.gen(function* () {
      yield* runMigrations([V52_WORK_CONTRACT_REVISION_MIGRATION], {
        allowOfflineOnly: true,
      });
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 52) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-52 disposable fixture upgrade ended at user_version ${version}, expected 52.`,
      version,
    );
  }
  const database = new DatabaseSync(databaseFilename, { readOnly: true });
  try {
    if (database.prepare("PRAGMA foreign_key_check").all().length > 0) {
      throw new Schema42TestDatabaseSetupError(
        "SCHEMA42_SETUP_FAILED",
        "Schema-52 disposable fixture upgrade produced foreign-key violations.",
        52,
      );
    }
  } finally {
    database.close();
  }
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema53Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    Effect.gen(function* () {
      yield* runMigrations([V53_CANONICAL_OWNERSHIP_CARVEOUTS_MIGRATION], {
        allowOfflineOnly: true,
      });
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 53) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-53 disposable fixture upgrade ended at user_version ${version}, expected 53.`,
      version,
    );
  }
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema54Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    Effect.gen(function* () {
      yield* runMigrations(
        [V54_NATIVE_PROCESS_MODE_NO_EFFECT_DENIAL_MIGRATION],
        {
          allowOfflineOnly: true,
        },
      );
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 54) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-54 disposable fixture upgrade ended at user_version ${version}, expected 54.`,
      version,
    );
  }
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema55Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    Effect.gen(function* () {
      yield* runMigrations([V55_SESSION_CAUSAL_PROVENANCE_MIGRATION], {
        allowOfflineOnly: true,
      });
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 55) {
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-55 disposable fixture upgrade ended at user_version ${version}, expected 55.`,
      version,
    );
  }
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema56Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    runMigrations([V56_LINUX_WORKSPACE_NETWORK_V2_MIGRATION], {
      allowOfflineOnly: true,
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 56)
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Schema-56 disposable fixture upgrade ended at user_version ${version}, expected 56.`,
      version,
    );
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema57Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    runMigrations([V57_WORKSPACE_SANDBOX_AUTHORIZATION_MIGRATION], {
      allowOfflineOnly: true,
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 57) throw new Error(`Schema-57 fixture ended at ${version}`);
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema58Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    runMigrations([V58_WORKSPACE_PERMISSION_MODE_MIGRATION], {
      allowOfflineOnly: true,
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 58) throw new Error(`Schema-58 fixture ended at ${version}`);
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema59Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    runMigrations([V59_RELEASE_LINEAGE_AND_SEALING_MIGRATION], {
      allowOfflineOnly: true,
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 59) throw new Error(`Schema-59 fixture ended at ${version}`);
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema60Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    runMigrations([V60_SEMANTIC_CPU_AND_DREAMING_MIGRATION], {
      allowOfflineOnly: true,
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 60) throw new Error(`Schema-60 fixture ended at ${version}`);
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema61Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    runMigrations([V61_LONG_HORIZON_AUTONOMY_MIGRATION], {
      allowOfflineOnly: true,
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 61) throw new Error(`Schema-61 fixture ended at ${version}`);
  await checkpointSqlite(databaseFilename);
};

export const upgradeSchema62Suffix = async (
  databaseFilename: string,
): Promise<void> => {
  await runPrimary(
    databaseFilename,
    runMigrations([V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION], {
      allowOfflineOnly: true,
    }),
  );
  const version = await readUserVersion(databaseFilename);
  if (version !== 62) throw new Error(`Schema-62 fixture ended at ${version}`);
  await checkpointSqlite(databaseFilename);
};

/** Strictly upgrades a disposable, already-qualified schema-44 image through
 * the same offline suffix used by current-schema test fixtures. */
export const upgradeSchema44ToCurrentTestDatabase = async (input: {
  readonly databaseFilename: string;
}): Promise<void> => {
  const sourceVersion = await readUserVersion(input.databaseFilename);
  if (sourceVersion !== 44) {
    throw new Error(
      `Schema-44-to-current fixture upgrade requires exact source 44; found ${sourceVersion}.`,
    );
  }
  await upgradeSchema45Suffix(input.databaseFilename);
  await upgradeSchema46Suffix(input.databaseFilename);
  await upgradeSchema47Suffix(input.databaseFilename);
  await upgradeSchema48Suffix(input.databaseFilename);
  await upgradeSchema50Suffix(input.databaseFilename);
  await upgradeSchema51Suffix(input.databaseFilename);
  await upgradeSchema52Suffix(input.databaseFilename);
  await upgradeSchema53Suffix(input.databaseFilename);
  await upgradeSchema54Suffix(input.databaseFilename);
  await upgradeSchema55Suffix(input.databaseFilename);
  await upgradeSchema56Suffix(input.databaseFilename);
  await upgradeSchema57Suffix(input.databaseFilename);
  await upgradeSchema58Suffix(input.databaseFilename);
  await upgradeSchema59Suffix(input.databaseFilename);
  await upgradeSchema60Suffix(input.databaseFilename);
  await upgradeSchema61Suffix(input.databaseFilename);
  await upgradeSchema62Suffix(input.databaseFilename);

  const database = new DatabaseSync(input.databaseFilename, { readOnly: true });
  try {
    const version = Number(
      (
        database.prepare("PRAGMA user_version").get() as {
          user_version: number;
        }
      ).user_version,
    );
    if (version !== CURRENT_SCHEMA_VERSION) {
      throw new Error(
        `Schema-44-to-current fixture upgrade ended at ${version}, expected ${CURRENT_SCHEMA_VERSION}.`,
      );
    }
    const violations = database
      .prepare("PRAGMA foreign_key_check")
      .all() as Array<Record<string, unknown>>;
    if (violations.length > 0) {
      throw new Error(
        `Schema-current fixture has foreign-key violations: ${JSON.stringify(violations.slice(0, 8))}`,
      );
    }
    const projects = database
      .prepare(
        `SELECT p.project_id, COALESCE(s.last_sequence, 0) AS max_event_sequence
           FROM projects p LEFT JOIN project_event_sequences s USING (project_id)
           ORDER BY p.project_id`,
      )
      .all() as Array<{ project_id: string; max_event_sequence: number }>;
    const highwaters = database
      .prepare(
        `SELECT project_id, max_event_sequence, captured_at, fact_digest
           FROM verification_conclusion_v2_activation_highwaters ORDER BY project_id`,
      )
      .all() as Array<{
      project_id: string;
      max_event_sequence: number;
      captured_at: string;
      fact_digest: string;
    }>;
    if (
      highwaters.length !== projects.length ||
      highwaters.some((highwater, index) => {
        const project = projects[index];
        const expectedFact =
          project === undefined
            ? undefined
            : makeV51ActivationHighwaterFact(
                project.project_id,
                Number(project.max_event_sequence),
                highwater.captured_at,
              );
        return (
          project === undefined ||
          highwater.project_id !== project.project_id ||
          Number(highwater.max_event_sequence) !==
            Number(project.max_event_sequence) ||
          highwater.captured_at.length !== 24 ||
          !/^[0-9a-f]{64}$/u.test(highwater.fact_digest) ||
          highwater.fact_digest !== expectedFact?.factDigest
        );
      })
    ) {
      throw new Error(
        `P51 highwater facts do not match the schema-51 project/event frontier: ${JSON.stringify({ projects, highwaters })}`,
      );
    }
  } finally {
    database.close();
  }
  await checkpointSqlite(input.databaseFilename);
};
