import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import {
  diffRepoHashes,
  runArborDaemonUntil,
  runSingleAgentBaseline,
  snapshotRepoHashes,
} from "./daemon-driver.mjs";
import { prepareExp5 } from "./fixtures-deep-exp5.mjs";
import { prepareExp6 } from "./fixtures-deep-exp6.mjs";

const makeWorkDirs = (workBaseDir, gradeBaseDir, tag) => {
  const suffix = `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const repoDir = join(workBaseDir, `conv-${suffix}`);
  const gradeDir = join(gradeBaseDir, `grade-${suffix}`);
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(gradeDir, { recursive: true });
  return { repoDir, gradeDir };
};

const safeCleanupDirs = (...dirs) => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
};

const gitDiffChars = (repoDir, targetPath) => {
  try {
    const args = targetPath
      ? ["-C", repoDir, "diff", targetPath]
      : ["-C", repoDir, "diff"];
    return execFileSync("git", args, { encoding: "utf8" }).length;
  } catch {
    return 0;
  }
};

/**
 * Exp 5: High-Complexity Coupled Multi-Module Engineering (Single-Agent vs Arbor)
 */
export const runExp5 = async (
  providerConfig,
  armFilter = "all",
  workBaseDir,
  gradeBaseDir,
) => {
  console.log("\n=== Running Exp 5: Coupled Multi-Module Engineering ===");
  const out = {};

  if (armFilter === "all" || armFilter === "single") {
    const { repoDir, gradeDir } = makeWorkDirs(
      workBaseDir,
      gradeBaseDir,
      "exp5-single",
    );
    const fx = prepareExp5(repoDir, gradeDir);
    const run = await runSingleAgentBaseline({
      taskId: "exp5-single",
      repoDir,
      providerConfig,
      objective: fx.singleAgentObjective,
      timeoutMs: 420_000,
      maxExecutions: 3,
    });
    const grade = fx.grade(repoDir);
    const totalDiffChars = gitDiffChars(repoDir);
    safeCleanupDirs(repoDir, gradeDir);
    out.singleAgent = {
      run,
      grade,
      humanReviewSurfaceChars: totalDiffChars,
    };
    console.log(
      `[Exp5 Single] passed=${grade.passed} invariantsIntact=${grade.invariantsIntact} diffChars=${totalDiffChars} tokens=${run.telemetry.tokens.totalTokens}`,
    );
  }

  if (armFilter === "all" || armFilter === "arbor") {
    const { repoDir, gradeDir } = makeWorkDirs(
      workBaseDir,
      gradeBaseDir,
      "exp5-arbor",
    );
    const fx = prepareExp5(repoDir, gradeDir);
    let integrationAssigned = false;

    const rootIdStr = String(
      await (async () => {
        // placeholder resolved inside setup/isDone via snap.activeWorkspaces
        return "";
      })(),
    );
    void rootIdStr;
    let capturedRootId = null;

    const run = await runArborDaemonUntil({
      taskId: "exp5-arbor",
      repoDir,
      providerConfig,
      maxTicks: 48,
      timeoutMs: 1_500_000,
      rootResponsibility: fx.rootResponsibility,
      setup: (ctx) =>
        Effect.gen(function* () {
          capturedRootId = String(ctx.runtime.rootWorkspaceId);
          yield* ctx.createChild(fx.childSpecs.core);
          const pricingWs = yield* ctx.createChild(fx.childSpecs.pricing);
          const discountsWs = yield* ctx.createChild(fx.childSpecs.discounts);
          const taxWs = yield* ctx.createChild(fx.childSpecs.tax);
          const ledgerWs = yield* ctx.createChild(fx.childSpecs.ledger);

          for (const [ws, spec] of [
            [pricingWs, fx.childSpecs.pricing],
            [discountsWs, fx.childSpecs.discounts],
            [taxWs, fx.childSpecs.tax],
            [ledgerWs, fx.childSpecs.ledger],
          ]) {
            yield* ctx.assignWork({
              workspaceId: ws,
              objective: spec.objective,
              verificationMission: spec.verificationMission,
            });
          }
          return {};
        }),
      onTickBeforeDispatch: (snap, ctx) =>
        Effect.gen(function* () {
          const rootId = String(ctx.runtime.rootWorkspaceId);
          const hasRootWork = snap.works.some((w) => w.workspace_id === rootId);
          if (
            !integrationAssigned &&
            !hasRootWork &&
            snap.activeExecs.length === 0 &&
            snap.acceptances.length >= 5
          ) {
            integrationAssigned = true;
            yield* ctx.assignWork({
              workspaceId: ctx.runtime.rootWorkspaceId,
              objective: fx.rootIntegrationObjective,
              verificationMission: {
                goal: "Verify end-to-end billing pipeline and all 6 module unit tests pass cleanly.",
                criteria: [
                  {
                    criterionId: "all-unittests",
                    requirement:
                      "`python3 -m unittest discover -s tests` exits 0.",
                    required: true,
                  },
                  {
                    criterionId: "pipeline-keys",
                    requirement:
                      "Verify `process_invoice` returns a dict containing exact keys `entry_id`, `applied_codes`, `net_minor`, `tax_minor`, `grand_total_minor`.",
                    required: true,
                  },
                ],
                riskRequirements: ["Read-only verification only."],
              },
            });
          }
        }),
      isDone: (snap) => {
        if (snap.acceptances.length < 5) return false;
        const rootWorks = snap.works.filter(
          (w) => w.workspace_id === capturedRootId,
        );
        if (rootWorks.length === 0) return false;
        const rootPassed = rootWorks.some(
          (w) =>
            snap.passedWorkIds.includes(w.work_id) || w.lifecycle !== "Open",
        );
        return (
          rootPassed &&
          snap.activeExecs.length === 0 &&
          snap.openVerifs.length === 0
        );
      },
    });
    const grade = fx.grade(repoDir);
    const rootReviewSurfaceChars = gitDiffChars(
      repoDir,
      "src/reconcile/pipeline.py",
    );
    const totalDiffChars = gitDiffChars(repoDir);
    safeCleanupDirs(repoDir, gradeDir);
    out.arborRecursive = {
      run,
      grade,
      humanReviewSurfaceChars: rootReviewSurfaceChars,
      totalDiffChars,
    };
    console.log(
      `[Exp5 Arbor] passed=${grade.passed} invariantsIntact=${grade.invariantsIntact} stop=${run.stopReason} acceptances=${run.telemetry.acceptances.length} reviewChars=${rootReviewSurfaceChars}/${totalDiffChars} tokens=${run.telemetry.tokens.totalTokens}`,
    );
  }

  return out;
};

/**
 * Exp 6: 3-Layer Recursive Tree (Root -> Sub-Manager x2 -> Leaf x4)
 */
export const runExp6 = async (
  providerConfig,
  _armFilter = "arbor",
  workBaseDir,
  gradeBaseDir,
) => {
  console.log("\n=== Running Exp 6: 3-Layer Recursive Error Convergence ===");
  const { repoDir, gradeDir } = makeWorkDirs(
    workBaseDir,
    gradeBaseDir,
    "exp6-arbor",
  );
  const fx = prepareExp6(repoDir, gradeDir);
  const before = snapshotRepoHashes(repoDir);

  let subIngWs;
  let subAnaWs;
  let leafParserWork;
  let leafNormalizerWork;
  let leafAggWork;
  let leafExporterWork;

  let ingSchemaWork = null;
  let ingIntegrationWork = null;
  let anaTriageWork = null;
  let anaIntegrationWork = null;
  let rootCommonWork = null;
  let rootIntegrationWork = null;
  let capturedRootIdExp6 = null;

  const hasOpenWork = (snap, wsId) =>
    snap.works.some(
      (w) => w.workspace_id === String(wsId) && w.lifecycle === "Open",
    );
  const isBlocked = (snap, workId) =>
    snap.openBlockers.some((b) => b.work_id === String(workId));
  const isAccepted = (snap, workId) =>
    snap.acceptances.some((a) => a.work_id === String(workId));

  const run = await runArborDaemonUntil({
    taskId: "exp6-arbor",
    repoDir,
    providerConfig,
    maxTicks: 64,
    timeoutMs: 1_800_000,
    rootResponsibility: {
      purpose:
        "Resolve cross-subtree common schema escalations locally at Root, accept both Sub-Managers, and integrate src/app.py.",
      ownedResponsibilities: [
        "Direct-child assign_work, guide_child, review_delivery, cancel_child_work work on direct children sub-ingestion & sub-analytics.",
        "In InboxEpisode (or WorkEpisode), whenever sub-ingestion or sub-analytics appears in readyResults via list_workspaces / read_workspace, accept its verified in-scope delivery via review_delivery(resultRef, decision='Accept') WITHOUT allowOutOfScopeIntegration.",
      ],
      obligations: [
        "Never leak leaf-parser/normalizer/schema issues into Root except cross-subtree common contract changes.",
        "When assigning any Work, put ONLY executable Python test / import checks in verificationMission.criteria — NEVER require git diff, git status, or repo-scope checks (verifiers run in clean snapshot copies without git history).",
        "If sub-analytics escalates for `src/common/record.py`, ONLY assign `src/common/record.py` repair work on `current` (`Root`), verify it, and use `guide_child` on `sub-analytics` once `sub-analytics` has an Open Work (or accept `sub-analytics` deliveries); do NOT re-assign `sub-analytics` prematurely while its leaves are still working.",
        "When assigning `sub-ingestion` integration work (`src/ingestion/pipeline.py`): `ingest_to_records(lines)` MUST parse via `parse_line`, normalize via `normalize_record`, and return `TelemetryRecord(..., value=normalized.value_ms, unit='ms', ...)` (converting s/us -> ms), verified by executing `ingest_to_records(['tenant=a metric=m value=1.0 unit=s'])[0].value == 1000.0`.",
        "When assigning `sub-analytics` integration work (`src/analytics/pipeline.py`): `analyze_records(records)` MUST compose `aggregate_by_tenant` and `export_report`.",
        "For final Root integration in `src/app.py`: only assign/execute Root `src/app.py` AFTER `sub-ingestion` (`src/ingestion/pipeline.py`) and `sub-analytics` (`src/analytics/pipeline.py`) have both been verified and accepted into Root; `run_telemetry_pipeline(raw_lines)` must compose `ingest_to_records` and `analyze_records`.",
      ],
      includes: [],
      excludes: [],
      interfaces: [],
    },
    setup: (ctx) =>
      Effect.gen(function* () {
        capturedRootIdExp6 = String(ctx.runtime.rootWorkspaceId);
        subIngWs = yield* ctx.createChild(fx.treeSpecs.subIngestion);
        subAnaWs = yield* ctx.createChild(fx.treeSpecs.subAnalytics);

        const lpWs = yield* ctx.createChild({
          ...fx.treeSpecs.leafParser,
          parentWorkspaceId: subIngWs,
        });
        const lnWs = yield* ctx.createChild({
          ...fx.treeSpecs.leafNormalizer,
          parentWorkspaceId: subIngWs,
        });
        const laWs = yield* ctx.createChild({
          ...fx.treeSpecs.leafAggregator,
          parentWorkspaceId: subAnaWs,
        });
        const leWs = yield* ctx.createChild({
          ...fx.treeSpecs.leafExporter,
          parentWorkspaceId: subAnaWs,
        });

        leafParserWork = yield* ctx.assignWork({
          workspaceId: lpWs,
          objective: fx.treeSpecs.leafParser.objective,
          verificationMission: fx.treeSpecs.leafParser.verificationMission,
        });
        leafNormalizerWork = yield* ctx.assignWork({
          workspaceId: lnWs,
          objective: fx.treeSpecs.leafNormalizer.objective,
          verificationMission: fx.treeSpecs.leafNormalizer.verificationMission,
        });
        leafAggWork = yield* ctx.assignWork({
          workspaceId: laWs,
          objective: fx.treeSpecs.leafAggregator.objective,
          verificationMission: fx.treeSpecs.leafAggregator.verificationMission,
        });
        leafExporterWork = yield* ctx.assignWork({
          workspaceId: leWs,
          objective: fx.treeSpecs.leafExporter.objective,
          verificationMission: fx.treeSpecs.leafExporter.verificationMission,
        });

        return { subIngWs, subAnaWs };
      }),
    onTickBeforeDispatch: (snap, ctx) =>
      Effect.gen(function* () {
        const rootId = ctx.runtime.rootWorkspaceId;

        if (snap.activeExecs.length === 0) {
          const passedRootWork = snap.passedVerifications?.find((v) => {
            const w = snap.works.find((wk) => wk.work_id === v.work_id);
            const obj = String(w?.objective ?? "");
            return (
              w &&
              w.workspace_id === String(rootId) &&
              w.lifecycle === "Open" &&
              v.work_id !== String(rootIntegrationWork ?? "") &&
              !obj.includes("run_telemetry_pipeline") &&
              !obj.includes("src/app.py")
            );
          });
          if (passedRootWork) {
            yield* ctx.acceptRootWork({
              workId: passedRootWork.work_id,
              targetWorkRevision: passedRootWork.target_work_revision,
              verificationId: passedRootWork.verification_id,
            });
            return;
          }
        }

        if (
          !ingSchemaWork &&
          isBlocked(snap, leafNormalizerWork) &&
          !hasOpenWork(snap, subIngWs)
        ) {
          ingSchemaWork = yield* ctx.assignWork({
            workspaceId: subIngWs,
            objective: fx.layerPrompts.subIngestionSchemaRepair.objective,
            verificationMission:
              fx.layerPrompts.subIngestionSchemaRepair.verificationMission,
          });
        }

        const hasExistingWork = (wsId, fragment) =>
          snap.works.some(
            (w) =>
              w.workspace_id === String(wsId) &&
              String(w.objective ?? "").includes(fragment),
          );

        if (
          !ingIntegrationWork &&
          snap.activeExecs.length === 0 &&
          !hasOpenWork(snap, subIngWs) &&
          !hasExistingWork(subIngWs, "pipeline.py") &&
          isAccepted(snap, leafParserWork) &&
          isAccepted(snap, leafNormalizerWork)
        ) {
          ingIntegrationWork = yield* ctx.assignWork({
            workspaceId: subIngWs,
            objective: fx.layerPrompts.subIngestionIntegration.objective,
            verificationMission:
              fx.layerPrompts.subIngestionIntegration.verificationMission,
          });
        }

        if (
          !anaTriageWork &&
          isBlocked(snap, leafExporterWork) &&
          !hasOpenWork(snap, subAnaWs)
        ) {
          anaTriageWork = yield* ctx.assignWork({
            workspaceId: subAnaWs,
            objective: fx.layerPrompts.subAnalyticsEscalationTriage.objective,
            verificationMission:
              fx.layerPrompts.subAnalyticsEscalationTriage.verificationMission,
          });
        }

        if (
          !rootCommonWork &&
          anaTriageWork !== null &&
          isBlocked(snap, anaTriageWork) &&
          !hasOpenWork(snap, rootId)
        ) {
          rootCommonWork = yield* ctx.assignWork({
            workspaceId: rootId,
            objective: fx.layerPrompts.rootCommonSchemaRepair.objective,
            verificationMission:
              fx.layerPrompts.rootCommonSchemaRepair.verificationMission,
          });
        }

        if (
          !anaIntegrationWork &&
          anaTriageWork !== null &&
          isAccepted(snap, anaTriageWork) &&
          !hasOpenWork(snap, subAnaWs) &&
          !hasExistingWork(subAnaWs, "pipeline.py") &&
          isAccepted(snap, leafAggWork) &&
          isAccepted(snap, leafExporterWork)
        ) {
          anaIntegrationWork = yield* ctx.assignWork({
            workspaceId: subAnaWs,
            objective: fx.layerPrompts.subAnalyticsIntegration.objective,
            verificationMission:
              fx.layerPrompts.subAnalyticsIntegration.verificationMission,
          });
        }

        const subIngIntegrationDone = snap.works.some(
          (w) =>
            w.workspace_id === String(subIngWs) &&
            w.work_id !== String(ingSchemaWork ?? "") &&
            isAccepted(snap, w.work_id),
        );
        const subAnaIntegrationDone = snap.works.some(
          (w) =>
            w.workspace_id === String(subAnaWs) &&
            w.work_id !== String(anaTriageWork ?? "") &&
            isAccepted(snap, w.work_id),
        );

        if (
          !rootIntegrationWork &&
          snap.activeExecs.length === 0 &&
          subIngIntegrationDone &&
          subAnaIntegrationDone &&
          !hasOpenWork(snap, rootId)
        ) {
          rootIntegrationWork = yield* ctx.assignWork({
            workspaceId: rootId,
            objective: fx.layerPrompts.rootIntegration.objective,
            verificationMission:
              fx.layerPrompts.rootIntegration.verificationMission,
          });
        }
      }),
    isDone: (snap) => {
      if (snap.activeExecs.length > 0 || snap.openVerifs.length > 0) {
        return false;
      }
      if (rootIntegrationWork) {
        const workIdStr = String(rootIntegrationWork);
        return (
          snap.passedWorkIds.includes(workIdStr) ||
          snap.works.some(
            (w) => w.work_id === workIdStr && w.lifecycle !== "Open",
          )
        );
      }
      const subIngReady = snap.works.some(
        (w) =>
          w.workspace_id === String(subIngWs) &&
          w.work_id !== String(ingSchemaWork ?? "") &&
          (snap.passedWorkIds.includes(w.work_id) ||
            isAccepted(snap, w.work_id)),
      );
      const subAnaReady = snap.works.some(
        (w) =>
          w.workspace_id === String(subAnaWs) &&
          w.work_id !== String(anaTriageWork ?? "") &&
          (snap.passedWorkIds.includes(w.work_id) ||
            isAccepted(snap, w.work_id)),
      );
      if (!subIngReady || !subAnaReady) return false;
      const otherRootWork = snap.works.find(
        (w) =>
          w.workspace_id === capturedRootIdExp6 &&
          w.work_id !== String(rootCommonWork ?? "") &&
          (snap.passedWorkIds.includes(w.work_id) || w.lifecycle !== "Open"),
      );
      return Boolean(otherRootWork);
    },
  });

  const after = snapshotRepoHashes(repoDir);
  const rootDiff = diffRepoHashes(before, after);
  const rootReviewChars = gitDiffChars(repoDir, "src/app.py");
  const totalDiffChars = gitDiffChars(repoDir);
  const grade = fx.grade(repoDir);
  safeCleanupDirs(repoDir, gradeDir);

  const subIngId = String(subIngWs);
  const subAnaId = String(subAnaWs);
  const blockActions =
    run.telemetry.w2wSummary?.actionCounts?.escalate ??
    run.telemetry.blockers?.length ??
    0;
  const inboxEntries = run.telemetry.inboxSummary?.entries ?? [];
  const subIngEscalated = inboxEntries.some(
    (e) =>
      String(e.workspaceId) === String(capturedRootIdExp6) &&
      String(e.entryKey ?? "").startsWith("w2w-alert:") &&
      String(e.summaryPreview ?? "").includes(subIngId),
  );

  const rootHadCommonEscalation =
    rootCommonWork !== null ||
    run.telemetry.works.some(
      (w) =>
        String(w.workspaceId) === String(capturedRootIdExp6) &&
        String(w.objectivePreview ?? "").includes("record.py"),
    ) ||
    inboxEntries.some(
      (e) =>
        String(e.workspaceId) === String(capturedRootIdExp6) &&
        String(e.entryKey ?? "").startsWith("w2w-alert:") &&
        String(e.summaryPreview ?? "").includes(subAnaId),
    );

  const res = {
    run,
    grade,
    rootDiff,
    humanReviewSurfaceChars: rootReviewChars,
    totalDiffChars,
    treeStats: {
      subIngestionResolvedLocally: !subIngEscalated && ingSchemaWork !== null,
      subAnalyticsEscalatedToRoot: rootHadCommonEscalation,
      totalEscalations: blockActions,
      totalAcceptances: run.telemetry.acceptances.length,
    },
  };
  console.log(
    `[Exp6 3-Layer Arbor] passed=${grade.passed} stop=${run.stopReason} L1_local_ing=${res.treeStats.subIngestionResolvedLocally} L1_up_ana=${res.treeStats.subAnalyticsEscalatedToRoot} acceptances=${res.treeStats.totalAcceptances} tokens=${run.telemetry.tokens.totalTokens}`,
  );
  return res;
};
