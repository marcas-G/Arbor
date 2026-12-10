import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_EXCERPT = 2400;
const clip = (s) => {
  const t = String(s ?? "").trim();
  return t.length <= MAX_EXCERPT
    ? t
    : `...[truncated ${t.length - MAX_EXCERPT} chars]...\n${t.slice(-MAX_EXCERPT)}`;
};

/**
 * Phase 0 deterministic verification pre-flight for eval harness:
 * executes declared verification commands in a disposable isolated copy of
 * `repoDir` before any LLM Verifier turn is invoked.
 */
export const runIsolatedPreflightCommands = ({
  repoDir,
  commands,
  timeoutMs = 60_000,
}) => {
  const copyDir = mkdtempSync(join(tmpdir(), "arbor-preflight-"));
  cpSync(repoDir, copyDir, { recursive: true, verbatimSymlinks: true });
  const results = [];
  let allPassed = true;
  try {
    for (const command of commands) {
      const startedAt = Date.now();
      const res = spawnSync("bash", ["-lc", command], {
        cwd: copyDir,
        encoding: "utf8",
        timeout: timeoutMs,
      });
      const exitCode = res.status ?? (res.signal ? 128 : -1);
      const timedOut = res.error?.code === "ETIMEDOUT";
      const entry = {
        command,
        exitCode,
        timedOut,
        stdoutExcerpt: clip(res.stdout),
        stderrExcerpt: clip(res.stderr),
        durationMs: Date.now() - startedAt,
      };
      results.push(entry);
      if (exitCode !== 0 || timedOut) {
        allPassed = false;
        break;
      }
    }
  } finally {
    rmSync(copyDir, { recursive: true, force: true });
  }
  const formattedEvidence = [
    `[Phase 0 Deterministic Verification Pre-flight: ${allPassed ? "ALL PASSED" : "FAILED"}]`,
    ...results.map((r, idx) =>
      [
        `${idx + 1}. \`${r.command}\` -> exitCode=${r.exitCode}${r.timedOut ? " (TIMED OUT)" : ""} (${r.durationMs}ms)`,
        ...(r.stdoutExcerpt.length > 0 ? [`stdout:\n${r.stdoutExcerpt}`] : []),
        ...(r.stderrExcerpt.length > 0 ? [`stderr:\n${r.stderrExcerpt}`] : []),
      ].join("\n"),
    ),
  ].join("\n\n");
  return { allPassed, results, formattedEvidence };
};

export const preparePreflightVerification = (input) => {
  const preflight =
    Array.isArray(input.preflightCommands) && input.preflightCommands.length > 0
      ? runIsolatedPreflightCommands({
          repoDir: input.repoDir,
          commands: input.preflightCommands,
        })
      : null;
  const effectiveMission = preflight?.allPassed
    ? {
        ...input.verificationMission,
        goal: `${input.verificationMission.goal}\n\n${preflight.formattedEvidence}\n\nPhase 0 deterministic command verification PASSED. Briefly verify semantic alignment against the spec and conclude immediately.`,
      }
    : input.verificationMission;
  return { preflight, effectiveMission };
};

export const buildPreflightFailEvidenceCommands = ({
  projectId,
  systemPrincipal,
  verificationId,
  verifierExecutionId,
  fencingGeneration,
  workerId,
  workerIncarnationId,
  mission,
  newId,
  recordedAt = new Date().toISOString(),
}) => {
  const criteria =
    Array.isArray(mission?.criteria) && mission.criteria.length > 0
      ? mission.criteria
      : [
          {
            criterionId: "preflight",
            requirement: "Preflight",
            required: true,
          },
        ];
  const submissionContext = {
    _tag: "ExecutionOrigin",
    principal: systemPrincipal,
    executionId: verifierExecutionId,
    fencingGeneration,
    workerId,
    workerIncarnationId,
  };
  const authority = {
    _tag: "VerifierExecutionAuthority",
    verificationId,
    executionId: verifierExecutionId,
  };
  const pairs = criteria.map((criterion) => {
    const evidenceId = newId("evd");
    return {
      criterion,
      evidenceId,
      command: {
        commandType: "RecordVerificationEvidence",
        projectId,
        actor: systemPrincipal,
        payload: {
          verificationId,
          evidence: {
            evidenceId,
            criterionId: criterion.criterionId,
            kind: "ReproductionLog",
            recordedAt,
          },
        },
        submissionContext,
        authority,
      },
    };
  });
  return { pairs, submissionContext, authority };
};

export const buildPreflightFailConcludeCommand = ({
  projectId,
  systemPrincipal,
  verificationId,
  pairs,
  submissionContext,
  authority,
  summary,
}) => ({
  commandType: "ConcludeVerification",
  projectId,
  actor: systemPrincipal,
  payload: {
    verificationId,
    verdict: "Fail",
    criteriaResults: pairs.map(({ criterion, evidenceId }) => ({
      criterionId: criterion.criterionId,
      requirement: criterion.requirement,
      required: Boolean(criterion.required),
      verdict: "Fail",
      evidenceRefs: [evidenceId],
    })),
    summaryRef: `preflight://fail/${verificationId}?len=${String(summary ?? "").length}`,
  },
  submissionContext,
  authority,
});

export const concludePreflightFailureEffect = ({
  Effect,
  Option,
  tx,
  executions,
  executeCommand,
  projectId,
  systemPrincipal,
  verificationId,
  verifierExecutionId,
  mission,
  newId,
  summary,
}) =>
  Effect.gen(function* () {
    const workerId = "eval-preflight";
    const workerIncarnationId = `eval-preflight-${verificationId}`;
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const lease = yield* tx.transact(
      executions.tryAcquireLease(
        verifierExecutionId,
        workerId,
        workerIncarnationId,
        expiresAt,
      ),
    );
    if (Option.isNone(lease)) {
      throw new Error(
        `Failed to acquire preflight lease for ${verifierExecutionId}`,
      );
    }
    const { pairs, submissionContext, authority } =
      buildPreflightFailEvidenceCommands({
        projectId,
        systemPrincipal,
        verificationId,
        verifierExecutionId,
        fencingGeneration: lease.value.generation,
        workerId,
        workerIncarnationId,
        mission,
        newId,
      });
    for (const entry of pairs) {
      yield* executeCommand(entry.command);
    }
    yield* executeCommand(
      buildPreflightFailConcludeCommand({
        projectId,
        systemPrincipal,
        verificationId,
        pairs,
        submissionContext,
        authority,
        summary,
      }),
    );
    yield* tx.transact(
      executions.settle(
        verifierExecutionId,
        {
          _tag: "Completed",
          result: {
            _tag: "VerificationConcluded",
            verificationId,
            verdict: "Fail",
          },
        },
        new Date().toISOString(),
      ),
    );
  });
