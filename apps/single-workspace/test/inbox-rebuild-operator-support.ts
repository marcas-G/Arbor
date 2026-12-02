import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  databaseWriterLockFilename,
  RetryVerificationOriginRepositoryLive,
  layer as sqliteLayer,
  TransactionPortLive,
  V39_REPORT_APPLICATION_ID,
  V39_REPORT_USER_VERSION,
} from "@arbor/persistence-sqlite";
import {
  RetryVerificationOriginRepository,
  sha256Hex,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { expect } from "vitest";
import { validateP6InboxManifestText } from "../src/maintenance/inbox-rebuild-operator.js";
import { logicalSqliteDigest } from "../src/maintenance/schema-upgrade-manifest.js";
import { viewQueryFaceWithRetryAvailability } from "../src/transport/composition.js";
import {
  cleanupProcessTreeUntilDeadline,
  runTaskkillHelperWithTimeout,
  type TaskkillHelperControl,
  withTimeout,
} from "./inbox-rebuild-operator-process.js";

/** Child-process env shared by every operator CLI launcher below: the
 * Windows PowerShell module path must be pinned so spawned Node children do
 * not inherit a host session's PSModulePath (taskkill/PowerShell probing). */
const operatorChildEnv = (): NodeJS.ProcessEnv => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => key.toLowerCase() !== "psmodulepath",
    ),
  ) as NodeJS.ProcessEnv;
  const systemRoot = env.WINDIR ?? env.SystemRoot ?? "C:\\Windows";
  env.PSModulePath = join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "Modules",
  );
  return env;
};

/** Manifest record-kind sequence for the resume/drift assertions. */
export const manifestRecordKinds = (text: string): ReadonlyArray<string> =>
  validateP6InboxManifestText(text).map(({ record }) => String(record.kind));

/** Read-only SQLite access with guaranteed close. */
export const withReadOnlyDatabase = <A>(
  filename: string,
  read: (database: DatabaseSync) => A,
): A => {
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    return read(database);
  } finally {
    database.close();
  }
};

export const runOperatorCli = async (
  cli: string,
  database: string,
  p39Sidecar: string,
  manifest: string,
  resume: boolean,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<{ readonly code: number | null; readonly output: string }> => {
  const args = [
    cli,
    "--database",
    database,
    "--p39-sidecar",
    p39Sidecar,
    "--manifest",
    manifest,
  ];
  if (resume) args.push("--resume");
  return new Promise((resolveRun, reject) => {
    const startedAt = Date.now();
    const env = operatorChildEnv();
    Object.assign(env, extraEnv);
    const processChild = spawn(process.execPath, args, {
      cwd: process.cwd(),
      windowsHide: true,
      env,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    processChild.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    processChild.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const childClosed = new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveClosed) =>
      processChild.once("close", (code, signal) =>
        resolveClosed({ code, signal }),
      ),
    );
    const timeout = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      const pid = processChild.pid;
      void (async () => {
        const cleanupStartedAt = performance.now();
        const cleanup = await cleanupProcessTreeUntilDeadline({
          totalDeadlineMs: 30_000,
          retryDelayMs: 250,
          now: () => performance.now(),
          killTree: async (remainingMs) => {
            if (pid === undefined)
              return {
                exitCode: null,
                helperStopped: true,
                error: "child PID unavailable",
              };
            if (process.platform !== "win32") {
              const killed = processChild.kill("SIGTERM");
              return killed
                ? { exitCode: 0, helperStopped: true }
                : {
                    exitCode: null,
                    helperStopped: true,
                    error: "SIGTERM request failed",
                  };
            }
            if (remainingMs < 2)
              return {
                exitCode: null,
                helperStopped: true,
                error: "cleanup budget exhausted before taskkill could run",
              };
            const treeKill = spawn(
              "taskkill.exe",
              ["/PID", String(pid), "/T", "/F"],
              { windowsHide: true, stdio: "ignore" },
            );
            let spawnError: string | undefined;
            const helper: TaskkillHelperControl = {
              exited: new Promise((resolveExit) => {
                treeKill.once("close", (code) =>
                  resolveExit({
                    exitCode: code,
                    ...(spawnError === undefined ? {} : { error: spawnError }),
                  }),
                );
                treeKill.once("error", (cause) => {
                  spawnError = `taskkill spawn failed: ${String(cause)}`;
                });
              }),
              terminate: () => treeKill.kill("SIGTERM"),
            };
            const commandDeadlineMs = Math.max(
              1,
              Math.floor(remainingMs * 0.6),
            );
            const terminateDeadlineMs = Math.max(
              1,
              remainingMs - commandDeadlineMs,
            );
            return runTaskkillHelperWithTimeout(
              helper,
              commandDeadlineMs,
              terminateDeadlineMs,
            );
          },
          waitForDirectExit: async (remainingMs) => {
            const result = await withTimeout(childClosed, remainingMs);
            return !result.timedOut;
          },
          isRootAlive: () => {
            if (pid === undefined) return true;
            try {
              process.kill(pid, 0);
              return true;
            } catch (cause) {
              const code =
                typeof cause === "object" && cause !== null && "code" in cause
                  ? String((cause as { code?: unknown }).code)
                  : "unknown";
              return code !== "ESRCH" && code !== "EINVAL";
            }
          },
          sleep: (durationMs) =>
            new Promise((resolveSleep) => setTimeout(resolveSleep, durationMs)),
        });
        settled = true;
        clearTimeout(timeout);
        reject(
          new Error(
            `P6 CLI timeout pid=${pid ?? "unknown"} elapsedMs=${Date.now() - startedAt} ` +
              `cleanupMs=${Math.round(performance.now() - cleanupStartedAt)} ` +
              `cleanupConfirmed=${cleanup.confirmed} attempts=${cleanup.attempts} ` +
              `taskkillHelperStopped=${cleanup.helperStopped} ` +
              `lastTaskkillExit=${cleanup.lastTaskkillExit ?? "null"} ` +
              `lastTaskkillError=${cleanup.lastTaskkillError ?? "none"} ` +
              `directExited=${cleanup.directExited} rootAlive=${cleanup.rootAlive} ` +
              `stdout=${stdout.slice(-4000)} stderr=${stderr.slice(-4000)}`,
          ),
        );
      })();
    }, 180_000);
    timeout.unref();
    processChild.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    });
    void childClosed.then(({ code, signal }) => {
      if (settled || timedOut) return;
      settled = true;
      clearTimeout(timeout);
      resolveRun({
        code,
        output: `signal=${signal ?? "null"} stdout=${stdout} stderr=${stderr}`,
      });
    });
  });
};

export const stopOperatorCliAtBoundary = async (
  cli: string,
  database: string,
  p39Sidecar: string,
  manifest: string,
  boundary: "created" | "prepared" | "database-committed",
): Promise<{ readonly code: number | null; readonly output: string }> => {
  const args = [
    cli,
    "--database",
    database,
    "--p39-sidecar",
    p39Sidecar,
    "--manifest",
    manifest,
  ];
  const env = operatorChildEnv();
  env.NODE_ENV = "test";
  env.ARBOR_P6_TEST_HOLD_BOUNDARY = boundary;
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    windowsHide: true,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  const closed = new Promise<number | null>((resolveClose) =>
    child.once("close", resolveClose),
  );
  try {
    await waitForOutput(
      child,
      `INBOX_REBUILD_TEST_BOUNDARY:${boundary}\n`,
      120_000,
    );
  } catch (cause) {
    throw new Error(`${String(cause)} ${output}`);
  }
  child.kill();
  return { code: await closed, output };
};

export const startOperatorCliPausedAtMaintenance = async (
  repositoryRoot: string,
  cli: string,
  database: string,
  p39Sidecar: string,
  manifest: string,
): Promise<{
  readonly child: ChildProcessWithoutNullStreams;
  readonly close: Promise<number | null>;
  readonly getOutput: () => string;
}> => {
  const env = operatorChildEnv();
  env.NODE_ENV = "test";
  env.ARBOR_P6_TEST_HOLD_BOUNDARY = "before-p39";
  const child = spawn(
    process.execPath,
    [
      cli,
      "--database",
      database,
      "--p39-sidecar",
      p39Sidecar,
      "--manifest",
      manifest,
    ],
    {
      cwd: repositoryRoot,
      windowsHide: true,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  const close = new Promise<number | null>((resolveClose) =>
    child.once("close", resolveClose),
  );
  try {
    await waitForOutput(
      child,
      "INBOX_REBUILD_TEST_BOUNDARY:before-p39\n",
      120_000,
    );
  } catch (cause) {
    throw new Error(`${String(cause)} ${output}`);
  }
  return { child, close, getOutput: () => output };
};

export const raceOperatorSidecar = async (
  repositoryRoot: string,
  cli: string,
  database: string,
  directory: string,
  seedSidecar: string,
): Promise<void> => {
  const racedSidecar = join(directory, "p6-raced-report.sqlite");
  const racedManifest = join(directory, "p6-raced.jsonl");
  // Pre-seed sidecar and writer-lock table so simultaneous process-child racers
  // serialize on BEGIN IMMEDIATE instead of tripping unlocked init DDL races.
  copyFileSync(seedSidecar, racedSidecar);
  const lockPath = databaseWriterLockFilename(database);
  if (typeof lockPath !== "string")
    throw new Error("P39 writer-lock path was unavailable before race");
  const lockDb = new DatabaseSync(lockPath);
  try {
    lockDb.exec(
      "CREATE TABLE IF NOT EXISTS p39_writer_lock (lock_id INTEGER PRIMARY KEY CHECK (lock_id = 1)); INSERT OR IGNORE INTO p39_writer_lock(lock_id) VALUES (1);",
    );
  } finally {
    lockDb.close();
  }
  const startRacer = () =>
    startOperatorCliPausedAtMaintenance(
      repositoryRoot,
      cli,
      database,
      racedSidecar,
      racedManifest,
    );
  const racers = await Promise.all([startRacer(), startRacer()]);
  const [racerOne, racerTwo] = racers;
  if (racerOne === undefined || racerTwo === undefined)
    throw new Error("both P6 race processes must be started");
  racerOne.child.stdin.end("release\n");
  racerTwo.child.stdin.end("release\n");
  const raceResults = await Promise.all(
    racers.map(async ({ close, getOutput }) => ({
      code: await close,
      output: getOutput(),
    })),
  );
  expect(
    raceResults.filter(({ code }) => code === 0),
    JSON.stringify(raceResults),
  ).toHaveLength(1);
  expect(
    raceResults.filter(({ code }) => code !== 0),
    JSON.stringify(raceResults),
  ).toHaveLength(1);
  expect(manifestRecordKinds(readFileSync(racedManifest, "utf8"))).toEqual([
    "Created",
    "Prepared",
    "Committed",
  ]);
  withReadOnlyDatabase(racedSidecar, (racedReport) => {
    const scalar = (sql: string) =>
      Object.values(
        racedReport.prepare(sql).get() as Record<string, number>,
      )[0];
    expect(scalar("PRAGMA application_id")).toBe(V39_REPORT_APPLICATION_ID);
    expect(scalar("PRAGMA user_version")).toBe(V39_REPORT_USER_VERSION);
    expect(
      scalar("SELECT COUNT(*) AS count FROM p39_migration_block_reports"),
    ).toBe(0);
  });
};

export const waitForOutput = (
  child: ChildProcessWithoutNullStreams,
  marker: string,
  timeoutMs: number,
): Promise<void> =>
  new Promise((resolveMarker, reject) => {
    let text = "";
    const timeout = setTimeout(
      () => reject(new Error("Maintenance lock holder did not become ready")),
      timeoutMs,
    );
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      text += chunk;
      if (text.includes(marker)) {
        clearTimeout(timeout);
        resolveMarker();
      }
    });
    child.once("error", (cause) => {
      clearTimeout(timeout);
      reject(cause);
    });
    child.once("close", (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timeout);
        reject(
          new Error(
            `Maintenance lock holder exited before readiness (${code}): ${text}`,
          ),
        );
      }
    });
  });

export const qualifySidecarCrashRestart = async (
  repositoryRoot: string,
  cli: string,
  database: string,
  existingP39Sidecar: string,
  directory: string,
): Promise<void> => {
  const cases = [
    ["writer-lock-initialized-before-permit", "initialized"],
    ["report-initial-file-identity", "empty"],
    ["report-profile-init-transaction-open", "pristine"],
    ["report-profile-init-before-commit", "pristine"],
    ["report-profile-init-commit-complete", "initialized"],
    ["report-final-path-and-identity", "initialized"],
  ] as const;
  for (const [phase, state] of cases) {
    const sidecar = join(directory, `p6-sidecar-${phase}.sqlite`);
    const manifest = join(directory, `p6-sidecar-${phase}.jsonl`);
    const primaryBefore = logicalSqliteDigest(database);
    const crashed = await crashOperatorCliAtMaintenancePhase(
      repositoryRoot,
      cli,
      database,
      sidecar,
      manifest,
      phase,
    );
    expect(
      crashed.signal === "SIGTERM" ||
        (crashed.code === 1 &&
          crashed.output.includes(`P6_P39_TEST_CRASH_PHASE:${phase}\n`)),
      `${phase} code=${crashed.code} signal=${crashed.signal}: ${crashed.output}`,
    ).toBe(true);
    expect(existsSync(manifest)).toBe(false);
    expect(logicalSqliteDigest(database)).toBe(primaryBefore);
    if (state === "empty") {
      expect(statSync(sidecar).size).toBe(0);
    } else {
      withReadOnlyDatabase(sidecar, (sidecarDb) => {
        const applicationId = (
          sidecarDb.prepare("PRAGMA application_id").get() as {
            application_id: number;
          }
        ).application_id;
        const userVersion = (
          sidecarDb.prepare("PRAGMA user_version").get() as {
            user_version: number;
          }
        ).user_version;
        if (state === "pristine") {
          expect(applicationId).toBe(0);
          expect(userVersion).toBe(0);
          expect(
            sidecarDb
              .prepare(
                "SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
              )
              .all(),
          ).toEqual([]);
        } else {
          expect(applicationId).toBe(V39_REPORT_APPLICATION_ID);
          expect(userVersion).toBe(V39_REPORT_USER_VERSION);
          expect(
            (
              sidecarDb
                .prepare(
                  "SELECT COUNT(*) AS count FROM p39_migration_block_reports",
                )
                .get() as { count: number }
            ).count,
          ).toBe(0);
        }
      });
    }
    if (phase === "writer-lock-initialized-before-permit") {
      const lockPath = databaseWriterLockFilename(database);
      expect(typeof lockPath).toBe("string");
      if (typeof lockPath !== "string")
        throw new Error("Writer-lock path was unavailable after crash");
      withReadOnlyDatabase(lockPath, (lockDb) => {
        expect(
          lockDb
            .prepare("SELECT lock_id FROM p39_writer_lock WHERE lock_id = 1")
            .all(),
        ).toEqual([{ lock_id: 1 }]);
      });
    }
    const retry = await runOperatorCli(cli, database, sidecar, manifest, false);
    expect(retry.code, `${phase}: ${retry.output}`).toBe(0);
    expect(manifestRecordKinds(readFileSync(manifest, "utf8"))).toEqual([
      "Created",
      "Prepared",
      "Committed",
    ]);
  }
  expect(existsSync(existingP39Sidecar)).toBe(true);
};

export const crashOperatorCliAtMaintenancePhase = async (
  repositoryRoot: string,
  cli: string,
  database: string,
  sidecar: string,
  manifest: string,
  phase: string,
): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
}> => {
  const env = operatorChildEnv();
  env.NODE_ENV = "test";
  env.ARBOR_P6_TEST_CRASH_P39_PHASE = phase;
  const child = spawn(
    process.execPath,
    [
      cli,
      "--database",
      database,
      "--p39-sidecar",
      sidecar,
      "--manifest",
      manifest,
    ],
    {
      cwd: repositoryRoot,
      windowsHide: true,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  const closed = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolveClose) =>
    child.once("close", (code, signal) => resolveClose({ code, signal })),
  );
  const result = await closed;
  return { code: result.code, signal: result.signal, output };
};

/** The writer-lock file path the operator derives from the database inode. */
export const maintenanceWriterLockPath = (
  database: string,
  directory: string,
): string => {
  const stat = statSync(database, { bigint: true });
  return join(
    directory,
    ".arbor-p39-writer-" +
      sha256Hex(`${String(stat.dev)}:${String(stat.ino)}`) +
      ".sqlite",
  );
};

/** Input-drift injection for the Created/Prepared resume tests. */
export const setFixtureWorkRevision = (
  databaseFilename: string,
  revision: number,
  updatedAt: string,
): void => {
  const db = new DatabaseSync(databaseFilename);
  try {
    db.prepare(
      "UPDATE works SET revision = ?, updated_at = ? WHERE work_id = 'wrk_p6_operator_fixture'",
    ).run(revision, updatedAt);
  } finally {
    db.close();
  }
};

export const seedFailAfterFirstCandidate = (databaseFilename: string): void => {
  const db = new DatabaseSync(databaseFilename);
  try {
    db.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
    db.prepare("DELETE FROM inbox_entries WHERE entry_key = ?").run(
      "retry-verification-unbound:cmd_018f2b3c-4d5e-7abc-8def-01234567a459",
    );
    db.prepare(
      `INSERT INTO works (
        work_id,project_id,workspace_id,objective,why,constraints,
        completion_expectation,verification_mission,provenance,lifecycle,
        revision,created_at,updated_at
      ) VALUES ('wrk_p6_operator_bad',?,'ws_018f2b3c-4d5e-7abc-8def-01234567a458',
        'legacy bad','legacy bad','[]','legacy','{}','{}','Open',0,'t0','t0')`,
    ).run("prj_p6_operator_fixture");
    db.prepare(
      `INSERT INTO verifications (
        verification_id,project_id,work_id,target_work_revision,owner_workspace_id,
        mission_snapshot,target_deliverables,target_artifact_versions,
        target_environment_revision,environment_snapshot_ref,
        verification_execution_ids,state,verdict,conclusion_reason,created_at,
        updated_at,summary_ref,criteria_results,snapshot_status
      ) VALUES ('ver_p6_operator_bad','prj_p6_operator_fixture','wrk_p6_operator_bad',
        0,'ws_018f2b3c-4d5e-7abc-8def-01234567a458','{}','[]','[]',NULL,NULL,
        '[]','Concluded','Unknown','Orphaned','t0','t0','blob:p6-operator-bad',
        '[]','NotApplicableOrphaned')`,
    ).run();
    db.prepare(
      `INSERT INTO commands (
        command_id,project_id,semantic_request_fingerprint,schema_version,
        fingerprint_algorithm_version,resolution,result_json,terminal_error_json,
        created_at,settled_at
      ) VALUES ('cmd_018f2b3c-4d5e-7abc-8def-01234567a460',
        'prj_p6_operator_fixture','fp:cmd_018f2b3c-4d5e-7abc-8def-01234567a460',
        '1',1,'Committed','{}',NULL,'2026-10-18T00:00:00.000Z',
        '2026-10-18T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO retry_verification_legacy_dispositions (
        command_id,project_id,source_work_id,source_verification_id,
        disposition,reason_code,created_at
      ) VALUES ('cmd_018f2b3c-4d5e-7abc-8def-01234567a460',
        'prj_p6_operator_fixture','wrk_p6_operator_fixture','ver_p6_operator_bad',
        'UnboundLegacy','OriginEvidenceIncomplete','2026-10-18T00:00:00.000Z')`,
    ).run();
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
};

export const assertUnboundLegacyReadSurface = async (
  databaseFilename: string,
): Promise<void> => {
  const parentWorkspaceId = "ws_018f2b3c-4d5e-7abc-8def-01234567a457";
  const ownerWorkspaceId = "ws_018f2b3c-4d5e-7abc-8def-01234567a458";
  const projectId = "prj_p6_operator_fixture";
  const commandId = "cmd_018f2b3c-4d5e-7abc-8def-01234567a459";
  const sqlite = sqliteLayer({ filename: databaseFilename });
  const services = Layer.mergeAll(
    sqlite,
    Layer.provide(TransactionPortLive, sqlite),
    Layer.provide(RetryVerificationOriginRepositoryLive, sqlite),
  );
  const listProjection = (workspaceId: string) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const tx = yield* TransactionPort;
            const origins = yield* RetryVerificationOriginRepository;
            return yield* tx.transact(
              origins.listCurrentUnboundLegacyInbox(workspaceId as never),
            );
          }),
          services,
        ),
      ),
    );
  const projections = await listProjection(parentWorkspaceId);
  expect(projections).toHaveLength(1);
  const projection = projections[0];
  if (projection === undefined) throw new Error("Inbox projection missing");
  const row = {
    entryKey: `retry-verification-unbound:${commandId}`,
    kind: "Governance" as const,
    summary:
      "A historical RetryVerification receipt has incomplete origin evidence.",
    watermark: 1,
    target: {
      kind: "RetryVerificationUnboundLegacy" as const,
      commandId: projection.commandId,
      projectId: projection.projectId,
      sourceWorkId: projection.sourceWorkId,
      sourceVerificationId: projection.sourceVerificationId,
      disposition: projection.disposition,
      reasonCode: projection.reasonCode,
      createdAt: projection.createdAt,
      revision: projection.revision,
      updatedAt: projection.updatedAt,
    },
  };
  const rawInboxPort = {
    query: () =>
      Effect.succeed({
        value: { unconsumed: [row] },
        watermark: 1,
        lag: 0,
      }),
  };
  const loadInputs = () =>
    Effect.succeed({
      canonicalFacts: {
        projectId,
        project: { rootWorkspaceId: "ws_018f2b3c-4d5e-7abc-8def-01234567a455" },
        work: {
          workId: projection.sourceWorkId,
          projectId,
          workspaceId: ownerWorkspaceId,
        },
        workspace: {
          workspaceId: ownerWorkspaceId,
          projectId,
          parentWorkspaceId,
        },
      },
      grants: [],
      governance: {
        authenticatedHumans: [],
        directParentOf: [
          { workspaceId: ownerWorkspaceId, parentPrincipal: "user:parent" },
        ],
      },
      policy: {},
    } as never);
  const face = viewQueryFaceWithRetryAvailability(
    rawInboxPort as never,
    {} as never,
    loadInputs as never,
    (workspaceId) => Effect.promise(() => listProjection(workspaceId)) as never,
  );
  const digestBefore = logicalSqliteDigest(databaseFilename);
  const query = (principal: string) =>
    Effect.runPromise(
      face.query(
        "inbox-view",
        { workspaceId: parentWorkspaceId as never },
        undefined,
        principal as never,
      ),
    );
  const parentRead = await query("user:parent");
  expect(parentRead.value.unconsumed).toHaveLength(1);
  const foreignHumanRead = await query("user:foreign");
  expect(foreignHumanRead.value.unconsumed).toEqual([]);
  const agentRead = await query("agent:parent");
  expect(agentRead.value.unconsumed).toEqual([]);
  const repeatedParentRead = await query("user:parent");
  expect(repeatedParentRead.value.unconsumed).toHaveLength(1);
  expect(logicalSqliteDigest(databaseFilename)).toBe(digestBefore);
  withReadOnlyDatabase(databaseFilename, (after) => {
    expect(
      after
        .prepare(
          "SELECT consumed_at,revision FROM inbox_entries WHERE entry_key = ?",
        )
        .get(`retry-verification-unbound:${commandId}`),
    ).toEqual({ consumed_at: null, revision: 1 });
  });
};
