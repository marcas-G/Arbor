import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ContextEpochNumber,
  ExecutionId,
  makeProjectPolicy,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  startVerification,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { V10_ATTENTION_CONSUMER_ID } from "@arbor/persistence-sqlite";
import {
  ExecutionRepository,
  FinOpsBudgetReadPort,
  ProjectRepository,
  SessionRepository,
  TransactionPort,
  VerificationRepository,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { installDaemonSafetyHandlers } from "../src/main.js";
import {
  createUserDataBackup,
  verifyUserDataBackup,
} from "../src/maintenance/user-data-backup.js";
import {
  SnapshotRetention,
  SnapshotRetentionLive,
} from "../src/production/snapshot-retention.js";
import { ProductionDaemonService } from "../src/production.js";

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

let factory: Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>;

const seedProjectAndWorkspace = (input: {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly lifecycle?: "Open" | "Closed";
}) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const projects = yield* ProjectRepository;
    const workspaces = yield* WorkspaceRepository;
    const sessions = yield* SessionRepository;
    yield* tx.transact(
      Effect.gen(function* () {
        yield* projects.create({
          projectId: input.projectId,
          name: `proj-${input.projectId}`,
          rootWorkspaceId: input.workspaceId,
          projectPolicy: makeProjectPolicy({}),
          projectPolicyRevision: parse(Revision)(0),
          defaultConfiguration: {},
          environmentRef: "env:local",
          resourceSource: { _tag: "LegacyUnknown" },
          lifecycle: input.lifecycle ?? "Open",
          revision: parse(Revision)(0),
        });
        yield* workspaces.create({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          parentWorkspaceId: null,
          name: "root",
          responsibilityDefinition: {
            purpose: "root",
            ownedResponsibilities: [],
            obligations: [],
            includes: [],
            excludes: [],
            interfaces: [],
          },
          responsibilityRevision: parse(ResponsibilityRevision)(0),
          resourceBoundary: {
            basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
            addresses: [],
          },
          resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
          agentBinding: responsibilityBound(input.workspaceId),
          primarySessionId: input.sessionId,
          currentWorkId: null,
          workspacePolicy: makeWorkspacePolicy({}),
          workspacePolicyRevision: parse(Revision)(0),
          lifecycle: "Active",
          revision: parse(Revision)(0),
        });
        yield* sessions.create({
          sessionId: input.sessionId,
          binding: { _tag: "WorkspacePrimary", workspaceId: input.workspaceId },
          contextEpoch: parse(ContextEpochNumber)(0),
          entries: [],
          checkpoints: [],
          providerContinuation: { state: null },
          modelContinuation: null,
        });
      }),
    );
  });

describe("M3A R2.4a / R2.4b / R2.4c retention, backup, daemon hygiene, and FinOps", () => {
  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".m3a-rbf-",
    });
  }, 120_000);

  afterAll(() => {
    factory?.cleanup();
  }, 120_000);

  it.effect(
    "R2.4a SnapshotRetentionLive prunes old unreferenced snapshots while keeping current-revision and active verification refs",
    () =>
      Effect.gen(function* () {
        const db = factory.create();
        const blobRoot = join(db.directory, "blobs");
        mkdirSync(blobRoot, { recursive: true, mode: 0o700 });
        try {
          const oldRef = sha256("snapshot-rev-1-expired");
          const currentRef = sha256("snapshot-rev-2-current");
          const activeVerifRef = sha256("snapshot-active-verification");
          for (const ref of [oldRef, currentRef, activeVerifRef]) {
            writeFileSync(join(blobRoot, ref), Buffer.from(ref));
          }

          const projectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789c1",
          );
          const workspaceId = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789c1",
          );
          const sessionId = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789c1",
          );
          const workId = parse(WorkId)(
            "wrk_018f2b3c-4d5e-7abc-8def-0123456789c1",
          );
          const verificationId = parse(VerificationId)(
            "ver_018f2b3c-4d5e-7abc-8def-0123456789c1",
          );

          const baseLayer = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
            blobRoot,
          });
          const fullLayer = Layer.provideMerge(
            SnapshotRetentionLive(blobRoot),
            baseLayer,
          );

          const pruned = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* seedProjectAndWorkspace({
                  projectId,
                  workspaceId,
                  sessionId,
                });
                const tx = yield* TransactionPort;
                const works = yield* WorkRepository;
                const verifications = yield* VerificationRepository;
                const sql = yield* SqlClient;

                yield* tx.transact(
                  Effect.gen(function* () {
                    yield* works.create({
                      workId,
                      projectId,
                      workspaceId,
                      objective: "W1",
                      why: "why",
                      constraints: [],
                      completionExpectation: "done",
                      verificationMission: {
                        goal: "g",
                        criteria: [],
                        riskRequirements: [],
                      },
                      provenance: {
                        predecessorWorkId: null,
                        reason: "human-initiated",
                      },
                      lifecycle: "Open",
                      revision: parse(WorkRevision)(1),
                    });
                    yield* verifications.insert(
                      startVerification({
                        verificationId,
                        workId,
                        targetWorkRevision: parse(WorkRevision)(1),
                        missionSnapshot: {
                          goal: "g",
                          criteria: [],
                          riskRequirements: [],
                        },
                        targetDeliverables: [],
                        targetArtifactVersions: [],
                        targetEnvironmentRevision: "2",
                        environmentSnapshotRef: activeVerifRef,
                        verificationExecutionIds: [],
                      }),
                      projectId,
                      workspaceId,
                    );
                  }),
                );

                yield* sql.unsafe(
                  "INSERT INTO environment_revisions (project_id, revision, updated_at) VALUES (?, '2', '2026-02-01T00:00:00.000Z')",
                  [projectId],
                );
                yield* sql.unsafe(
                  "INSERT INTO environment_changes (change_id, project_id, from_revision, to_revision, previous_fingerprint, next_fingerprint, snapshot_blob_ref, changed_regions_json, cause, recorded_at) VALUES (?, ?, '0', '1', 'fp-0', 'fp-1', ?, '[]', 'ExternalDrift', '2026-01-01T00:00:00.000Z')",
                  ["chg_1", projectId, oldRef],
                );
                yield* sql.unsafe(
                  "INSERT INTO environment_changes (change_id, project_id, from_revision, to_revision, previous_fingerprint, next_fingerprint, snapshot_blob_ref, changed_regions_json, cause, recorded_at) VALUES (?, ?, '1', '2', 'fp-1', 'fp-2', ?, '[]', 'ExternalDrift', '2026-01-02T00:00:00.000Z')",
                  ["chg_2", projectId, currentRef],
                );

                const svc = yield* SnapshotRetention;
                return yield* svc.prune(
                  { keepLastN: 1, maxAge: "P7D" },
                  "2026-03-01T00:00:00.000Z",
                );
              }),
              fullLayer,
            ),
          );

          expect(pruned.pruned).toEqual([oldRef]);
          expect(existsSync(join(blobRoot, oldRef))).toBe(false);
          expect(existsSync(join(blobRoot, currentRef))).toBe(true);
          expect(existsSync(join(blobRoot, activeVerifRef))).toBe(true);
        } finally {
          db.cleanup();
        }
      }),
    120_000,
  );

  it.skipIf(process.platform !== "linux")(
    "R2.4a createUserDataBackup snapshots DB first before resolving referenced blobs (online WAL-safe backup)",
    async () => {
      const db = factory.create();
      const blobRoot = `${db.databaseFilename}.blobs`;
      mkdirSync(blobRoot, { recursive: true, mode: 0o700 });
      const destination = join(db.directory, "backup-online");
      try {
        const walBlobBytes = Buffer.from("wal-blob-bytes");
        const refInWal = createHash("sha256")
          .update(walBlobBytes)
          .digest("hex");
        writeFileSync(join(blobRoot, refInWal), walBlobBytes);

        const projectId = parse(ProjectId)(
          "prj_018f2b3c-4d5e-7abc-8def-0123456789c2",
        );
        const workspaceId = parse(WorkspaceId)(
          "ws_018f2b3c-4d5e-7abc-8def-0123456789c2",
        );
        const sessionId = parse(SessionId)(
          "ses_018f2b3c-4d5e-7abc-8def-0123456789c2",
        );
        const workId = parse(WorkId)(
          "wrk_018f2b3c-4d5e-7abc-8def-0123456789c2",
        );
        const verificationId = parse(VerificationId)(
          "ver_018f2b3c-4d5e-7abc-8def-0123456789c2",
        );

        const app = buildSingleWorkspaceLayer({
          databaseFile: db.databaseFilename,
          blobRoot,
        });
        await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* seedProjectAndWorkspace({
                  projectId,
                  workspaceId,
                  sessionId,
                });
                const tx = yield* TransactionPort;
                const works = yield* WorkRepository;
                const verifications = yield* VerificationRepository;
                yield* tx.transact(
                  Effect.gen(function* () {
                    yield* works.create({
                      workId,
                      projectId,
                      workspaceId,
                      objective: "W2",
                      why: "why",
                      constraints: [],
                      completionExpectation: "done",
                      verificationMission: {
                        goal: "g",
                        criteria: [],
                        riskRequirements: [],
                      },
                      provenance: {
                        predecessorWorkId: null,
                        reason: "human-initiated",
                      },
                      lifecycle: "Open",
                      revision: parse(WorkRevision)(1),
                    });
                    yield* verifications.insert(
                      startVerification({
                        verificationId,
                        workId,
                        targetWorkRevision: parse(WorkRevision)(1),
                        missionSnapshot: {
                          goal: "g",
                          criteria: [],
                          riskRequirements: [],
                        },
                        targetDeliverables: [],
                        targetArtifactVersions: [],
                        targetEnvironmentRevision: null,
                        environmentSnapshotRef: refInWal,
                        verificationExecutionIds: [],
                      }),
                      projectId,
                      workspaceId,
                    );
                  }),
                );
              }),
              app,
            ),
          ),
        );

        const conn = new DatabaseSync(db.databaseFilename);
        try {
          conn.exec("PRAGMA journal_mode = WAL;");
          const manifest = await createUserDataBackup(
            db.databaseFilename,
            destination,
            { online: true, blobDir: blobRoot },
          );
          expect(
            manifest.files.some((f) => f.path === `arbor.db.blobs/${refInWal}`),
          ).toBe(true);
          expect(verifyUserDataBackup(destination).format).toBe(
            "arbor-user-data",
          );
        } finally {
          conn.close();
        }
      } finally {
        db.cleanup();
      }
    },
    120_000,
  );

  it.effect(
    "R2.4b ProductionDaemonServiceLive deduplicates V10 attention consumer and evicts closed projects; installDaemonSafetyHandlers handles fatal errors",
    () =>
      Effect.gen(function* () {
        const db = factory.create();
        try {
          const openProjectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789c3",
          );
          const openWsId = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789c3",
          );
          const openSesId = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789c3",
          );
          const closedProjectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789c4",
          );
          const closedWsId = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789c4",
          );
          const closedSesId = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789c4",
          );

          const app = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
            projectId: openProjectId,
          });
          const result = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const daemonSvc = yield* ProductionDaemonService;
                const sql = yield* SqlClient;
                const attentionConsumers = daemonSvc.consumers.filter(
                  (c) => c.consumerId === V10_ATTENTION_CONSUMER_ID,
                );
                expect(attentionConsumers).toHaveLength(1);

                yield* seedProjectAndWorkspace({
                  projectId: openProjectId,
                  workspaceId: openWsId,
                  sessionId: openSesId,
                });
                yield* seedProjectAndWorkspace({
                  projectId: closedProjectId,
                  workspaceId: closedWsId,
                  sessionId: closedSesId,
                });
                yield* daemonSvc.daemon.pollConsumers;
                yield* sql.unsafe(
                  "UPDATE projects SET lifecycle = 'Closed' WHERE project_id = ?",
                  [closedProjectId],
                );
                yield* daemonSvc.daemon.pollConsumers;
                return attentionConsumers.length;
              }),
              app,
            ),
          );
          expect(result).toBe(1);
        } finally {
          db.cleanup();
        }

        const emitter = new EventEmitter() as EventEmitter & {
          exitCode?: number | string | null | undefined;
        };
        const logs: string[] = [];
        const fatalReasons: unknown[] = [];
        const detach = installDaemonSafetyHandlers(
          (err) => fatalReasons.push(err),
          emitter,
          (line) => logs.push(line),
        );
        try {
          emitter.emit("uncaughtException", new Error("boom-uncaught"));
          emitter.emit("unhandledRejection", new Error("boom-rejected"));
          expect(emitter.exitCode).toBe(1);
          expect(fatalReasons).toHaveLength(1);
          expect(logs.some((l) => l.includes("uncaughtException"))).toBe(true);
          expect(logs.some((l) => l.includes("unhandledRejection"))).toBe(true);
        } finally {
          detach();
        }
      }),
    120_000,
  );

  it.effect(
    "R2.4c FinOpsBudgetReadPortLive reads finops-budget-settings.json and computes live usage across workspaces, works, and non-success attempts",
    () =>
      Effect.gen(function* () {
        const db = factory.create();
        try {
          writeFileSync(
            join(db.directory, "finops-budget-settings.json"),
            JSON.stringify({
              maxWorkCostUsd: 2.5,
              maxDailyCostUsd: 10.0,
              maxWorkTokens: 50_000,
              warningRatio: 0.75,
            }),
          );

          const projectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789c5",
          );
          const ws1 = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789c5",
          );
          const ws2 = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789c6",
          );
          const ses1 = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789c5",
          );
          const ses2 = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789c6",
          );
          const work1 = parse(WorkId)(
            "wrk_018f2b3c-4d5e-7abc-8def-0123456789c5",
          );
          const exec1 = parse(ExecutionId)(
            "exe_018f2b3c-4d5e-7abc-8def-0123456789c5",
          );
          const exec2 = parse(ExecutionId)(
            "exe_018f2b3c-4d5e-7abc-8def-0123456789c6",
          );

          const app = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
            projectId,
          });

          const snapshot = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* seedProjectAndWorkspace({
                  projectId,
                  workspaceId: ws1,
                  sessionId: ses1,
                });
                const tx = yield* TransactionPort;
                const workspaces = yield* WorkspaceRepository;
                const sessions = yield* SessionRepository;
                const works = yield* WorkRepository;
                const executions = yield* ExecutionRepository;
                const sql = yield* SqlClient;

                yield* tx.transact(
                  Effect.gen(function* () {
                    yield* workspaces.create({
                      workspaceId: ws2,
                      projectId,
                      parentWorkspaceId: ws1,
                      name: "child",
                      responsibilityDefinition: {
                        purpose: "child",
                        ownedResponsibilities: [],
                        obligations: [],
                        includes: [],
                        excludes: [],
                        interfaces: [],
                      },
                      responsibilityRevision: parse(ResponsibilityRevision)(0),
                      resourceBoundary: {
                        basisResponsibilityRevision: parse(
                          ResponsibilityRevision,
                        )(0),
                        addresses: [],
                      },
                      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(
                        0,
                      ),
                      agentBinding: responsibilityBound(ws2),
                      primarySessionId: ses2,
                      currentWorkId: null,
                      workspacePolicy: makeWorkspacePolicy({}),
                      workspacePolicyRevision: parse(Revision)(0),
                      lifecycle: "Active",
                      revision: parse(Revision)(0),
                    });
                    yield* sessions.create({
                      sessionId: ses2,
                      binding: { _tag: "WorkspacePrimary", workspaceId: ws2 },
                      contextEpoch: parse(ContextEpochNumber)(0),
                      entries: [],
                      checkpoints: [],
                      providerContinuation: { state: null },
                      modelContinuation: null,
                    });
                    yield* works.create({
                      workId: work1,
                      projectId,
                      workspaceId: ws1,
                      objective: "W1",
                      why: "why",
                      constraints: [],
                      completionExpectation: "done",
                      verificationMission: {
                        goal: "g",
                        criteria: [],
                        riskRequirements: [],
                      },
                      provenance: {
                        predecessorWorkId: null,
                        reason: "human-initiated",
                      },
                      lifecycle: "Open",
                      revision: parse(WorkRevision)(1),
                    });
                    yield* executions.admitExecution({
                      executionId: exec1,
                      projectId,
                      workspaceId: ws1,
                      binding: {
                        _tag: "WorkspaceExecution",
                        workspaceId: ws1,
                        episode: {
                          _tag: "WorkEpisode",
                          workId: work1,
                          targetWorkRevision: parse(WorkRevision)(1),
                        },
                      },
                      sessionId: ses1,
                      admittedAt: "2026-03-01T01:00:00.000Z",
                      stopRequestedAt: null,
                      state: { status: "Active", settlement: null },
                    });
                    yield* executions.admitExecution({
                      executionId: exec2,
                      projectId,
                      workspaceId: ws2,
                      binding: {
                        _tag: "WorkspaceExecution",
                        workspaceId: ws2,
                        episode: {
                          _tag: "InboxEpisode",
                          entryKey: "inbox_1",
                          inputKind: "Message",
                        },
                      },
                      sessionId: ses2,
                      admittedAt: "2026-03-01T02:00:00.000Z",
                      stopRequestedAt: null,
                      state: { status: "Active", settlement: null },
                    });
                  }),
                );

                yield* sql.unsafe(
                  "INSERT INTO provider_turns (provider_turn_id, execution_id, session_id, context_epoch, model_ref, output_contract_ref, manifest_id, started_at, settled_at, finish_reason, usage_json, created_at) VALUES ('pt_1', ?, ?, 1, 'claude-sonnet-4', 'out', 'man_1', '2026-03-01T01:00:00.000Z', '2026-03-01T01:01:00.000Z', 'Completed', NULL, '2026-03-01T01:00:00.000Z')",
                  [exec1, ses1],
                );
                yield* sql.unsafe(
                  "INSERT INTO provider_attempts (provider_turn_id, attempt_no, started_at, settled_at, outcome, transport_metadata_json) VALUES ('pt_1', 1, '2026-03-01T01:00:00.000Z', '2026-03-01T01:00:30.000Z', 'RetryableFailure', ?)",
                  [
                    JSON.stringify({
                      usage: { inputTokens: 1000, outputTokens: 200 },
                    }),
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO provider_attempts (provider_turn_id, attempt_no, started_at, settled_at, outcome, transport_metadata_json) VALUES ('pt_1', 2, '2026-03-01T01:00:35.000Z', '2026-03-01T01:01:00.000Z', 'Success', ?)",
                  [
                    JSON.stringify({
                      usage: { inputTokens: 500, outputTokens: 100 },
                    }),
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO provider_turns (provider_turn_id, execution_id, session_id, context_epoch, model_ref, output_contract_ref, manifest_id, started_at, settled_at, finish_reason, usage_json, created_at) VALUES ('pt_2', ?, ?, 1, 'claude-sonnet-4', 'out', 'man_2', '2026-03-01T02:00:00.000Z', '2026-03-01T02:01:00.000Z', 'Completed', NULL, '2026-03-01T02:00:00.000Z')",
                  [exec2, ses2],
                );
                yield* sql.unsafe(
                  "INSERT INTO provider_attempts (provider_turn_id, attempt_no, started_at, settled_at, outcome, transport_metadata_json) VALUES ('pt_2', 1, '2026-03-01T02:00:00.000Z', '2026-03-01T02:01:00.000Z', 'TimedOut', ?)",
                  [
                    JSON.stringify({
                      usage: { inputTokens: 300, outputTokens: 50 },
                    }),
                  ],
                );

                const finops = yield* FinOpsBudgetReadPort;
                return yield* finops.readBudgetSnapshot({
                  projectId,
                  workspaceId: ws1,
                  workId: work1,
                  sinceIso: "2026-03-01T00:00:00.000Z",
                });
              }),
              app,
            ),
          );

          expect(snapshot.settings).toEqual({
            maxWorkCostUsd: 2.5,
            maxDailyCostUsd: 10.0,
            maxWorkTokens: 50_000,
            warningRatio: 0.75,
          });
          expect(snapshot.usage.workTokens).toBe(1800);
          expect(snapshot.usage.workspaceTokens).toBe(1800);
          expect(snapshot.usage.projectTokens).toBe(2150);
          expect(snapshot.usage.workCostUsd).toBeGreaterThan(0);
          expect(snapshot.usage.dailyCostUsd).toBeGreaterThanOrEqual(
            snapshot.usage.workCostUsd,
          );
        } finally {
          db.cleanup();
        }
      }),
    120_000,
  );
});
