import { copyFileSync, mkdtempSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import {
  CURRENT_SCHEMA_VERSION,
  runMigrations,
  V38_MIGRATIONS,
} from "../../adapters/persistence-sqlite/src/index.js";
import {
  createSchema42PrivateTestDirectory,
  ensurePrivateDirectory,
  hasValidCurrentSchemaTemplate,
  resolveSchema42TempParent,
  Schema42TestDatabaseSetupError,
  tryCloneCurrentSchemaFromTemplate,
  writeCurrentSchemaTemplateFiles,
} from "./schema44-database/temp-root.js";
import {
  type BeforeOfflineMaintenanceHook,
  readUserVersion,
  runPrimary,
  upgradeSchema42TestDatabase,
  upgradeSchema44TestDatabase,
  upgradeSchema45Suffix,
  upgradeSchema46Suffix,
  upgradeSchema47Suffix,
  upgradeSchema48Suffix,
  upgradeSchema50Suffix,
  upgradeSchema51Suffix,
  upgradeSchema52Suffix,
  upgradeSchema53Suffix,
  upgradeSchema54Suffix,
  upgradeSchema55Suffix,
  upgradeSchema56Suffix,
  upgradeSchema57Suffix,
  upgradeSchema58Suffix,
  upgradeSchema59Suffix,
  upgradeSchema60Suffix,
  upgradeSchema61Suffix,
  upgradeSchema62Suffix,
} from "./schema44-database/upgrades.js";
import {
  createV39PrivateTestFile,
  removeV39PrivateTestDirectory,
  setPrivateWindowsAcl,
} from "./windows-deployment-qualification.js";

export {
  copySchema44RowsIntoSchema38Seed as copySchema44RowsIntoP38Seed,
  createHistoricalSchema32TestImage as createP32HistoricalTestImage,
  createSchema32MigrationBaseline as createP32MigrationBaseline,
} from "./schema44-database/historical-copy.js";
export {
  CURRENT_SCHEMA_TEMPLATE_DIR_ENV,
  createSchema42PrivateTestDirectory,
  isSupportedLocalFilesystem,
  PRIVATE_TEST_TEMP_ROOT_ENV as P39_TEST_TEMP_ROOT_ENV,
  resolveSchema42TempParent,
  Schema42TestDatabaseSetupError,
} from "./schema44-database/temp-root.js";
export {
  upgradeSchema42TestDatabase,
  upgradeSchema44TestDatabase,
  upgradeSchema44ToCurrentTestDatabase,
} from "./schema44-database/upgrades.js";

export interface Schema42TestDatabase {
  readonly directory: string;
  readonly databaseFilename: string;
  readonly p39ReportFilename: string;
  readonly cleanup: () => void;
}

export interface Schema42TestDatabaseOptions {
  /** Seeds test-owned legacy rows after the real P38 prefix and before P39. */
  readonly seedV38?: (databaseFilename: string) => Promise<void>;
  readonly prefix?: string;
  /** Optional private parent used by invocation-wide functional templates. */
  readonly parentDirectory?: string;
  /** Test-only pre-P39 path qualification hook for unusually constrained fixtures. */
  readonly beforeP39Maintenance?: BeforeOfflineMaintenanceHook;
  /** Internal target selector for a current schema-44 runtime fixture. */
  readonly targetSchemaVersion?:
    | 42
    | 44
    | 45
    | 46
    | 47
    | 48
    | 50
    | 51
    | 52
    | 53
    | 54
    | 55
    | 56
    | 57
    | 58
    | 59
    | 60
    | 61
    | 62;
}

export interface Schema42TestDatabaseFactory {
  /** Copies the closed trusted template into a new, independent SQLite file. */
  readonly create: () => Schema42TestDatabase;
  /** Removes the trusted template after all clones have been cleaned up. */
  readonly cleanup: () => void;
}

export type Schema44TestDatabase = Schema42TestDatabase;
export type Schema44TestDatabaseOptions = Schema42TestDatabaseOptions;
export type Schema44TestDatabaseFactory = Schema42TestDatabaseFactory;
export type Schema45TestDatabase = Schema42TestDatabase;
export type Schema45TestDatabaseOptions = Schema42TestDatabaseOptions;
export type Schema45TestDatabaseFactory = Schema42TestDatabaseFactory;
export type Schema46TestDatabase = Schema42TestDatabase;
export type Schema46TestDatabaseOptions = Schema42TestDatabaseOptions;
export type Schema46TestDatabaseFactory = Schema42TestDatabaseFactory;
export type Schema47TestDatabase = Schema42TestDatabase;
export type Schema47TestDatabaseOptions = Schema42TestDatabaseOptions;
export type Schema47TestDatabaseFactory = Schema42TestDatabaseFactory;
export type Schema48TestDatabase = Schema42TestDatabase;
export type Schema48TestDatabaseOptions = Schema42TestDatabaseOptions;
export type Schema48TestDatabaseFactory = Schema42TestDatabaseFactory;
export type Schema50TestDatabase = Schema42TestDatabase;
export type Schema50TestDatabaseOptions = Schema42TestDatabaseOptions;
export type Schema50TestDatabaseFactory = Schema42TestDatabaseFactory;
export type Schema51TestDatabase = Schema42TestDatabase;
export type Schema51TestDatabaseOptions = Schema42TestDatabaseOptions;
export type Schema51TestDatabaseFactory = Schema42TestDatabaseFactory;
export type CurrentSchemaTestDatabase = Schema42TestDatabase;
export type CurrentSchemaTestDatabaseOptions = Omit<
  Schema42TestDatabaseOptions,
  "targetSchemaVersion"
>;
export type CurrentSchemaTestDatabaseFactory = Schema42TestDatabaseFactory;

const defaultDirectoryPrefix = (
  targetSchemaVersion: Schema42TestDatabaseOptions["targetSchemaVersion"],
  kind: "test" | "template" | "clone",
): string => {
  if (
    targetSchemaVersion === 45 ||
    targetSchemaVersion === 46 ||
    targetSchemaVersion === 47 ||
    targetSchemaVersion === 48 ||
    targetSchemaVersion === 50 ||
    targetSchemaVersion === 51 ||
    targetSchemaVersion === 52 ||
    targetSchemaVersion === 53 ||
    targetSchemaVersion === 54 ||
    targetSchemaVersion === 55 ||
    targetSchemaVersion === 56 ||
    targetSchemaVersion === 57 ||
    targetSchemaVersion === 58 ||
    targetSchemaVersion === 59 ||
    targetSchemaVersion === 60 ||
    targetSchemaVersion === 61 ||
    targetSchemaVersion === 62
  ) {
    return `arbor-schema${targetSchemaVersion}-${kind}-`;
  }
  return targetSchemaVersion === 44
    ? `arbor-schema44-${kind}-`
    : `arbor-schema42-${kind}-`;
};

const runTargetSuffixes = async (
  databaseFilename: string,
  p39ReportFilename: string,
  options: Schema42TestDatabaseOptions,
): Promise<void> => {
  const target = options.targetSchemaVersion;
  if (target !== undefined && target >= 45 && target <= 62) {
    await upgradeSchema44TestDatabase({
      databaseFilename,
      p39ReportFilename,
      beforeP39Maintenance: options.beforeP39Maintenance,
    });
    await upgradeSchema45Suffix(databaseFilename);
    if (target >= 46) await upgradeSchema46Suffix(databaseFilename);
    if (target >= 47) await upgradeSchema47Suffix(databaseFilename);
    if (target >= 48) await upgradeSchema48Suffix(databaseFilename);
    if (target >= 50) await upgradeSchema50Suffix(databaseFilename);
    if (target >= 51) await upgradeSchema51Suffix(databaseFilename);
    if (target >= 52) await upgradeSchema52Suffix(databaseFilename);
    if (target >= 53) await upgradeSchema53Suffix(databaseFilename);
    if (target >= 54) await upgradeSchema54Suffix(databaseFilename);
    if (target >= 55) await upgradeSchema55Suffix(databaseFilename);
    if (target >= 56) await upgradeSchema56Suffix(databaseFilename);
    if (target >= 57) await upgradeSchema57Suffix(databaseFilename);
    if (target >= 58) await upgradeSchema58Suffix(databaseFilename);
    if (target >= 59) await upgradeSchema59Suffix(databaseFilename);
    if (target >= 60) await upgradeSchema60Suffix(databaseFilename);
    if (target >= 61) await upgradeSchema61Suffix(databaseFilename);
    if (target >= 62) await upgradeSchema62Suffix(databaseFilename);
    return;
  }
  if (target === 44) {
    await upgradeSchema44TestDatabase({
      databaseFilename,
      p39ReportFilename,
      beforeP39Maintenance: options.beforeP39Maintenance,
    });
    return;
  }
  await upgradeSchema42TestDatabase({
    databaseFilename,
    p39ReportFilename,
    beforeP39Maintenance: options.beforeP39Maintenance,
  });
};

const buildSchemaDatabaseInternal = async (
  options: Schema42TestDatabaseOptions,
  allowTemplateCache: boolean,
): Promise<Schema42TestDatabase> => {
  const parentDirectory = resolveSchema42TempParent(options.parentDirectory);
  const directory = createSchema42PrivateTestDirectory(
    parentDirectory,
    options.prefix ??
      defaultDirectoryPrefix(options.targetSchemaVersion, "test"),
  );
  const databaseFilename = join(directory, "primary.sqlite");
  const p39ReportFilename = join(directory, "p39-report.sqlite");
  let retained = false;

  try {
    const canFastCloneCurrentSchema =
      allowTemplateCache &&
      options.seedV38 === undefined &&
      options.beforeP39Maintenance === undefined &&
      options.targetSchemaVersion === CURRENT_SCHEMA_VERSION;
    if (
      canFastCloneCurrentSchema &&
      (await tryCloneCurrentSchemaFromTemplate({
        targetDirectory: directory,
        databaseFilename,
        p39ReportFilename,
        readUserVersion,
      }))
    ) {
      retained = true;
      return {
        directory,
        databaseFilename,
        p39ReportFilename,
        cleanup: () => removeV39PrivateTestDirectory(directory),
      };
    }

    createV39PrivateTestFile(databaseFilename);
    await runPrimary(
      databaseFilename,
      Effect.gen(function* () {
        yield* runMigrations(V38_MIGRATIONS);
      }),
    );
    if (options.seedV38 !== undefined) {
      await options.seedV38(databaseFilename);
    }

    await runTargetSuffixes(databaseFilename, p39ReportFilename, options);
    const expectedVersion = options.targetSchemaVersion ?? 42;
    const version = await readUserVersion(databaseFilename);
    if (version !== expectedVersion) {
      throw new Error(`Schema-${expectedVersion} upgrade verification failed.`);
    }

    retained = true;
    return {
      directory,
      databaseFilename,
      p39ReportFilename,
      cleanup: () => removeV39PrivateTestDirectory(directory),
    };
  } catch (cause) {
    if (cause instanceof Schema42TestDatabaseSetupError) throw cause;
    const version = await readUserVersion(databaseFilename).catch(
      () => undefined,
    );
    throw new Schema42TestDatabaseSetupError(
      "SCHEMA42_SETUP_FAILED",
      `Could not prepare the schema-42 test database${version === undefined ? "" : `; it remains at user_version ${version}`}.`,
      version,
      { cause },
    );
  } finally {
    if (!retained) removeV39PrivateTestDirectory(directory);
  }
};

/**
 * Creates a disposable, real SQLite database through the only approved test
 * path for the schema-42 runtime shape: ordinary P38, privileged P39
 * maintenance with a separate report database, then standalone P40/P41/P42.
 * A P39 deployment refusal is surfaced explicitly; this helper never fakes a
 * later user_version or substitutes descriptor SQL.
 */
export const createSchema42TestDatabase = async (
  options: Schema42TestDatabaseOptions = {},
): Promise<Schema42TestDatabase> => buildSchemaDatabaseInternal(options, true);

/** Prebuilds one closed current-schema template into `templateDirectory` when
 * not already present, enabling fast `copyFileSync` cloning across tests. */
export const prepareCurrentSchemaTemplateDirectory = async (
  templateDirectory: string,
): Promise<void> => {
  if (hasValidCurrentSchemaTemplate(templateDirectory)) {
    return;
  }
  const resolvedTarget = resolve(templateDirectory);
  const stagingParent = ensurePrivateDirectory(dirname(resolvedTarget));
  const staging = mkdtempSync(
    join(stagingParent, "arbor-schema-template-staging-"),
  );
  setPrivateWindowsAcl(staging, "directory");
  let built: Schema42TestDatabase | undefined;
  try {
    built = await buildSchemaDatabaseInternal(
      {
        parentDirectory: staging,
        prefix: "build-",
        targetSchemaVersion: CURRENT_SCHEMA_VERSION,
      },
      false,
    );
    writeCurrentSchemaTemplateFiles({
      sourceDatabaseFilename: built.databaseFilename,
      sourceReportFilename: built.p39ReportFilename,
      targetDirectory: resolvedTarget,
    });
  } finally {
    built?.cleanup();
    removeV39PrivateTestDirectory(staging);
  }
};

export const createSchema44TestDatabase = (
  options: Schema44TestDatabaseOptions = {},
): Promise<Schema44TestDatabase> =>
  createSchema42TestDatabase({ ...options, targetSchemaVersion: 44 });

export const createSchema45TestDatabase = (
  options: Schema45TestDatabaseOptions = {},
): Promise<Schema45TestDatabase> =>
  createSchema42TestDatabase({ ...options, targetSchemaVersion: 45 });

export const createSchema46TestDatabase = (
  options: Schema46TestDatabaseOptions = {},
): Promise<Schema46TestDatabase> =>
  createSchema42TestDatabase({ ...options, targetSchemaVersion: 46 });

export const createSchema47TestDatabase = (
  options: Schema47TestDatabaseOptions = {},
): Promise<Schema47TestDatabase> =>
  createSchema42TestDatabase({ ...options, targetSchemaVersion: 47 });

export const createSchema48TestDatabase = (
  options: Schema48TestDatabaseOptions = {},
): Promise<Schema48TestDatabase> =>
  createSchema42TestDatabase({ ...options, targetSchemaVersion: 48 });

export const createSchema50TestDatabase = (
  options: Schema50TestDatabaseOptions = {},
): Promise<Schema50TestDatabase> =>
  createSchema42TestDatabase({ ...options, targetSchemaVersion: 50 });

export const createSchema51TestDatabase = (
  options: Schema51TestDatabaseOptions = {},
): Promise<Schema51TestDatabase> =>
  createSchema42TestDatabase({ ...options, targetSchemaVersion: 51 });

/**
 * Creates a disposable database at the production composition's current
 * schema. Ordinary runtime tests should use this instead of pinning a
 * historical schema number; historical upgrade/replay tests must continue to
 * request their exact source version explicitly.
 */
export const createCurrentSchemaTestDatabase = (
  options: CurrentSchemaTestDatabaseOptions = {},
): Promise<CurrentSchemaTestDatabase> =>
  createSchema42TestDatabase({
    ...options,
    targetSchemaVersion: CURRENT_SCHEMA_VERSION,
  });

/**
 * Builds the trusted schema-42/P39 template once for a test suite. Each case
 * gets a separate real SQLite file and P39 report sidecar copied only after
 * the template connections have closed. This avoids repeating privileged P39
 * setup without manufacturing user_version or migration SQL.
 */
export const createSchema42TestDatabaseFactory = async (
  options: Schema42TestDatabaseOptions = {},
): Promise<Schema42TestDatabaseFactory> => {
  const template = await createSchema42TestDatabase({
    ...options,
    prefix:
      options.prefix ??
      defaultDirectoryPrefix(options.targetSchemaVersion, "template"),
  });
  let cleanedUp = false;
  const cloneDirectories = new Set<string>();

  return {
    create: () => {
      if (cleanedUp) {
        throw new Error(
          "Cannot create a schema-42 test database after its factory was cleaned up.",
        );
      }
      const directory = createSchema42PrivateTestDirectory(
        resolveSchema42TempParent(options.parentDirectory),
        defaultDirectoryPrefix(options.targetSchemaVersion, "clone"),
      );
      const databaseFilename = join(directory, "primary.sqlite");
      const p39ReportFilename = join(directory, "p39-report.sqlite");
      try {
        copyFileSync(template.databaseFilename, databaseFilename);
        setPrivateWindowsAcl(databaseFilename, "file");
        copyFileSync(template.p39ReportFilename, p39ReportFilename);
        setPrivateWindowsAcl(p39ReportFilename, "file");
        cloneDirectories.add(directory);
        let cloneCleanedUp = false;
        return {
          directory,
          databaseFilename,
          p39ReportFilename,
          cleanup: () => {
            if (cloneCleanedUp) return;
            cloneCleanedUp = true;
            cloneDirectories.delete(directory);
            removeV39PrivateTestDirectory(directory);
          },
        };
      } catch (cause) {
        removeV39PrivateTestDirectory(directory);
        throw cause;
      }
    },
    cleanup: () => {
      if (cleanedUp) return;
      cleanedUp = true;
      for (const directory of cloneDirectories) {
        removeV39PrivateTestDirectory(directory);
      }
      cloneDirectories.clear();
      template.cleanup();
    },
  };
};

export const createSchema44TestDatabaseFactory = (
  options: Schema44TestDatabaseOptions = {},
): Promise<Schema44TestDatabaseFactory> =>
  createSchema42TestDatabaseFactory({ ...options, targetSchemaVersion: 44 });

export const createSchema45TestDatabaseFactory = (
  options: Schema45TestDatabaseOptions = {},
): Promise<Schema45TestDatabaseFactory> =>
  createSchema42TestDatabaseFactory({ ...options, targetSchemaVersion: 45 });

export const createSchema46TestDatabaseFactory = (
  options: Schema46TestDatabaseOptions = {},
): Promise<Schema46TestDatabaseFactory> =>
  createSchema42TestDatabaseFactory({ ...options, targetSchemaVersion: 46 });

export const createSchema47TestDatabaseFactory = (
  options: Schema47TestDatabaseOptions = {},
): Promise<Schema47TestDatabaseFactory> =>
  createSchema42TestDatabaseFactory({ ...options, targetSchemaVersion: 47 });

export const createSchema48TestDatabaseFactory = (
  options: Schema48TestDatabaseOptions = {},
): Promise<Schema48TestDatabaseFactory> =>
  createSchema42TestDatabaseFactory({ ...options, targetSchemaVersion: 48 });

export const createSchema50TestDatabaseFactory = (
  options: Schema50TestDatabaseOptions = {},
): Promise<Schema50TestDatabaseFactory> =>
  createSchema42TestDatabaseFactory({ ...options, targetSchemaVersion: 50 });

export const createSchema51TestDatabaseFactory = (
  options: Schema51TestDatabaseOptions = {},
): Promise<Schema51TestDatabaseFactory> =>
  createSchema42TestDatabaseFactory({ ...options, targetSchemaVersion: 51 });

/** Clone factory counterpart of {@link createCurrentSchemaTestDatabase}. */
export const createCurrentSchemaTestDatabaseFactory = (
  options: CurrentSchemaTestDatabaseOptions = {},
): Promise<CurrentSchemaTestDatabaseFactory> =>
  createSchema42TestDatabaseFactory({
    ...options,
    targetSchemaVersion: CURRENT_SCHEMA_VERSION,
  });

/** Runs one test case with its own cloned database and always removes it. */
export const withSchema44TestDatabase = async <A>(
  factory: Schema44TestDatabaseFactory,
  use: (database: Schema42TestDatabase) => Promise<A>,
): Promise<A> => {
  const database = factory.create();
  try {
    return await use(database);
  } finally {
    database.cleanup();
  }
};

export const withSchema42TestDatabase = async <A>(
  factory: Schema42TestDatabaseFactory,
  use: (database: Schema42TestDatabase) => Promise<A>,
): Promise<A> => {
  const database = factory.create();
  try {
    return await use(database);
  } finally {
    database.cleanup();
  }
};
