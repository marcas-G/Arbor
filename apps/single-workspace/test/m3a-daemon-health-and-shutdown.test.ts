import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ProjectId,
  parse,
  responsibilityBound,
  WorkspaceId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { HealthPort } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { makeProviderHotReloadController } from "../src/composition/provider-and-repos.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { T1RecoveryState } from "../src/health.js";
import { runProductionDaemon } from "../src/main/daemon.js";
import { ProductionDaemonService } from "../src/production.js";
import { loadConversationTurnTraces } from "../src/runtime/projection-query/conversation-turn-trace.js";
import {
  chunkSqlParams,
  loadLatestDiagnosticsByMessage,
} from "../src/runtime/projection-query/types-and-helpers.js";
import { makeWorkspaceTerminalRunnerFactory } from "../src/runtime/workspace-terminal-runner.js";
import { createScratchTracker } from "./m3a-daemon-scheduler-sql-registry.support.js";

let factory: Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>;
const { makePrivateScratch, cleanupScratchDirs } = createScratchTracker();

describe("M3A R6.1 / R7.1 / R7.3 / R8.1 daemon health, SQL serialization, and hot-reload", () => {
  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".m3a-dsr-",
    });
  }, 120_000);

  afterEach(() => {
    cleanupScratchDirs();
  });

  afterAll(() => {
    factory?.cleanup();
  }, 120_000);

  it.effect(
    "R6.1 & R7.1 projection-query chunks >999 SQLite parameters cleanly and HealthPort reports serialized SQLite readiness",
    () =>
      Effect.gen(function* () {
        const chunks = chunkSqlParams(
          Array.from({ length: 1200 }, (_, i) => `id_${i}`),
        );
        expect(chunks.map((c) => c.length)).toEqual([500, 500, 200]);

        const db = factory.create();
        try {
          const app = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
          });
          const res = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const sql = yield* SqlClient;
                const manyIds = Array.from(
                  { length: 1200 },
                  (_, i) => `id_${i}`,
                );
                const diag = yield* loadLatestDiagnosticsByMessage(
                  sql,
                  manyIds,
                );
                const traces = yield* loadConversationTurnTraces(sql, manyIds);

                const health = yield* HealthPort;
                const before = yield* health.readiness();
                const t1 = yield* T1RecoveryState;
                yield* t1.markComplete;
                const after = yield* health.readiness();
                return {
                  diagSize: diag.size,
                  tracesSize: traces.size,
                  before,
                  after,
                };
              }),
              app,
            ),
          );

          expect(res.diagSize).toBe(0);
          expect(res.tracesSize).toBe(0);
          expect(res.before).toEqual({
            dbOpen: true,
            migrationBaseline: true,
            t1RecoveryComplete: false,
          });
          expect(res.after).toEqual({
            dbOpen: true,
            migrationBaseline: true,
            t1RecoveryComplete: true,
          });
        } finally {
          db.cleanup();
        }
      }),
    120_000,
  );

  it.effect(
    "R7.3 ProductionDaemonServiceLive serializes concurrent recovery sweeps and hot-reload fails closed when config is deleted/emptied",
    () =>
      Effect.gen(function* () {
        const db = factory.create();
        try {
          const projectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789d6",
          );
          const app = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
            projectId,
          });

          yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const daemonSvc = yield* ProductionDaemonService;
                yield* Effect.all(
                  [daemonSvc.recovery.sweep, daemonSvc.recovery.sweep],
                  { concurrency: 2 },
                );
              }),
              app,
            ),
          );
        } finally {
          db.cleanup();
        }

        const dir = makePrivateScratch("hot-reload");
        const cfgPath = join(dir, "arbor.config.json");
        writeFileSync(
          cfgPath,
          JSON.stringify({
            provider: {
              deploymentId: "openai-direct",
              modelRef: "gpt-4o",
              protocolFamily: "openai-responses",
              endpoint: "http://127.0.0.1:4001/v1",
            },
          }),
        );

        const controller = makeProviderHotReloadController(cfgPath);
        expect(controller.reloadFromConfigPath()).toBe(true);
        expect(controller.isUnconfigured?.()).toBe(false);
        expect(controller.getActiveSelection?.()?.modelRef).toBe("gpt-4o");

        writeFileSync(
          cfgPath,
          JSON.stringify({
            deployments: [],
            provider: { deploymentId: "openai-direct", modelRef: "gpt-4o" },
          }),
        );
        expect(controller.reloadFromConfigPath()).toBe(false);
        expect(controller.isUnconfigured?.()).toBe(true);
        expect(controller.getActiveSelection?.()).toBeUndefined();

        const capPort = controller.getModelCapabilityPort?.();
        expect(capPort).toBeDefined();
        if (capPort !== undefined) {
          const capFail = yield* Effect.flip(
            capPort.resolve({
              binding: responsibilityBound(
                parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789d9"),
              ),
              cognitiveMode: "Default",
              requiredCapabilities: [],
            }),
          );
          expect(capFail._tag).toBe("ModelCapabilityError");
        }

        const secretPort = controller.getSecretStorePort();
        expect(secretPort).toBeDefined();
        if (secretPort !== undefined) {
          const secretFail = yield* Effect.flip(
            secretPort.resolve("sec_1" as never),
          );
          expect(secretFail._tag).toBe("SecretNotFound");
        }
      }),
    120_000,
  );

  it.live(
    "R6.1 & R8.1 workspace-terminal-runner wraps SQLite reads in withSerializedSqliteRead and daemon wires HealthPort to /readyz",
    () =>
      Effect.gen(function* () {
        // 1. Verify workspace-terminal-runner serializes SQLite reads via withSerializedSqliteRead.
        const events: string[] = [];
        const fakeSql = {
          unsafe: (query: string) =>
            Effect.sync(() => {
              events.push(`sql:${query.trim().split(/\s+/u)[0]}`);
              return [];
            }),
        } as unknown as SqlClient;
        const runner = makeWorkspaceTerminalRunnerFactory({
          sql: fakeSql,
          sandboxProcessPort: {} as never,
          environmentService: {
            recheckEnvironment: async () => ({
              processExecutionMode: "NativeOsSupportedOnly",
              sandboxStatus: "Available",
            }),
          } as never,
        })("ws_1");
        const [, rejected] = yield* Effect.all(
          [
            withSerializedSqliteRead(
              fakeSql,
              Effect.sync(() => {
                events.push("lock:enter");
              }).pipe(
                Effect.delay("25 millis"),
                Effect.tap(() =>
                  Effect.sync(() => {
                    events.push("lock:exit");
                  }),
                ),
              ),
            ),
            Effect.delay("5 millis")(
              runner({
                executable: "/bin/echo",
                args: ["hi"],
                cwd: "/tmp",
                limits: { maxWallTimeMs: 5000, maxOutputBytes: 4096 },
              } as never),
            ),
          ],
          { concurrency: 2 },
        );
        expect(rejected._tag).toBe("Rejected");
        expect(events).toEqual([
          "sql:BEGIN",
          "lock:enter",
          "lock:exit",
          "sql:COMMIT",
          "sql:BEGIN",
          "sql:SELECT",
          "sql:COMMIT",
        ]);

        // 2. Verify runProductionDaemon wires HealthPort/PersistenceHealthProbe into startWebTransport /readyz.
        const dbConfigured = factory.create();
        try {
          let readyPort = 0;
          const app = buildSingleWorkspaceLayer({
            databaseFile: dbConfigured.databaseFilename,
          });
          const readyRes = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* runProductionDaemon({
                  databaseFile: dbConfigured.databaseFilename,
                  webTransport: { port: 0, host: "127.0.0.1" },
                  onWebTransportListening: (port) => {
                    readyPort = port;
                  },
                });
                const response = yield* Effect.promise(() =>
                  fetch(`http://127.0.0.1:${readyPort}/readyz`, {
                    headers: { connection: "close" },
                    signal: AbortSignal.timeout(5_000),
                  }),
                );
                const payload = (yield* Effect.promise(() =>
                  response.json(),
                )) as {
                  readonly ok: boolean;
                  readonly status: number;
                  readonly body: {
                    readonly dbOpen: boolean;
                    readonly migrationBaseline: boolean;
                    readonly t1RecoveryComplete: boolean;
                  };
                };
                return { status: response.status, payload };
              }),
              app,
            ),
          );
          expect(readyRes.status).toBe(200);
          expect(readyRes.payload.body).toEqual({
            dbOpen: true,
            migrationBaseline: true,
            t1RecoveryComplete: true,
          });
        } finally {
          dbConfigured.cleanup();
        }

        const dbUnconfigured = factory.create();
        try {
          let unreadyPort = 0;
          const app = buildSingleWorkspaceLayer({
            databaseFile: dbUnconfigured.databaseFilename,
          });
          const unreadyRes = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* runProductionDaemon({
                  databaseFile: dbUnconfigured.databaseFilename,
                  modelSetup: {
                    configured: false,
                    configPath: join(
                      dbUnconfigured.directory,
                      "arbor.config.json",
                    ),
                    status: () => ({ configured: false, model: null }),
                    save: async () => {},
                    requestRestart: () => {},
                  },
                  webTransport: { port: 0, host: "127.0.0.1" },
                  onWebTransportListening: (port) => {
                    unreadyPort = port;
                  },
                });
                const response = yield* Effect.promise(() =>
                  fetch(`http://127.0.0.1:${unreadyPort}/readyz`, {
                    headers: { connection: "close" },
                    signal: AbortSignal.timeout(5_000),
                  }),
                );
                const payload = (yield* Effect.promise(() =>
                  response.json(),
                )) as {
                  readonly ok: boolean;
                  readonly status: number;
                  readonly body: {
                    readonly dbOpen: boolean;
                    readonly migrationBaseline: boolean;
                    readonly t1RecoveryComplete: boolean;
                  };
                };
                return { status: response.status, payload };
              }),
              app,
            ),
          );
          expect(unreadyRes.status).toBe(503);
          expect(unreadyRes.payload.body).toEqual({
            dbOpen: true,
            migrationBaseline: true,
            t1RecoveryComplete: false,
          });
        } finally {
          dbUnconfigured.cleanup();
        }
      }),
    120_000,
  );
});
