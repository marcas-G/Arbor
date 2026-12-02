import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  createV39PrivateTestFile,
  isWindowsPathQualificationEnabled,
  makeV39PrivateTestDirectory,
  removeV39PrivateTestDirectory,
  setPrivateWindowsAcl,
  windowsAclQualificationAvailable,
  windowsTestEnvironment,
} from "../../../tests/support/windows-deployment-qualification.js";
import { layer } from "../src/client.js";
import { validateProtectedDirectory } from "../src/database-writer-lock.js";
import { runV39SqliteMaintenance } from "../src/maintenance-adapter.js";
import { runMigrations } from "../src/migrate.js";
import * as migrations from "../src/migrations.js";
import type { WindowsSecurityQueryExecutor } from "../src/windows-security.js";

export const crossPlatformPathQualificationAvailable =
  isWindowsPathQualificationEnabled(
    process.platform,
    windowsAclQualificationAvailable(),
  );

export const windowsAclQualificationReady =
  process.platform === "win32" && windowsAclQualificationAvailable();

export const inheritedTempQualificationAvailable = (() => {
  const directory = mkdtempSync(join(tmpdir(), "arbor-p39-temp-probe-"));
  try {
    if (process.platform !== "win32") chmodSync(directory, 0o700);
    return validateProtectedDirectory(directory);
  } finally {
    removeV39PrivateTestDirectory(directory);
  }
})();

export const executorWithScriptTransform =
  (transform: (script: string) => string): WindowsSecurityQueryExecutor =>
  (command, args, options) => {
    const script = args.at(-1);
    if (script === undefined) {
      throw new Error("Reconciliation probe script is missing");
    }
    const transformed = transform(script);
    if (transformed === script) {
      throw new Error("Reconciliation probe script transform did not match");
    }
    return execFileSync(command, [...args.slice(0, -1), transformed], {
      ...options,
      env: windowsTestEnvironment(),
    });
  };

export const addEveryoneWriterAce = (filename: string): void => {
  execFileSync("icacls.exe", [filename, "/grant", "*S-1-1-0:(W)", "/C", "/Q"], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
    env: windowsTestEnvironment(),
  });
};

const checkpointSqlite = (filename: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          const rows = yield* sql.unsafe<{ busy: number }>(
            "PRAGMA wal_checkpoint(TRUNCATE)",
          );
          if (Number(rows[0]?.busy ?? 0) !== 0) {
            throw new Error("Reality test template WAL checkpoint is busy.");
          }
        }),
        layer({ filename }),
      ),
    ),
  );

export const createMaintenanceClientRunner = () => {
  let templateDirectory: string | undefined;
  let templateFilename: string | undefined;
  let templateSidecarFilename: string | undefined;

  const prepareTemplate = async () => {
    templateDirectory = makeV39PrivateTestDirectory(
      process.cwd(),
      ".p39-reality-proof-template-",
    );
    templateFilename = join(templateDirectory, "primary.sqlite");
    templateSidecarFilename = join(templateDirectory, "p39-report.sqlite");
    createV39PrivateTestFile(templateFilename);
    await Effect.runPromise(
      Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            yield* runMigrations(migrations.V38_MIGRATIONS);
          }),
          layer({ filename: templateFilename }),
        ),
      ),
    );
    await Effect.runPromise(
      runV39SqliteMaintenance({
        primaryFilename: templateFilename,
        sidecarFilename: templateSidecarFilename,
        protectedStoreFilenames: [],
      }),
    );
    await checkpointSqlite(templateFilename);
    await checkpointSqlite(templateSidecarFilename);
  };

  const cleanupTemplate = () => {
    if (templateDirectory !== undefined) {
      removeV39PrivateTestDirectory(templateDirectory);
    }
  };

  const withMaintenanceClient = async <A>(
    program: Effect.Effect<A, unknown, SqlClient>,
  ) => {
    const directory = makeV39PrivateTestDirectory(
      process.cwd(),
      ".p39-reality-proof-clone-",
    );
    const filename = join(directory, "primary.sqlite");
    const sidecarFilename = join(directory, "p39-report.sqlite");
    try {
      if (
        templateFilename === undefined ||
        templateSidecarFilename === undefined
      ) {
        throw new Error("Reality test template was not prepared.");
      }
      copyFileSync(templateFilename, filename);
      setPrivateWindowsAcl(filename, "file");
      copyFileSync(templateSidecarFilename, sidecarFilename);
      setPrivateWindowsAcl(sidecarFilename, "file");
      return await Effect.runPromise(
        Effect.scoped(Effect.provide(program, layer({ filename }))),
      );
    } finally {
      removeV39PrivateTestDirectory(directory);
    }
  };

  return { prepareTemplate, cleanupTemplate, withMaintenanceClient };
};

export const withClient = <A>(program: Effect.Effect<A, unknown, SqlClient>) =>
  Effect.runPromise(Effect.provide(program, layer({ filename: ":memory:" })));

export const getReconciliationMigration = () =>
  (
    migrations as typeof migrations & {
      readonly V39_RECONCILIATION_MIGRATION?: {
        readonly id: number;
        readonly name: string;
        readonly sql: string;
        readonly foreignKeysOff?: boolean;
      };
    }
  ).V39_RECONCILIATION_MIGRATION;
