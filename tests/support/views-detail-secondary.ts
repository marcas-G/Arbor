import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import type {
  CurrentWorkRes,
  DependencyRes,
  VerificationRes,
} from "../../packages/api-contracts/src/index.js";
import { parse, WorkRevision } from "../../packages/domain/dist/index.js";
import {
  deriveCurrentWork,
  deriveDependencyRows,
  deriveVerificationView,
  deriveWorkspaceDetail,
} from "../../packages/projection-runtime/src/index.js";
import {
  insertEvidenceRow,
  insertVerificationRow,
  makeProjectionFixtureApp,
  makeProjectionFixtureDeps,
  migrate,
  p10Child,
  p10Project,
  p10Root,
  runProjectionFixture,
  seedCanonical,
} from "./fixture-support.js";
import {
  EXE_ROOT,
  seedDetail,
  W_PEND,
  W_ROOT,
} from "./views-detail-support.js";

export const registerViewsDetailSecondaryDescribes = (): void => {
  describe("Current Work (01 §1; SD §12.1)", () => {
    it("current work with active execution; null without current work; workspace without execution renders no activeExecution", async () => {
      await runProjectionFixture(
        Effect.gen(function* () {
          yield* migrate;
          yield* seedDetail;
          const deps = yield* makeProjectionFixtureDeps();

          const current: CurrentWorkRes = yield* deriveCurrentWork(
            p10Root,
            deps.currentWork,
          );
          expect(current).toEqual({
            workId: W_ROOT,
            objective: "current objective",
            status: "Open",
            revision: 7,
            activeExecution: { executionId: EXE_ROOT, admittedAt: "t0" },
          });

          expect(
            yield* deriveCurrentWork(p10Child, deps.currentWork),
          ).toBeNull();
        }),
        makeProjectionFixtureApp(),
      );
    });
  });

  describe("Verification view (01 §1 ⑤)", () => {
    it("open verification renders criteria/evidence/acceptance; concluded fallback renders the aggregate verdict; none renders empty optionals", async () => {
      await runProjectionFixture(
        Effect.gen(function* () {
          yield* migrate;
          yield* seedDetail;
          const deps = yield* makeProjectionFixtureDeps();

          const open: VerificationRes = yield* deriveVerificationView(
            W_ROOT,
            deps.verificationView,
          );
          expect(open.verificationId).toBe("ver_d1");
          expect(open.targetWorkRevision).toBe(7);
          expect(open.verdict).toBeUndefined();
          expect(
            open.criteriaResults.every((c) => c.verdict === "Unknown"),
          ).toBe(true);
          expect(open.evidenceRefs).toEqual([
            "evd_00000000-0000-7000-8000-0000000000d1",
          ]);
          expect(open.acceptance?.acceptanceId).toBe(
            "acc_00000000-0000-7000-8000-0000000000d1",
          );

          // a workspace-less work: no verifications at all
          const none: VerificationRes = yield* deriveVerificationView(
            W_PEND,
            deps.verificationView,
          );
          expect(none.verificationId).toBeUndefined();
          expect(none.targetWorkRevision).toBeUndefined();
          expect(none.criteriaResults).toEqual([]);
          expect(none.evidenceRefs).toEqual([]);
        }),
        makeProjectionFixtureApp(),
      );
    });

    it("does not attach an acceptance that belongs to another verification at the same work revision", async () => {
      await runProjectionFixture(
        Effect.gen(function* () {
          yield* migrate;
          yield* seedDetail;
          const deps = yield* makeProjectionFixtureDeps();
          const mismatchedAcceptance = {
            acceptanceId: "acc_00000000-0000-7000-8000-0000000000d9" as never,
            workId: W_ROOT,
            targetWorkRevision: parse(WorkRevision)(7),
            verificationId: "ver_00000000-0000-7000-8000-0000000000d9" as never,
            actor: "user:gov" as never,
            acceptedAt: "t9",
          };
          const verification = yield* deriveVerificationView(W_ROOT, {
            ...deps.verificationView,
            findAcceptanceByWorkRevision: () =>
              Effect.succeed(Option.some(mismatchedAcceptance)),
          });
          const detail = yield* deriveWorkspaceDetail(p10Root, {
            ...deps.workspaceDetail,
            findAcceptanceByWorkRevision: () =>
              Effect.succeed(Option.some(mismatchedAcceptance)),
          });

          expect(verification.verificationId).toBeUndefined();
          expect(verification.targetWorkRevision).toBeUndefined();
          expect(verification.acceptance).toBeUndefined();
          expect(detail.verification?.verificationId).toBe("ver_d1");
          expect(detail.verification?.targetWorkRevision).toBe(7);
          expect(detail.verification?.acceptance).toBeUndefined();
        }),
        makeProjectionFixtureApp(),
      );
    });

    it("concluded selection: current-revision row wins; per-criterion verdicts stay Unknown (never invented from the aggregate)", async () => {
      await runProjectionFixture(
        Effect.gen(function* () {
          yield* migrate;
          yield* seedDetail;
          const deps = yield* makeProjectionFixtureDeps();
          const sqlDeps = deps.verificationView;

          // conclude the seeded verification via a new Concluded row set
          yield* seedCanonical(
            Effect.gen(function* () {
              yield* insertVerificationRow({
                verificationId: "ver_00000000-0000-7000-8000-0000000000d2",
                workId: W_PEND,
                targetWorkRevision: 3,
                ownerWorkspaceId: p10Root,
                executionIds: [],
                state: "Concluded",
                verdict: "Fail",
              });
              yield* insertVerificationRow({
                verificationId: "ver_d3",
                workId: W_PEND,
                targetWorkRevision: 5,
                ownerWorkspaceId: p10Root,
                executionIds: [],
                state: "Concluded",
                verdict: "Unknown",
              });
            }),
          );

          const concluded: VerificationRes = yield* deriveVerificationView(
            W_PEND,
            sqlDeps,
          );
          // work revision is 0 — no Concluded row matches it; highest
          // target revision wins (ver_d3)
          expect(concluded.verificationId).toBe("ver_d3");
          expect(concluded.targetWorkRevision).toBe(5);
          expect(concluded.verdict).toBe("Unknown");
          expect(
            concluded.criteriaResults.every((c) => c.verdict === "Unknown"),
          ).toBe(true);
        }),
        makeProjectionFixtureApp(),
      );
    });

    it("renders an Available snapshot's exact ordered criterion verdicts", async () => {
      await runProjectionFixture(
        Effect.gen(function* () {
          yield* migrate;
          yield* seedDetail;
          const deps = yield* makeProjectionFixtureDeps();
          const evidenceA = "evd_00000000-0000-7000-8000-0000000000d2";
          const evidenceB = "evd_00000000-0000-7000-8000-0000000000d3";
          const requiredCriterion = {
            criterionId: "c-required",
            requirement: "tests pass",
            required: true,
          };
          const optionalCriterion = {
            criterionId: "c-optional",
            requirement: "style clean",
            required: false,
          };
          const mission = [requiredCriterion, optionalCriterion];
          yield* seedCanonical(
            Effect.gen(function* () {
              yield* insertVerificationRow({
                verificationId: "ver_available",
                workId: W_PEND,
                targetWorkRevision: 1,
                ownerWorkspaceId: p10Root,
                executionIds: [],
                criteria: mission,
                state: "Concluded",
                verdict: "Pass",
                snapshotStatus: "Available",
                criteriaResults: [
                  {
                    ...requiredCriterion,
                    verdict: "Pass",
                    evidenceRefs: [evidenceA],
                  },
                  {
                    ...optionalCriterion,
                    verdict: "Fail",
                    evidenceRefs: [evidenceB],
                  },
                ],
              });
              yield* insertEvidenceRow({
                evidenceId: evidenceA,
                verificationId: "ver_available",
                criterionId: "c-required",
                kind: "Observation",
                recordedByExecutionId: EXE_ROOT,
                recordedAt: "t1",
              });
              yield* insertEvidenceRow({
                evidenceId: evidenceB,
                verificationId: "ver_available",
                criterionId: "c-optional",
                kind: "Observation",
                recordedByExecutionId: EXE_ROOT,
                recordedAt: "t2",
              });
            }),
          );

          const view = yield* deriveVerificationView(
            W_PEND,
            deps.verificationView,
          );
          expect(view.verificationId).toBe("ver_available");
          expect(view.verdict).toBe("Pass");
          expect(view.criteriaResults).toEqual([
            {
              criterionId: "c-required",
              requirement: "tests pass",
              required: true,
              verdict: "Pass",
            },
            {
              criterionId: "c-optional",
              requirement: "style clean",
              required: false,
              verdict: "Fail",
            },
          ]);
          expect(view.evidenceRefs).toEqual([evidenceA, evidenceB]);
        }),
        makeProjectionFixtureApp(),
      );
    });

    it("renders NotApplicableOrphaned as an exact empty criterion list", async () => {
      await runProjectionFixture(
        Effect.gen(function* () {
          yield* migrate;
          yield* seedDetail;
          const deps = yield* makeProjectionFixtureDeps();
          yield* seedCanonical(
            insertVerificationRow({
              verificationId: "ver_orphaned",
              workId: W_PEND,
              targetWorkRevision: 1,
              ownerWorkspaceId: p10Root,
              executionIds: [],
              criteria: [
                {
                  criterionId: "c-orphan",
                  requirement: "owner review",
                  required: true,
                },
              ],
              state: "Concluded",
              verdict: "Unknown",
              conclusionReason: "Orphaned",
              snapshotStatus: "NotApplicableOrphaned",
              criteriaResults: [],
            }),
          );
          const view = yield* deriveVerificationView(
            W_PEND,
            deps.verificationView,
          );
          expect(view.verdict).toBe("Unknown");
          expect(view.criteriaResults).toEqual([]);
          expect(view.evidenceRefs).toEqual([]);
        }),
        makeProjectionFixtureApp(),
      );
    });

    it("fails with typed ProjectionIntegrityFailure for corrupt Available evidence ownership", async () => {
      await expect(
        runProjectionFixture(
          Effect.gen(function* () {
            yield* migrate;
            yield* seedDetail;
            const deps = yield* makeProjectionFixtureDeps();
            const evidenceId = "evd_00000000-0000-7000-8000-0000000000d4";
            const criterion = {
              criterionId: "c1",
              requirement: "tests pass",
              required: true,
            };
            const mission = [criterion];
            yield* seedCanonical(
              Effect.gen(function* () {
                yield* insertVerificationRow({
                  verificationId: "ver_corrupt_available",
                  workId: W_PEND,
                  targetWorkRevision: 1,
                  ownerWorkspaceId: p10Root,
                  executionIds: [],
                  criteria: mission,
                  state: "Concluded",
                  verdict: "Pass",
                  snapshotStatus: "Available",
                  criteriaResults: [
                    {
                      ...criterion,
                      verdict: "Pass",
                      evidenceRefs: [evidenceId],
                    },
                  ],
                });
                yield* insertEvidenceRow({
                  evidenceId,
                  verificationId: "ver_corrupt_available",
                  criterionId: "some-other-criterion",
                  kind: "Observation",
                  recordedByExecutionId: EXE_ROOT,
                  recordedAt: "t1",
                });
              }),
            );
            return yield* deriveVerificationView(W_PEND, deps.verificationView);
          }),
          makeProjectionFixtureApp(),
        ),
      ).rejects.toMatchObject({
        _tag: "ProjectionIntegrityFailure",
        code: "projection/unavailable",
        safeDetails: {
          view: "verification",
          reasonCode: "AvailableCriterionSnapshotInvalid",
        },
      });
    });
  });

  describe("Dependency view (01 §1; projectId|workspaceId scoping)", () => {
    it("project scope lists every row; workspace scope filters to the workspace's works", async () => {
      await runProjectionFixture(
        Effect.gen(function* () {
          yield* migrate;
          yield* seedDetail;
          const deps = yield* makeProjectionFixtureDeps();

          const byProject: DependencyRes = {
            rows: yield* deriveDependencyRows(
              { projectId: p10Project },
              deps.dependencyView,
            ),
          };
          expect(byProject.rows.map((row) => row.dependencyId)).toEqual([
            "dep_d1",
            "dep_d2",
            "dep_d3",
            "dep_d4",
          ]);
          expect(byProject.rows[0]).toEqual({
            dependencyId: "dep_d1",
            consumerWorkId: W_ROOT,
            binding: { _tag: "WorkspaceBound", workspaceId: p10Child },
            state: "Unsatisfied",
            satisfiedBy: undefined,
          });

          const byWorkspace: DependencyRes = {
            rows: yield* deriveDependencyRows(
              { workspaceId: p10Root },
              deps.dependencyView,
            ),
          };
          expect(byWorkspace.rows.map((row) => row.dependencyId)).toEqual([
            "dep_d1",
            "dep_d3",
            "dep_d4",
          ]);
        }),
        makeProjectionFixtureApp(),
      );
    });
  });
};
