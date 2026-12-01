import { DatabaseSync } from "node:sqlite";
import {
  ContextEpochNumber,
  makeProjectPolicy,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  ProjectRepository,
  SessionRepository,
  TransactionPort,
  WorkRepository,
  WorkSealingStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  withSchema44TestDatabase,
} from "../../../tests/support/schema44-database.js";
import {
  ClockLive,
  CURRENT_SCHEMA_VERSION,
  layer,
  ProjectRepositoryLive,
  SealingRepositoryLive,
  SessionRepositoryLive,
  TransactionPortLive,
  V59_RELEASE_LINEAGE_AND_SEALING_MIGRATION,
  WorkRepositoryLive,
  WorkspaceRepositoryLive,
} from "../src/index.js";

let currentFactory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;

beforeAll(async () => {
  currentFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "arbor-v59-sealing-",
  });
}, 120_000);

afterAll(() => {
  currentFactory?.cleanup();
  currentFactory = undefined;
});

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789ab");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789ab",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789ab");
const replacementWorkId = parse(WorkId)(
  "wrk_018f2b3c-4d5e-7abc-8def-0123456789ac",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789ab");

const buildLayer = (filename: string) => {
  const base = layer({ filename });
  const infra = Layer.merge(base, ClockLive);
  return Layer.mergeAll(
    base,
    ClockLive,
    Layer.provide(TransactionPortLive, base),
    Layer.provide(ProjectRepositoryLive, infra),
    Layer.provide(WorkspaceRepositoryLive, infra),
    Layer.provide(SessionRepositoryLive, infra),
    Layer.provide(WorkRepositoryLive, infra),
    Layer.provide(SealingRepositoryLive, base),
  );
};

const seedProjectWorkspaceAndWork = () =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const projects = yield* ProjectRepository;
    const workspaces = yield* WorkspaceRepository;
    const sessions = yield* SessionRepository;
    const works = yield* WorkRepository;
    yield* tx.transact(
      Effect.gen(function* () {
        yield* projects.create({
          projectId,
          name: "Legacy",
          rootWorkspaceId: workspaceId,
          projectPolicy: makeProjectPolicy({}),
          projectPolicyRevision: parse(Revision)(0),
          defaultConfiguration: {},
          environmentRef: "env:local",
          resourceSource: { _tag: "LegacyUnknown" },
          lifecycle: "Open",
          revision: parse(Revision)(0),
        });
        yield* workspaces.create({
          workspaceId,
          projectId,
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
          agentBinding: responsibilityBound(workspaceId),
          primarySessionId: sessionId,
          currentWorkId: null,
          workspacePolicy: makeWorkspacePolicy({}),
          workspacePolicyRevision: parse(Revision)(0),
          lifecycle: "Active",
          revision: parse(Revision)(0),
        });
        yield* sessions.create({
          sessionId,
          binding: { _tag: "WorkspacePrimary", workspaceId },
          contextEpoch: parse(ContextEpochNumber)(0),
          entries: [],
          checkpoints: [],
          providerContinuation: { state: null },
          modelContinuation: null,
        });
        yield* works.create({
          workId,
          projectId,
          workspaceId,
          objective: "initial goal",
          why: "why",
          constraints: ["c1"],
          completionExpectation: "done",
          verificationMission: {
            goal: "v",
            criteria: [],
            riskRequirements: [],
          },
          provenance: { predecessorWorkId: null, reason: "initial" },
          lifecycle: "Open",
          revision: parse(WorkRevision)(0),
        });
        yield* workspaces.selectCurrentWorkIfRevision(
          workspaceId,
          parse(Revision)(0),
          workId,
          parse(Revision)(1),
        );
      }),
    );
  });

const requireFactory = (): NonNullable<typeof currentFactory> => {
  if (currentFactory === undefined) {
    throw new Error("Schema44TestDatabaseFactory not initialized");
  }
  return currentFactory;
};

describe("Schema 59 release lineage, work sealing, and project rebind persistence", () => {
  it("exposes Schema 59 descriptor and creates immutable tables and triggers", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(59);
    expect(V59_RELEASE_LINEAGE_AND_SEALING_MIGRATION).toMatchObject({
      id: 59,
      name: "v1_release_lineage_and_sealing",
      requiresUserVersion: 58,
    });

    await withSchema44TestDatabase(requireFactory(), async (fixture) => {
      const db = new DatabaseSync(fixture.databaseFilename);
      try {
        expect(
          (db.prepare("PRAGMA user_version").get() as { user_version: number })
            .user_version,
        ).toBe(59);
        const tables = db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
              'arbor_release_lineage',
              'work_sealing_records',
              'project_directory_rebind_audit'
            ) ORDER BY name`,
          )
          .all()
          .map((row) => (row as { name: string }).name);
        expect(tables).toEqual([
          "arbor_release_lineage",
          "project_directory_rebind_audit",
          "work_sealing_records",
        ]);

        db.prepare(
          `INSERT INTO arbor_release_lineage (
            lineage_id, release_version, baseline_schema_version, established_at, source_classification
          ) VALUES (1, '1.0.0', 59, '2026-11-29T08:00:00.000Z', 'FreshV1Install')`,
        ).run();
        expect(() =>
          db
            .prepare(
              `INSERT INTO arbor_release_lineage (
                lineage_id, release_version, baseline_schema_version, established_at, source_classification
              ) VALUES (2, '1.0.0', 59, '2026-11-29T08:00:00.000Z', 'FreshV1Install')`,
            )
            .run(),
        ).toThrow();
      } finally {
        db.close();
      }
    });
  });

  it("hydrates work.sealing, blocks work mutations once sealed, and records replacement once", async () => {
    await withSchema44TestDatabase(requireFactory(), async (fixture) => {
      const db = new DatabaseSync(fixture.databaseFilename);
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* seedProjectWorkspaceAndWork();
              const tx = yield* TransactionPort;
              const works = yield* WorkRepository;
              const sealingStore = yield* WorkSealingStore;

              yield* tx.transact(
                sealingStore.sealWork({
                  workId,
                  sealing: {
                    sealedReadOnly: true,
                    reasonCode: "WorkIntegrityCorrupted",
                    sealedAt: "2026-11-29T08:10:00.000Z",
                    auditSummary: "corrupted checkpoint",
                  },
                }),
              );

              const loaded = yield* tx.transact(works.findById(workId));
              expect(Option.isSome(loaded)).toBe(true);
              if (Option.isSome(loaded)) {
                expect(loaded.value.sealing).toEqual({
                  sealedReadOnly: true,
                  reasonCode: "WorkIntegrityCorrupted",
                  sealedAt: "2026-11-29T08:10:00.000Z",
                  auditSummary: "corrupted checkpoint",
                  replacedByWorkId: null,
                });
              }

              expect(() =>
                db
                  .prepare(
                    `UPDATE work_sealing_records
                      SET audit_summary = 'tampered'
                    WHERE work_id = ?`,
                  )
                  .run(workId),
              ).toThrow();

              const list = yield* tx.transact(
                works.listByWorkspace(workspaceId),
              );
              expect(list).toHaveLength(1);
              expect(list[0]?.sealing?.sealedReadOnly).toBe(true);

              const mutationExit = yield* Effect.exit(
                tx.transact(
                  works.refineIfRevision(
                    workId,
                    parse(WorkRevision)(0),
                    {
                      objective: "mutated",
                      completionExpectation: "done",
                      verificationMission: {
                        goal: "v",
                        criteria: [],
                        riskRequirements: [],
                      },
                    },
                    parse(WorkRevision)(1),
                  ),
                ),
              );
              expect(mutationExit._tag).toBe("Failure");

              yield* tx.transact(
                Effect.gen(function* () {
                  yield* works.create({
                    workId: replacementWorkId,
                    projectId,
                    workspaceId,
                    objective: "replacement",
                    why: "why",
                    constraints: ["c1"],
                    completionExpectation: "done",
                    verificationMission: {
                      goal: "v",
                      criteria: [],
                      riskRequirements: [],
                    },
                    provenance: {
                      predecessorWorkId: workId,
                      reason: "replacement-from-sealed",
                    },
                    lifecycle: "Open",
                    revision: parse(WorkRevision)(0),
                  });
                  yield* sealingStore.markReplacedByWork({
                    sealedWorkId: workId,
                    replacementWorkId,
                  });
                }),
              );

              const afterReplace = yield* tx.transact(
                sealingStore.findByWorkId(workId),
              );
              expect(Option.isSome(afterReplace)).toBe(true);
              if (Option.isSome(afterReplace)) {
                expect(afterReplace.value.replacedByWorkId).toBe(
                  replacementWorkId,
                );
              }
              expect(() =>
                db
                  .prepare(
                    `UPDATE work_sealing_records
                        SET replaced_by_work_id = ?
                      WHERE work_id = ?`,
                  )
                  .run(workId, workId),
              ).toThrow();
            }),
            buildLayer(fixture.databaseFilename),
          ),
        ),
      );
      db.close();
    });
  });

  it("rebinds LegacyUnknown project resourceSource with immutable audit trail", async () => {
    await withSchema44TestDatabase(requireFactory(), async (fixture) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* seedProjectWorkspaceAndWork();
              const tx = yield* TransactionPort;
              const projects = yield* ProjectRepository;
              const rebindResourceSource =
                projects.rebindResourceSourceIfRevision;
              if (rebindResourceSource === undefined) {
                throw new Error(
                  "expected rebindResourceSourceIfRevision on ProjectRepository",
                );
              }

              yield* tx.transact(
                rebindResourceSource(
                  projectId,
                  parse(Revision)(0),
                  {
                    _tag: "Profile",
                    resourceProfileRef: "dir:deadbeef",
                    version: "v1",
                  },
                  parse(Revision)(1),
                  {
                    directoryPath: "/srv/arbor/repo",
                    previousResourceSource: { _tag: "LegacyUnknown" },
                    reboundAt: "2026-11-29T08:15:00.000Z",
                    reboundRevision: parse(Revision)(1),
                    auditSummary: "rebound by operator",
                  },
                  "aud_rebind_1",
                ),
              );

              const reloaded = yield* tx.transact(projects.findById(projectId));
              expect(Option.isSome(reloaded)).toBe(true);
              if (Option.isSome(reloaded)) {
                expect(reloaded.value.revision).toBe(1);
                expect(reloaded.value.resourceSource).toEqual({
                  _tag: "Profile",
                  resourceProfileRef: "dir:deadbeef",
                  version: "v1",
                });
                expect(reloaded.value.directoryRebind).toEqual({
                  directoryPath: "/srv/arbor/repo",
                  previousResourceSource: { _tag: "LegacyUnknown" },
                  reboundAt: "2026-11-29T08:15:00.000Z",
                  reboundRevision: 1,
                  auditSummary: "rebound by operator",
                });
              }
            }),
            buildLayer(fixture.databaseFilename),
          ),
        ),
      );

      const db = new DatabaseSync(fixture.databaseFilename);
      try {
        expect(() =>
          db.prepare("DELETE FROM project_directory_rebind_audit").run(),
        ).toThrow();
        expect(() =>
          db
            .prepare(
              "UPDATE project_directory_rebind_audit SET audit_summary = 'tampered'",
            )
            .run(),
        ).toThrow();
      } finally {
        db.close();
      }
    });
  });
});
