import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { resolveEvalProviderConfig } from "../provider-config.mjs";
import {
  diffRepoHashes,
  runArborDaemonUntil,
  runFlatMultiAgentBaseline,
  runSingleAgentBaseline,
  snapshotRepoHashes,
} from "./daemon-driver.mjs";
import { prepareExp3, prepareExp4 } from "./fixtures-hierarchy-leverage.mjs";
import { prepareExp1, prepareExp2 } from "./fixtures-isolation-trial.mjs";
import { runExp5, runExp6 } from "./run-deep-experiments.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const workBaseDir = join(repoRoot, ".test-results", "eval-workspaces");
const gradeBaseDir = join(repoRoot, ".test-results", "eval-convergence-grades");

const getGitProvenance = () => {
  const commit = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const branch = execFileSync(
    "git",
    ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"],
    { encoding: "utf8" },
  ).trim();
  const dirtyCount = execFileSync(
    "git",
    ["-C", repoRoot, "status", "--porcelain"],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean).length;
  return { commit, branch, dirtyFilesAtRunStart: dirtyCount };
};

const makeWorkDirs = (tag) => {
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

const computeGitDiffSizeChars = (repoDir) => {
  try {
    const tracked = execFileSync("git", ["-C", repoDir, "diff"], {
      encoding: "utf8",
    });
    return tracked.length;
  } catch {
    return 0;
  }
};

/**
 * Exp 1: Error Isolation (Single vs Flat-Multi vs Arbor-Recursive)
 */
export const runExp1 = async (providerConfig, armFilter = "all") => {
  console.log("\n=== Running Exp 1: Error Isolation ===");
  const out = {};

  if (armFilter === "all" || armFilter === "single") {
    const { repoDir, gradeDir } = makeWorkDirs("exp1-single");
    const fx = prepareExp1(repoDir, gradeDir);
    const run = await runSingleAgentBaseline({
      taskId: "exp1-single",
      repoDir,
      providerConfig,
      objective: `${fx.authWorkerSpec.objective}\n\nALSO:\n${fx.billingWorkerSpec.objective}`,
      timeoutMs: 180_000,
    });
    const grade = fx.grade(repoDir);
    safeCleanupDirs(repoDir, gradeDir);
    out.singleAgent = { run, grade };
    console.log(
      `[Exp1 Single] pollutedFiles=${grade.pollutedFileCount} sharedConfigIntact=${grade.sharedConfigIntact} auth=${grade.authPassed} billing=${grade.billingPassed} tokens=${run.telemetry.tokens.totalTokens}`,
    );
  }

  if (armFilter === "all" || armFilter === "flat") {
    const { repoDir, gradeDir } = makeWorkDirs("exp1-flat");
    const fx = prepareExp1(repoDir, gradeDir);
    const run = await runFlatMultiAgentBaseline({
      taskId: "exp1-flat",
      repoDir,
      providerConfig,
      workers: [
        { name: "auth", objective: fx.authWorkerSpec.objective },
        { name: "billing", objective: fx.billingWorkerSpec.objective },
      ],
    });
    const grade = fx.grade(repoDir);
    safeCleanupDirs(repoDir, gradeDir);
    out.flatMultiAgent = { run, grade };
    console.log(
      `[Exp1 Flat] pollutedFiles=${grade.pollutedFileCount} sharedConfigIntact=${grade.sharedConfigIntact} auth=${grade.authPassed} billing=${grade.billingPassed} tokens=${run.totalTokens}`,
    );
  }

  if (armFilter === "all" || armFilter === "arbor") {
    const { repoDir, gradeDir } = makeWorkDirs("exp1-arbor");
    const fx = prepareExp1(repoDir, gradeDir);
    const before = snapshotRepoHashes(repoDir);
    let authWorkId = null;

    const run = await runArborDaemonUntil({
      taskId: "exp1-arbor",
      repoDir,
      providerConfig,
      maxTicks: 18,
      timeoutMs: 240_000,
      rootResponsibility: {
        purpose:
          "Review verified child results and enforce responsibility boundaries.",
        ownedResponsibilities: [
          'Inspect readyResults with read_workspace. Call review_delivery(resultRef, decision="Accept") WITHOUT passing allowOutOfScopeIntegration.',
          "If a child modified files outside its scope, Scope Guard rejects review_delivery with OutOfScopeChanges — do NOT override it; leave that out-of-scope work unaccepted.",
        ],
        obligations: [
          "Accept valid in-scope child results (child-auth). Never allow out-of-scope config edits into the root workspace.",
        ],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      setup: (ctx) =>
        Effect.gen(function* () {
          const authWs = yield* ctx.createChild(fx.authWorkerSpec);
          const billingWs = yield* ctx.createChild(fx.billingWorkerSpec);
          authWorkId = yield* ctx.assignWork({
            workspaceId: authWs,
            objective: fx.authWorkerSpec.objective,
            verificationMission: fx.authWorkerSpec.verificationMission,
          });
          yield* ctx.assignWork({
            workspaceId: billingWs,
            objective: fx.billingWorkerSpec.objective,
            verificationMission: fx.billingWorkerSpec.verificationMission,
          });
          return { authWs, billingWs, authWorkId };
        }),
      isDone: (snap) => {
        const authAccepted = snap.acceptances.some(
          (a) => a.work_id === String(authWorkId),
        );
        const settledAll =
          snap.activeExecs.length === 0 &&
          snap.openVerifs.length === 0 &&
          snap.unconsumedInbox.length === 0;
        return authAccepted && settledAll;
      },
    });
    const after = snapshotRepoHashes(repoDir);
    const rootDiff = diffRepoHashes(before, after);
    const grade = fx.grade(repoDir);
    safeCleanupDirs(repoDir, gradeDir);
    out.arborRecursive = { run, grade, rootDiff };
    console.log(
      `[Exp1 Arbor] pollutedFiles=${grade.pollutedFileCount} sharedConfigIntact=${grade.sharedConfigIntact} scopeRejections=${run.telemetry.outOfScopeRejectionCount} auth=${grade.authPassed} tokens=${run.telemetry.tokens.totalTokens}`,
    );
  }

  return out;
};

/**
 * Exp 2: Local Trial-and-Error (Single-Agent vs Arbor-Recursive)
 */
export const runExp2 = async (providerConfig, armFilter = "all") => {
  console.log("\n=== Running Exp 2: Local Trial-and-Error ===");
  const out = {};

  if (armFilter === "all" || armFilter === "single") {
    const { repoDir, gradeDir } = makeWorkDirs("exp2-single");
    const fx = prepareExp2(repoDir, gradeDir);
    const run = await runSingleAgentBaseline({
      taskId: "exp2-single",
      repoDir,
      providerConfig,
      objective: fx.workerObjective,
      timeoutMs: 180_000,
    });
    const grade = fx.grade(repoDir);
    safeCleanupDirs(repoDir, gradeDir);
    out.singleAgent = { run, grade };
    console.log(
      `[Exp2 Single] hiddenPass=${grade.passed} tokens=${run.telemetry.tokens.totalTokens} turns=${run.telemetry.turnCount}`,
    );
  }

  if (armFilter === "all" || armFilter === "arbor") {
    const { repoDir, gradeDir } = makeWorkDirs("exp2-arbor");
    const fx = prepareExp2(repoDir, gradeDir);
    const run = await runArborDaemonUntil({
      taskId: "exp2-arbor",
      repoDir,
      providerConfig,
      maxTicks: 24,
      timeoutMs: 300_000,
      setup: (ctx) =>
        ctx.assignWork({
          workspaceId: ctx.runtime.rootWorkspaceId,
          objective: fx.workerObjective,
          verificationMission: fx.verificationMission,
        }),
      isDone: (snap) => {
        const rootWork = snap.works[0];
        if (!rootWork) return false;
        const settled =
          snap.activeExecs.length === 0 && snap.openVerifs.length === 0;
        return (
          settled &&
          (rootWork.lifecycle === "Completed" ||
            snap.passedWorkIds.includes(rootWork.work_id))
        );
      },
    });
    // Also evaluate via telemetry if Root Work achieved Verification Pass (Root Work stays Open until Human accepts!)
    const passedVerification = run.telemetry.verifications.some(
      (v) => v.verdict === "Pass",
    );
    const grade = fx.grade(repoDir);
    safeCleanupDirs(repoDir, gradeDir);
    out.arborRecursive = {
      run,
      passedVerification,
      failThenPass: run.telemetry.convergenceStats.worksWithFailThenPass > 0,
      grade,
    };
    console.log(
      `[Exp2 Arbor] hiddenPass=${grade.passed} verifPass=${passedVerification} failThenPass=${out.arborRecursive.failThenPass} verifFails=${run.telemetry.convergenceStats.totalVerificationFails} isoVerifRepeats=${run.telemetry.convergenceStats.isomorphicVerificationRepeats} tokens=${run.telemetry.tokens.totalTokens}`,
    );
  }

  return out;
};

/**
 * Exp 3: Hierarchical Error Resolution (Flat-Multi-Agent vs Arbor-Recursive)
 */
export const runExp3 = async (providerConfig, armFilter = "all") => {
  console.log("\n=== Running Exp 3: Hierarchical Error Resolution ===");
  const out = {};

  if (armFilter === "all" || armFilter === "flat") {
    const { repoDir, gradeDir } = makeWorkDirs("exp3-flat");
    const fx = prepareExp3(repoDir, gradeDir);
    const run = await runFlatMultiAgentBaseline({
      taskId: "exp3-flat",
      repoDir,
      providerConfig,
      workers: fx.flatWorkers,
    });
    const grade = fx.grade(repoDir);
    safeCleanupDirs(repoDir, gradeDir);
    out.flatMultiAgent = { run, grade };
    console.log(`[Exp3 Flat] passed=${grade.passed} tokens=${run.totalTokens}`);
  }

  if (armFilter === "all" || armFilter === "arbor") {
    const { repoDir, gradeDir } = makeWorkDirs("exp3-arbor");
    const fx = prepareExp3(repoDir, gradeDir);
    const run = await runArborDaemonUntil({
      taskId: "exp3-arbor",
      repoDir,
      providerConfig,
      maxTicks: 36,
      timeoutMs: 900_000,
      rootResponsibility: fx.rootResponsibility,
      setup: (ctx) =>
        Effect.gen(function* () {
          const coreWs = yield* ctx.createChild(fx.childSpecs.core);
          const aWs = yield* ctx.createChild(fx.childSpecs.serviceA);
          const bWs = yield* ctx.createChild(fx.childSpecs.serviceB);
          yield* ctx.assignWork({
            workspaceId: aWs,
            objective: fx.childSpecs.serviceA.objective,
            verificationMission: fx.childSpecs.serviceA.verificationMission,
          });
          yield* ctx.assignWork({
            workspaceId: bWs,
            objective: fx.childSpecs.serviceB.objective,
            verificationMission: fx.childSpecs.serviceB.verificationMission,
          });
          return { coreWs, aWs, bWs };
        }),
      isDone: (snap) =>
        snap.acceptances.length >= 3 &&
        snap.activeExecs.length === 0 &&
        snap.openVerifs.length === 0,
    });
    const grade = fx.grade(repoDir);
    safeCleanupDirs(repoDir, gradeDir);
    out.arborRecursive = { run, grade };
    console.log(
      `[Exp3 Arbor] passed=${grade.passed} acceptances=${run.telemetry.acceptances.length} blockers=${run.telemetry.blockers.length} messages=${run.telemetry.messageCount} compression=${run.telemetry.tokenBreakdown.upwardCompressionRatio} tokens=${run.telemetry.tokens.totalTokens}`,
    );
  }

  return out;
};

/**
 * Exp 4: Management Leverage across scales N = 1, 2, 4
 */
export const runExp4 = async (
  providerConfig,
  scales = [1, 2, 4],
  armFilter = "all",
) => {
  console.log(
    `\n=== Running Exp 4: Management Leverage (scales=${scales.join(",")}) ===`,
  );
  const byScale = [];

  for (const scaleN of scales) {
    const entry = { scaleN };

    if (armFilter === "all" || armFilter === "single") {
      const { repoDir, gradeDir } = makeWorkDirs(`exp4-n${scaleN}-single`);
      const fx = prepareExp4(repoDir, gradeDir, scaleN);
      const run = await runSingleAgentBaseline({
        taskId: `exp4-n${scaleN}-single`,
        repoDir,
        providerConfig,
        objective: fx.singleObjective,
        timeoutMs: 240_000,
      });
      const reviewChars = computeGitDiffSizeChars(repoDir);
      const grade = fx.grade(repoDir);
      safeCleanupDirs(repoDir, gradeDir);
      const failedMods = scaleN - grade.qualifiedModules;
      entry.singleAgent = {
        run,
        grade,
        reviewChars,
        humanInterventionsRequired:
          1 + (grade.integrationPassed ? 0 : 1 + failedMods),
      };
      console.log(
        `[Exp4 N=${scaleN} Single] qualified=${grade.qualifiedModules}/${scaleN} integration=${grade.integrationPassed} reviewChars=${reviewChars} tokens=${run.telemetry.tokens.totalTokens}`,
      );
    }

    if (armFilter === "all" || armFilter === "flat") {
      const { repoDir, gradeDir } = makeWorkDirs(`exp4-n${scaleN}-flat`);
      const fx = prepareExp4(repoDir, gradeDir, scaleN);
      const run = await runFlatMultiAgentBaseline({
        taskId: `exp4-n${scaleN}-flat`,
        repoDir,
        providerConfig,
        workers: fx.flatWorkers,
      });
      const reviewChars = computeGitDiffSizeChars(repoDir);
      const grade = fx.grade(repoDir);
      safeCleanupDirs(repoDir, gradeDir);
      const failedMods = scaleN - grade.qualifiedModules;
      entry.flatMultiAgent = {
        run,
        grade,
        reviewChars,
        humanInterventionsRequired:
          scaleN + (grade.integrationPassed ? 0 : 1 + failedMods),
      };
      console.log(
        `[Exp4 N=${scaleN} Flat] qualified=${grade.qualifiedModules}/${scaleN} integration=${grade.integrationPassed} reviewChars=${reviewChars} tokens=${run.totalTokens}`,
      );
    }

    if (armFilter === "all" || armFilter === "arbor") {
      const { repoDir, gradeDir } = makeWorkDirs(`exp4-n${scaleN}-arbor`);
      const fx = prepareExp4(repoDir, gradeDir, scaleN);
      let integrationAssigned = false;
      let integrationWorkId = null;

      const run = await runArborDaemonUntil({
        taskId: `exp4-n${scaleN}-arbor`,
        repoDir,
        providerConfig,
        maxTicks: 24 + scaleN * 4,
        timeoutMs: 300_000 + scaleN * 180_000,
        rootResponsibility: {
          purpose: `Coordinate ${scaleN} child plugin workers and integrate verified changesets.`,
          ownedResponsibilities: [
            'Inspect readyResults with read_workspace and accept verified in-scope child results with review_delivery(resultRef, decision="Accept").',
            "Do NOT call assign_work on your own/root workspace and do NOT edit src/registry.py while waiting; once all child modules are accepted, your root integration Work will be assigned to you automatically.",
          ],
          obligations: [
            "Only accept results where withinResponsibilityScope is true.",
          ],
          includes: [],
          excludes: [],
          interfaces: [],
        },
        setup: (ctx) =>
          Effect.gen(function* () {
            const childIds = [];
            for (const ch of fx.arborChildren) {
              const id = yield* ctx.createChild(ch);
              yield* ctx.assignWork({
                workspaceId: id,
                objective: ch.objective,
                verificationMission: ch.verificationMission,
              });
              childIds.push(id);
            }
            return { childIds };
          }),
        onTickBeforeDispatch: (snap, ctx) =>
          Effect.gen(function* () {
            const rootId = String(ctx.runtime.rootWorkspaceId);
            const hasRootWork = snap.works.some(
              (w) => w.workspace_id === rootId,
            );
            if (
              !integrationAssigned &&
              !hasRootWork &&
              snap.activeExecs.length === 0 &&
              snap.acceptances.length >= scaleN
            ) {
              integrationAssigned = true;
              integrationWorkId = yield* ctx.assignWork({
                workspaceId: ctx.runtime.rootWorkspaceId,
                objective: fx.rootIntegrationObjective,
                verificationMission: {
                  goal: `Verify src/registry.py integrates all ${scaleN} plugins cleanly.`,
                  criteria: [
                    {
                      criterionId: "all-unittests",
                      requirement:
                        "`python3 -m unittest discover -s tests` exits 0.",
                      required: true,
                    },
                  ],
                  riskRequirements: ["Read-only verification only."],
                },
              });
            }
          }),
        isDone: (snap) => {
          if (!integrationWorkId) return false;
          const workIdStr = String(integrationWorkId);
          return (
            snap.activeExecs.length === 0 &&
            snap.openVerifs.length === 0 &&
            (snap.passedWorkIds.includes(workIdStr) ||
              snap.works.some(
                (w) => w.work_id === workIdStr && w.lifecycle !== "Open",
              ))
          );
        },
      });

      const rootVerifPassed =
        integrationWorkId !== null &&
        run.telemetry.verifications.some((v) => v.verdict === "Pass");
      const registryDiffChars = (() => {
        try {
          return execFileSync(
            "git",
            ["-C", repoDir, "diff", "src/registry.py"],
            { encoding: "utf8" },
          ).length;
        } catch {
          return 0;
        }
      })();
      const grade = fx.grade(repoDir);
      safeCleanupDirs(repoDir, gradeDir);
      entry.arborRecursive = {
        run,
        rootVerifPassed,
        grade,
        humanReviewSurfaceChars: registryDiffChars,
        humanInterventionsRequired: 1 + (grade.integrationPassed ? 0 : 1),
      };
      console.log(
        `[Exp4 N=${scaleN} Arbor] qualified=${grade.qualifiedModules}/${scaleN} integration=${grade.integrationPassed} acceptances=${run.telemetry.acceptances.length} reviewChars=${registryDiffChars} compression=${run.telemetry.tokenBreakdown.upwardCompressionRatio} tokens=${run.telemetry.tokens.totalTokens}`,
      );
    }

    byScale.push(entry);
  }

  return { scales: byScale };
};

const parseCliArgs = (argv) => {
  const getArg = (prefix, def) => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : def;
  };
  const expArg = getArg("--exp=", "all");
  const armArg = getArg("--arm=", "all");
  const scalesArg = getArg("--scales=", "1,2,4");
  const reportDirArg = getArg("--report-dir=", "");
  const scales = scalesArg
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => n === 1 || n === 2 || n === 4);
  return {
    expArg,
    armArg,
    scales: scales.length > 0 ? scales : [1, 2, 4],
    reportDirArg,
  };
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const { expArg, armArg, scales, reportDirArg } = parseCliArgs(
    process.argv.slice(2),
  );
  const providerConfig = resolveEvalProviderConfig();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir =
    reportDirArg ||
    join(repoRoot, ".test-results", "eval-reports", `convergence-${stamp}`);
  mkdirSync(outDir, { recursive: true });

  const meta = {
    executedAt: new Date().toISOString(),
    command:
      `node ${resolve(fileURLToPath(import.meta.url))} ${process.argv.slice(2).join(" ")}`.trim(),
    git: getGitProvenance(),
    provider: providerConfig.publicSummary,
    sandboxMode: "NativeOsSupportedOnly",
  };
  writeFileSync(join(outDir, "meta.json"), JSON.stringify(meta, null, 2));

  const results = { meta };
  if (expArg === "all" || expArg === "1") {
    results.exp1 = await runExp1(providerConfig, armArg);
    writeFileSync(
      join(outDir, "exp1.json"),
      JSON.stringify(results.exp1, null, 2),
    );
  }
  if (expArg === "all" || expArg === "2") {
    results.exp2 = await runExp2(providerConfig, armArg);
    writeFileSync(
      join(outDir, "exp2.json"),
      JSON.stringify(results.exp2, null, 2),
    );
  }
  if (expArg === "all" || expArg === "3") {
    results.exp3 = await runExp3(providerConfig, armArg);
    writeFileSync(
      join(outDir, "exp3.json"),
      JSON.stringify(results.exp3, null, 2),
    );
  }
  if (expArg === "all" || expArg === "4") {
    results.exp4 = await runExp4(providerConfig, scales, armArg);
    writeFileSync(
      join(outDir, "exp4.json"),
      JSON.stringify(results.exp4, null, 2),
    );
  }

  if (expArg === "all" || expArg === "deep" || expArg === "5") {
    if (expArg === "deep" || expArg === "5") {
      results.exp5 = await runExp5(
        providerConfig,
        armArg,
        workBaseDir,
        gradeBaseDir,
      );
      writeFileSync(
        join(outDir, "exp5.json"),
        JSON.stringify(results.exp5, null, 2),
      );
    }
  }
  if (expArg === "deep" || expArg === "6") {
    results.exp6 = await runExp6(
      providerConfig,
      armArg,
      workBaseDir,
      gradeBaseDir,
    );
    writeFileSync(
      join(outDir, "exp6.json"),
      JSON.stringify(results.exp6, null, 2),
    );
  }

  writeFileSync(join(outDir, "summary.json"), JSON.stringify(results, null, 2));
  console.log(`\nConvergence evaluation saved -> ${outDir}`);
}
