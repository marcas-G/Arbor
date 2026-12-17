import { DatabaseSync } from "node:sqlite";
import {
  ContextEpochNumber,
  makeAuditProvenance,
  makeProjectPolicy,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  CpuWarmSessionStore,
  CpuWorkingNotesStore,
  ProjectRepository,
  SessionRepository,
  TransactionPort,
  WorkspaceDreamRunStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  createSchema42TestDatabase,
  withSchema44TestDatabase,
} from "../../../tests/support/schema44-database.js";
import {
  CpuWarmSessionStoreLive,
  CpuWorkingNotesStoreLive,
  CURRENT_SCHEMA_VERSION,
  ProjectRepositoryLive,
  runMigrations,
  SessionRepositoryLive,
  layer as sqliteLayer,
  TransactionPortLive,
  V61_LONG_HORIZON_AUTONOMY_MIGRATION,
  WorkspaceDreamRunStoreLive,
  WorkspaceRepositoryLive,
} from "../src/index.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-000000000061");
const WORKSPACE_ID = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000000062",
);
const SESSION_ID = parse(SessionId)("ses_01960000-0000-7000-8000-000000000063");
const NOW = "2026-12-17T12:00:00.000Z";

let factory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;

beforeAll(async () => {
  factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "arbor-v61-autonomy-",
  });
}, 120_000);

afterAll(() => {
  factory?.cleanup();
  factory = undefined;
});

const makeStoresLayer = (filename: string) => {
  const base = Layer.merge(
    sqliteLayer({ filename }),
    Layer.succeed(Clock, { now: () => Effect.succeed(NOW) }),
  );
  return Layer.provideMerge(
    Layer.mergeAll(
      TransactionPortLive,
      ProjectRepositoryLive,
      WorkspaceRepositoryLive,
      SessionRepositoryLive,
      CpuWarmSessionStoreLive,
      CpuWorkingNotesStoreLive,
      WorkspaceDreamRunStoreLive,
    ),
    base,
  );
};

describe("Schema 61 long-horizon autonomy & unified Verification DDL + stores", () => {
  it("migrates Schema 60 -> 61 non-destructively while preserving Work-bound rows and enabling DeliveryGate/HumanManual rows", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(61);
    expect(V61_LONG_HORIZON_AUTONOMY_MIGRATION).toMatchObject({
      id: 61,
      requiresUserVersion: 60,
      foreignKeysOff: true,
    });

    const fixture = await createSchema42TestDatabase({
      targetSchemaVersion: 60,
    });
    try {
      const migrated = await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            runMigrations([V61_LONG_HORIZON_AUTONOMY_MIGRATION], {
              allowOfflineOnly: true,
            }),
            sqliteLayer({ filename: fixture.databaseFilename }),
          ),
        ),
      );
      expect(migrated).toBe(1);

      const db = new DatabaseSync(fixture.databaseFilename);
      try {
        expect(
          (db.prepare("PRAGMA user_version").get() as { user_version: number })
            .user_version,
        ).toBe(61);
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

        const verCols = (
          db.prepare("PRAGMA table_info(verifications)").all() as Array<{
            name: string;
            notnull: number;
          }>
        ).reduce<Record<string, number>>((acc, col) => {
          acc[col.name] = col.notnull;
          return acc;
        }, {});
        expect(verCols.work_id).toBe(0);
        expect(verCols.trigger_kind).toBe(1);
        expect(verCols.verification_tier).toBe(1);
        expect(verCols.source_execution_id).toBe(0);
        expect(verCols.changeset_digest).toBe(0);

        const jobCols = (
          db
            .prepare("PRAGMA table_info(conversation_response_jobs)")
            .all() as Array<{ name: string }>
        ).map((c) => c.name);
        expect(jobCols).toContain("verification_id");
        expect(jobCols).toContain("verification_verdict");
        expect(jobCols).toContain("baseline_changeset_digest");
        expect(jobCols).toContain("verification_rework_count");

        // Seed minimal project to test workspace-scoped Verification (work_id = NULL)
        db.exec("PRAGMA foreign_keys = OFF;");
        db.exec(`
          INSERT INTO projects (
            project_id, name, root_workspace_id, project_policy,
            project_policy_revision, default_configuration, environment_ref,
            lifecycle, revision, resource_source_json, created_at, updated_at
          ) VALUES (
            '${PROJECT_ID}', 'v61', '${WORKSPACE_ID}', '{}',
            0, '{}', 'env:local', 'Open', 0, '{"_tag":"LegacyUnknown"}',
            '${NOW}', '${NOW}'
          );
        `);
        db.exec("PRAGMA foreign_keys = ON;");

        // Insert open DeliveryGate verification with work_id = NULL
        db.exec(`
          INSERT INTO verifications (
            verification_id, project_id, work_id, target_work_revision,
            owner_workspace_id, mission_snapshot, target_deliverables,
            target_artifact_versions, verification_execution_ids, state,
            verdict, created_at, updated_at, snapshot_status,
            trigger_kind, verification_tier, changeset_digest
          ) VALUES (
            'ver_dg_1', '${PROJECT_ID}', NULL, 0,
            '${WORKSPACE_ID}', '{}', '[]', '[]', '[]', 'Open',
            NULL, '${NOW}', '${NOW}', 'Pending',
            'DeliveryGate', 'Standard', 'sha256:abc'
          );
        `);

        // Second concurrent Open workspace-scoped verification for same workspace must fail unique index
        expect(() =>
          db.exec(`
            INSERT INTO verifications (
              verification_id, project_id, work_id, target_work_revision,
              owner_workspace_id, mission_snapshot, target_deliverables,
              target_artifact_versions, verification_execution_ids, state,
              verdict, created_at, updated_at, snapshot_status,
              trigger_kind, verification_tier, changeset_digest
            ) VALUES (
              'ver_dg_2', '${PROJECT_ID}', NULL, 0,
              '${WORKSPACE_ID}', '{}', '[]', '[]', '[]', 'Open',
              NULL, '${NOW}', '${NOW}', 'Pending',
              'HumanManual', 'Fast', 'sha256:abc'
            );
          `),
        ).toThrow(/UNIQUE/u);

        // Conclude first verification with Pass, then another DeliveryGate can open
        db.exec(`
          UPDATE verifications
          SET state = 'Concluded', verdict = 'Pass', snapshot_status = 'Available',
              summary_ref = 'blob:ok', criteria_results = '[]', updated_at = '${NOW}'
          WHERE verification_id = 'ver_dg_1';
        `);

        db.exec(`
          INSERT INTO verifications (
            verification_id, project_id, work_id, target_work_revision,
            owner_workspace_id, mission_snapshot, target_deliverables,
            target_artifact_versions, verification_execution_ids, state,
            verdict, created_at, updated_at, snapshot_status,
            trigger_kind, verification_tier, changeset_digest
          ) VALUES (
            'ver_hm_2', '${PROJECT_ID}', NULL, 0,
            '${WORKSPACE_ID}', '{}', '[]', '[]', '[]', 'Open',
            NULL, '${NOW}', '${NOW}', 'Pending',
            'HumanManual', 'Fast', 'sha256:def'
          );
        `);

        // Reject invalid trigger_kind
        expect(() =>
          db.exec(`
            INSERT INTO verifications (
              verification_id, project_id, work_id, target_work_revision,
              owner_workspace_id, mission_snapshot, target_deliverables,
              target_artifact_versions, verification_execution_ids, state,
              verdict, created_at, updated_at, snapshot_status,
              trigger_kind, verification_tier
            ) VALUES (
              'ver_bad', '${PROJECT_ID}', NULL, 0,
              'ws_other', '{}', '[]', '[]', '[]', 'Open',
              NULL, '${NOW}', '${NOW}', 'Pending',
              'PlannerVerify', 'Standard'
            );
          `),
        ).toThrow(/CHECK/u);
      } finally {
        db.close();
      }
    } finally {
      fixture.cleanup();
    }
  }, 120_000);

  it("persists cpu_warm_sessions, reserves monotonic inner tool seqs, lists cross-epoch working notes, and reconciles stale RUNNING dreams", async () => {
    if (factory === undefined) throw new Error("factory not ready");

    await withSchema44TestDatabase(factory, async (fixture) => {
      const stores = makeStoresLayer(fixture.databaseFilename);
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const tx = yield* TransactionPort;
              const projects = yield* ProjectRepository;
              const workspaces = yield* WorkspaceRepository;
              const sessions = yield* SessionRepository;
              const warmStore = yield* CpuWarmSessionStore;
              const notes = yield* CpuWorkingNotesStore;
              const dreams = yield* WorkspaceDreamRunStore;

              yield* tx.transact(
                Effect.gen(function* () {
                  yield* projects.create({
                    projectId: PROJECT_ID,
                    name: "v61-stores",
                    rootWorkspaceId: WORKSPACE_ID,
                    projectPolicy: makeProjectPolicy({}),
                    projectPolicyRevision: parse(Revision)(0),
                    defaultConfiguration: {},
                    environmentRef: "env:local",
                    resourceSource: { _tag: "LegacyUnknown" },
                    lifecycle: "Open",
                    revision: parse(Revision)(0),
                  });
                  yield* workspaces.create({
                    workspaceId: WORKSPACE_ID,
                    projectId: PROJECT_ID,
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
                      basisResponsibilityRevision: parse(
                        ResponsibilityRevision,
                      )(0),
                      addresses: [],
                    },
                    resourceBoundaryRevision: parse(ResourceBoundaryRevision)(
                      0,
                    ),
                    agentBinding: responsibilityBound(WORKSPACE_ID),
                    primarySessionId: SESSION_ID,
                    currentWorkId: null,
                    workspacePolicy: makeWorkspacePolicy({}),
                    workspacePolicyRevision: parse(Revision)(0),
                    lifecycle: "Active",
                    revision: parse(Revision)(0),
                  });
                  yield* sessions.create({
                    sessionId: SESSION_ID,
                    binding: {
                      _tag: "WorkspacePrimary",
                      workspaceId: WORKSPACE_ID,
                    },
                    contextEpoch: parse(ContextEpochNumber)(0),
                    entries: [],
                    checkpoints: [],
                    providerContinuation: { state: null },
                    modelContinuation: null,
                  });

                  // Warm session CRUD + atomic monotonic inner tool seq
                  expect(
                    Option.isNone(
                      yield* warmStore.findByWorkspaceFrontier(WORKSPACE_ID, 0),
                    ),
                  ).toBe(true);
                  yield* warmStore.upsert({
                    workspaceId: WORKSPACE_ID,
                    frontierEpoch: 0,
                    warmEpoch: 1,
                    stepCount: 2,
                    estimatedTokens: 4500,
                    messagesJson: JSON.stringify([
                      { role: "user", text: "hi" },
                    ]),
                    dcacheJson: JSON.stringify({ "src/a.ts": { hash: "h1" } }),
                    pausedApprovalJson: JSON.stringify({ approvalId: "apr_1" }),
                    nextInnerToolSeq: 3,
                    updatedAt: NOW,
                  });
                  const loaded = yield* warmStore.findByWorkspaceFrontier(
                    WORKSPACE_ID,
                    0,
                  );
                  expect(Option.isSome(loaded)).toBe(true);
                  if (Option.isSome(loaded)) {
                    expect(loaded.value.warmEpoch).toBe(1);
                    expect(loaded.value.nextInnerToolSeq).toBe(3);
                    expect(loaded.value.pausedApprovalJson).toContain("apr_1");
                  }

                  expect(
                    yield* warmStore.reserveInnerToolSeq(WORKSPACE_ID, 0, NOW),
                  ).toBe(3);
                  expect(
                    yield* warmStore.reserveInnerToolSeq(WORKSPACE_ID, 0, NOW),
                  ).toBe(4);

                  // Cold reserve on epoch 1 auto-creates row starting at 0
                  expect(
                    yield* warmStore.reserveInnerToolSeq(WORKSPACE_ID, 1, NOW),
                  ).toBe(0);
                  expect(yield* warmStore.deleteByWorkspace(WORKSPACE_ID)).toBe(
                    2,
                  );
                  expect(
                    Option.isNone(
                      yield* warmStore.findByWorkspaceFrontier(WORKSPACE_ID, 0),
                    ),
                  ).toBe(true);

                  // Cross-epoch working notes visibility for Dreaming
                  yield* notes.upsert({
                    sessionId: SESSION_ID,
                    workspaceId: WORKSPACE_ID,
                    frontierEpoch: 0,
                    noteKey: "arch_note",
                    version: 1,
                    status: "ARCHIVED",
                    valueMode: "INLINE",
                    inlineJson: JSON.stringify({ finding: "use bwrap" }),
                    blobId: null,
                    previewText: null,
                    charCount: 20,
                    trust: makeAuditProvenance("MODEL_DERIVED"),
                    sourceRegRef: null,
                    invalidateReason: null,
                    materializedAtContextEpoch: 0,
                    updatedAt: NOW,
                  });
                  yield* notes.upsert({
                    sessionId: SESSION_ID,
                    workspaceId: WORKSPACE_ID,
                    frontierEpoch: 1,
                    noteKey: "active_note",
                    version: 1,
                    status: "ACTIVE",
                    valueMode: "INLINE",
                    inlineJson: JSON.stringify({ step: 2 }),
                    blobId: null,
                    previewText: null,
                    charCount: 10,
                    trust: makeAuditProvenance("MODEL_DERIVED"),
                    sourceRegRef: null,
                    invalidateReason: null,
                    materializedAtContextEpoch: 0,
                    updatedAt: "2026-12-17T12:05:00.000Z",
                  });
                  const recentNotes = yield* notes.listRecentBySession(
                    SESSION_ID,
                    10,
                  );
                  expect(recentNotes.map((n) => n.noteKey)).toEqual([
                    "active_note",
                    "arch_note",
                  ]);

                  // Stale RUNNING dream reconciliation frees daily auto quota
                  yield* dreams.insert({
                    dreamRunId: "drm_crashed",
                    workspaceId: WORKSPACE_ID,
                    triggerKind: "AUTO",
                    status: "RUNNING",
                    dailyBucket: "2026-12-17",
                    coveredThroughSeq: 10,
                    summaryText: null,
                    errorDetail: null,
                    startedAt: NOW,
                    finishedAt: null,
                  });
                  expect(
                    yield* dreams.countAutoRunsForDay(
                      WORKSPACE_ID,
                      "2026-12-17",
                    ),
                  ).toBe(1);
                  expect(
                    yield* dreams.reconcileStaleRunning(
                      "2026-12-17T12:10:00.000Z",
                      "Daemon restarted while Dreaming was RUNNING",
                    ),
                  ).toBe(1);
                  expect(
                    yield* dreams.countAutoRunsForDay(
                      WORKSPACE_ID,
                      "2026-12-17",
                    ),
                  ).toBe(0);
                }),
              );
            }),
            stores,
          ),
        ),
      );
    });
  }, 60_000);
});
