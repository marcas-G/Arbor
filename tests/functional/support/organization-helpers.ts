import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  archiveProductionFixtureFailure,
  writeProductionFixtureArchiveSkipped,
} from "./fixture-failure-evidence.js";
import type {
  CapturedProviderCall,
  ProductionFixture,
} from "./production-fixture.js";
import { removeFunctionalFixtureDirectory } from "./schema44-bootstrap.js";

export const ORG_CASE_BUDGET = {
  initialDaemonNonceAndReadinessMs: 120_000,
  crashBoundaryDaemonStartupMs: 120_000,
  recoveryDaemonsStartupMs: 120_000,
  governancePublicWaitMs: 30_000,
  childWorkPublicWaitMs: 45_000,
  verificationPublicWaitMs: 30_000,
  parentAcceptancePublicWaitMs: 60_000,
  workCompletionPublicWaitMs: 30_000,
  leaseExpiryWaitMs: 5_500,
  fixtureCommandsCoordinationAndCleanupSlackMs: 105_000,
} as const;

export const ORG_CASE_TIMEOUT_MS =
  ORG_CASE_BUDGET.initialDaemonNonceAndReadinessMs +
  ORG_CASE_BUDGET.crashBoundaryDaemonStartupMs +
  ORG_CASE_BUDGET.recoveryDaemonsStartupMs +
  ORG_CASE_BUDGET.governancePublicWaitMs +
  ORG_CASE_BUDGET.childWorkPublicWaitMs +
  ORG_CASE_BUDGET.verificationPublicWaitMs +
  ORG_CASE_BUDGET.parentAcceptancePublicWaitMs +
  ORG_CASE_BUDGET.workCompletionPublicWaitMs +
  ORG_CASE_BUDGET.leaseExpiryWaitMs +
  ORG_CASE_BUDGET.fixtureCommandsCoordinationAndCleanupSlackMs;

export interface OrgStageRecord {
  readonly name: string;
  readonly startedAt: string;
  readonly startedAtMs: number;
  endedAt?: string;
  elapsedMs?: number;
  outcome: "running" | "passed" | "failed";
  terminalFact?: unknown;
}

export interface OrgCaseDiagnostics {
  readonly boundary: string;
  readonly marker: string;
  readonly startedAt: string;
  readonly startedAtMs: number;
  readonly timeoutMs: number;
  readonly requestDeadlineAt: number;
  readonly deadlineController: AbortController;
  readonly stages: OrgStageRecord[];
  projectId?: string;
  eventSequence?: number;
  fixture?: ProductionFixture;
  terminationCheckpoint?: Record<string, unknown>;
  complete: boolean;
  closed: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

let activeF18Case: OrgCaseDiagnostics | undefined;
export const setActiveOrgCase = (
  next: OrgCaseDiagnostics | undefined,
): void => {
  activeF18Case = next;
};
export const fixtures: ProductionFixture[] = [];
export const ORG_DIAGNOSTIC_LEAD_MS = 30_000;
export const ORG_PROCESS_CRASH_CASES: ReadonlyArray<{
  readonly boundary: string;
  readonly expectedLeaseGeneration: 0 | 1;
  readonly phase: string | null;
  readonly inboxRows: number;
  readonly completed: boolean;
  readonly attention?: boolean;
}> = [
  {
    boundary: "AfterSourceValidationBeforeClaim",
    expectedLeaseGeneration: 0,
    phase: null,
    inboxRows: 0,
    completed: false,
  },
  {
    boundary: "AfterReconciliationLeaseClaimCommit",
    expectedLeaseGeneration: 1,
    phase: "Pending",
    inboxRows: 0,
    completed: false,
  },
  {
    boundary: "AfterVerificationWakeEffectBeforeDisposition",
    expectedLeaseGeneration: 1,
    phase: "Pending",
    inboxRows: 0,
    completed: false,
  },
  {
    boundary: "AfterVerificationWakeDispositionCommit",
    expectedLeaseGeneration: 1,
    phase: "VerificationWakeDelivered",
    inboxRows: 0,
    completed: false,
  },
  {
    boundary: "BeforeParentInboxDispositionCommit",
    expectedLeaseGeneration: 1,
    phase: "VerificationWakeDelivered",
    inboxRows: 0,
    completed: false,
  },
  {
    boundary: "AfterParentInboxDispositionCommit",
    expectedLeaseGeneration: 1,
    phase: "ParentInboxCommitted",
    inboxRows: 1,
    completed: false,
  },
  {
    boundary: "AfterParentWakeEffectBeforeDisposition",
    expectedLeaseGeneration: 1,
    phase: "ParentInboxCommitted",
    inboxRows: 1,
    completed: false,
  },
  {
    boundary: "AfterParentWakeDispositionCommit",
    expectedLeaseGeneration: 1,
    phase: "ParentWakeDelivered",
    inboxRows: 1,
    completed: false,
  },
  {
    boundary: "BeforeCompletedDispositionCommit",
    expectedLeaseGeneration: 1,
    phase: "ParentWakeDelivered",
    inboxRows: 1,
    completed: false,
  },
  {
    boundary: "AfterCompletedDispositionCommit",
    expectedLeaseGeneration: 1,
    phase: "Completed",
    inboxRows: 1,
    completed: true,
  },
  {
    boundary: "BeforeAttentionCommit",
    expectedLeaseGeneration: 0,
    phase: null,
    inboxRows: 0,
    completed: false,
    attention: true,
  },
  {
    boundary: "AfterAttentionCommit",
    expectedLeaseGeneration: 0,
    phase: "Attention",
    inboxRows: 0,
    completed: false,
    attention: true,
  },
] as const;

export const readOrgProgressFacts = (
  fixture: ProductionFixture,
  projectId: string | undefined,
  eventSequence: number | undefined,
): unknown => {
  if (projectId === undefined) return { projectId: null, state: "not-created" };
  const database = new DatabaseSync(fixture.databaseFile, { readOnly: true });
  try {
    database.exec("BEGIN");
    const reconciliations = database
      .prepare(
        `SELECT event_sequence, event_id, verification_id, phase,
                lease_generation, failure_code
           FROM verification_signal_reconciliations
          WHERE project_id = ?
          ORDER BY event_sequence DESC LIMIT 3`,
      )
      .all(projectId);
    const offset = database
      .prepare(
        `SELECT last_sequence FROM consumer_offsets
          WHERE consumer_id = 'workflow-signals' AND project_id = ?`,
      )
      .get(projectId) as { last_sequence: number } | undefined;
    const deadLetter =
      eventSequence === undefined
        ? undefined
        : database
            .prepare(
              `SELECT reason FROM consumer_dead_letters
                WHERE consumer_id = 'workflow-signals' AND project_id = ?
                  AND sequence = ?`,
            )
            .get(projectId, eventSequence);
    const inboxCounts =
      eventSequence === undefined
        ? undefined
        : database
            .prepare(
              `SELECT
                 (SELECT COUNT(*) FROM inbox_entries i
                   JOIN workspaces w ON w.workspace_id = i.workspace_id
                  WHERE w.project_id = ? AND i.entry_key LIKE 'child-result:%') AS inbox_rows,
                 (SELECT COUNT(*) FROM verification_signal_reconciliation_attention_facts
                  WHERE project_id = ? AND event_sequence = ?) AS attention_facts,
                 (SELECT COUNT(*) FROM verification_signal_reconciliation_attention_queue
                  WHERE project_id = ?) AS attention_queue`,
            )
            .get(projectId, projectId, eventSequence, projectId);
    database.exec("COMMIT");
    return {
      projectId,
      eventSequence: eventSequence ?? null,
      reconciliations,
      workflowOffset: offset?.last_sequence ?? null,
      deadLetter: deadLetter ?? null,
      inboxAndAttention: inboxCounts ?? null,
    };
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original diagnostic read failure.
    }
    return {
      projectId,
      eventSequence: eventSequence ?? null,
      snapshotError: error instanceof Error ? error.message : String(error),
    };
  } finally {
    database.close();
  }
};

export const writeOrgProgress = (
  run: OrgCaseDiagnostics,
  event: string,
  extra: Readonly<Record<string, unknown>> = {},
) => {
  if (run.closed) return;
  const fixture = run.fixture;
  if (fixture === undefined) return;
  const now = Date.now();
  const progress = {
    schemaVersion: 1,
    event,
    boundary: run.boundary,
    marker: run.marker,
    startedAt: run.startedAt,
    elapsedMs: now - run.startedAtMs,
    timeoutMs: run.timeoutMs,
    projectId: run.projectId ?? null,
    eventSequence: run.eventSequence ?? null,
    activeStage:
      [...run.stages].reverse().find((stage) => stage.outcome === "running")
        ?.name ?? null,
    stages: run.stages.map((stage) => ({
      ...stage,
      elapsedMs:
        stage.elapsedMs ??
        (stage.outcome === "running" ? now - stage.startedAtMs : undefined),
    })),
    facts: readOrgProgressFacts(fixture, run.projectId, run.eventSequence),
    ...extra,
  };
  writeFileSync(
    join(fixture.directory, "f18-case-progress.json"),
    `${JSON.stringify(progress, null, 2)}\n`,
  );
};

export const beginOrgStage = (run: OrgCaseDiagnostics, name: string) => {
  if (run.closed) throw new Error("F18 case is already closed");
  const stage: OrgStageRecord = {
    name,
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
    outcome: "running",
  };
  run.stages.push(stage);
  writeOrgProgress(run, "stage-started");
  return stage;
};

export const finishOrgStage = (
  run: OrgCaseDiagnostics,
  stage: OrgStageRecord,
  outcome: "passed" | "failed",
  terminalFact?: unknown,
) => {
  if (run.closed) return;
  stage.outcome = outcome;
  stage.endedAt = new Date().toISOString();
  stage.elapsedMs = Date.now() - stage.startedAtMs;
  if (terminalFact !== undefined) stage.terminalFact = terminalFact;
  writeOrgProgress(run, `stage-${outcome}`);
};

export const runOrgStage = async <T>(
  run: OrgCaseDiagnostics,
  name: string,
  action: () => Promise<T>,
  fact: (value: T) => unknown = (value) => value,
): Promise<T> => {
  if (run.closed) throw new Error("F18 case is already closed");
  const stage = beginOrgStage(run, name);
  try {
    const value = await awaitBeforeOrgDeadline(run, action);
    if (run.closed) throw new Error("F18 case closed before stage completion");
    finishOrgStage(run, stage, "passed", fact(value));
    return value;
  } catch (error) {
    if (!run.closed) {
      finishOrgStage(run, stage, "failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  }
};

export const awaitBeforeOrgDeadline = async <T>(
  run: OrgCaseDiagnostics,
  action: () => Promise<T>,
): Promise<T> => {
  if (run.closed) throw new Error("F18 case is already closed");
  if (Date.now() >= run.requestDeadlineAt) {
    run.deadlineController.abort(
      new Error("F18 case absolute deadline exceeded"),
    );
  }
  const signal = run.deadlineController.signal;
  if (signal.aborted) {
    throw signal.reason ?? new Error("F18 case absolute deadline exceeded");
  }
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    onAbort = () =>
      reject(signal.reason ?? new Error("F18 case absolute deadline exceeded"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const pending = action();
    return await Promise.race([pending, deadline]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
};

export const waitForOrgPublic = async <A>(
  run: OrgCaseDiagnostics,
  read: () => Promise<A>,
  predicate: (value: A) => boolean,
  timeoutMs = 30_000,
): Promise<A> => {
  const stageDeadline = Date.now() + timeoutMs;
  const deadline = Math.min(stageDeadline, run.requestDeadlineAt);
  let last: A | undefined;
  while (Date.now() < deadline && !run.closed) {
    try {
      last = await read();
      if (run.closed || Date.now() >= deadline) break;
      if (predicate(last)) return last;
    } catch {
      // Preserve the existing public wait's retry-on-process-race behavior.
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await new Promise((resolveWait) =>
        setTimeout(resolveWait, Math.min(100, remainingMs)),
      );
    }
  }
  if (run.closed) throw new Error("F18 case closed during public wait");
  if (run.requestDeadlineAt <= stageDeadline) {
    throw new Error(
      `F18 case public request deadline exceeded; last=${JSON.stringify(last)}`,
    );
  }
  throw new Error(`public functional timeout; last=${JSON.stringify(last)}`);
};

export const serialized = (call: CapturedProviderCall): string =>
  JSON.stringify(call.messages);

export const tools = (call: CapturedProviderCall): ReadonlySet<string> =>
  new Set(
    call.tools
      .map((tool) => tool.function?.name)
      .filter((name): name is string => name !== undefined),
  );

export const waitForOrgPublicStage = async <T>(
  fixture: ProductionFixture,
  projectId: string,
  stage: string,
  run: () => Promise<T>,
): Promise<T> => {
  const diagnostics = activeF18Case;
  const stageRecord =
    diagnostics === undefined ? undefined : beginOrgStage(diagnostics, stage);
  try {
    const value = await run();
    if (diagnostics?.closed === true) {
      throw new Error("F18 case closed before public stage completion");
    }
    if (diagnostics !== undefined && stageRecord !== undefined) {
      finishOrgStage(diagnostics, stageRecord, "passed", {
        publicStage: stage,
        facts: readOrgProgressFacts(
          fixture,
          projectId,
          diagnostics.eventSequence,
        ),
      });
    }
    return value;
  } catch (error) {
    if (diagnostics?.closed === true) throw error;
    const database = new DatabaseSync(fixture.databaseFile, { readOnly: true });
    let facts: unknown;
    try {
      const reconciliations = database
        .prepare(
          `SELECT event_sequence, phase, lease_generation, failure_code
             FROM verification_signal_reconciliations
            WHERE project_id = ? ORDER BY event_sequence DESC LIMIT 3`,
        )
        .all(projectId);
      const offset = database
        .prepare(
          `SELECT last_sequence FROM consumer_offsets
            WHERE consumer_id = 'workflow-signals' AND project_id = ?`,
        )
        .get(projectId) as { last_sequence: number } | undefined;
      facts = { reconciliations, offset: offset?.last_sequence ?? null };
    } catch {
      facts = { databaseFacts: "unavailable" };
    } finally {
      database.close();
    }
    if (diagnostics !== undefined && stageRecord !== undefined) {
      finishOrgStage(diagnostics, stageRecord, "failed", {
        publicStage: stage,
        error: error instanceof Error ? error.message : String(error),
        facts,
      });
    }
    throw new Error(
      `F18 public wait failed at ${stage}; facts=${JSON.stringify(facts)}`,
      { cause: error },
    );
  }
};

export const runOrgAfterEachCleanup = async (task: {
  readonly name: string;
  readonly result?: { readonly errors?: ReadonlyArray<unknown> };
}): Promise<void> => {
  const run = activeF18Case;
  if (run?.timer !== undefined) clearTimeout(run.timer);
  const failed = (task.result?.errors?.length ?? 0) > 0;
  if (run !== undefined) {
    const unfinished = run.stages.filter(
      (stage) => stage.outcome === "running",
    );
    for (const stage of unfinished) {
      finishOrgStage(run, stage, failed ? "failed" : "passed", {
        terminal: failed ? "test-failed-before-stage-return" : "stage-returned",
        testErrorCount: task.result?.errors?.length ?? 0,
      });
    }
    if (!run.complete && failed) {
      run.terminationCheckpoint ??= {
        capturedAt: new Date().toISOString(),
        elapsedMs: Date.now() - run.startedAtMs,
        activeStage: null,
        terminal: "test-failed-or-timed-out-before-explicit-completion",
      };
    }
  }
  if (run !== undefined) {
    run.closed = true;
    run.deadlineController.abort(new Error("F18 case closed during cleanup"));
  }
  for (const fixture of fixtures.splice(0)) {
    let stopError: unknown;
    try {
      await fixture.stop();
    } catch (error) {
      stopError = error;
    }
    const currentRun = run;
    if (!failed && stopError === undefined) {
      removeFunctionalFixtureDirectory(fixture.directory);
      continue;
    }
    const resultDirectory = process.env.ARBOR_TEST_RESULT_DIRECTORY;
    const evidence = {
      testName: task.name,
      boundary: currentRun?.boundary ?? "unknown",
      marker: currentRun?.marker ?? null,
      elapsedMs:
        currentRun === undefined ? null : Date.now() - currentRun.startedAtMs,
      timeoutMs: currentRun?.timeoutMs ?? ORG_CASE_TIMEOUT_MS,
      projectId: currentRun?.projectId ?? null,
      eventSequence: currentRun?.eventSequence ?? null,
      stages: currentRun?.stages ?? [],
      currentFacts: readOrgProgressFacts(
        fixture,
        currentRun?.projectId,
        currentRun?.eventSequence,
      ),
      terminationCheckpoint: currentRun?.terminationCheckpoint ?? null,
      primaryDaemon: fixture.daemonProcessSnapshot(),
      startupDiagnostics: fixture.startupDiagnostics(),
      daemonErrors: fixture.daemonErrors,
      cleanupError: stopError instanceof Error ? stopError.message : stopError,
    };
    if (resultDirectory === undefined || resultDirectory.length === 0) {
      process.stderr.write(
        `[F18_ARCHIVE_SKIPPED] result directory missing; fixture=${fixture.directory}; database=${fixture.databaseFile}\n`,
      );
    } else {
      try {
        const archivedDirectory = archiveProductionFixtureFailure({
          fixture,
          resultDirectory,
          artifactPrefix: "f18-organization-timeout",
          evidence,
        });
        process.stderr.write(
          `[F18_FAILURE_ARTIFACT] ${JSON.stringify({ boundary: currentRun?.boundary, archivedDirectory })}\n`,
        );
      } catch (archiveError) {
        try {
          const skippedPath = writeProductionFixtureArchiveSkipped({
            fixture,
            resultDirectory,
            evidence: {
              ...evidence,
              archiveError:
                archiveError instanceof Error
                  ? archiveError.message
                  : String(archiveError),
            },
          });
          process.stderr.write(`[F18_ARCHIVE_SKIPPED] ${skippedPath}\n`);
        } catch (skipError) {
          process.stderr.write(
            `[F18_ARCHIVE_SKIPPED] archive=${archiveError instanceof Error ? archiveError.message : String(archiveError)}; skipRecord=${skipError instanceof Error ? skipError.message : String(skipError)}; fixture=${fixture.directory}; database=${fixture.databaseFile}\n`,
          );
        }
      }
    }
  }
  activeF18Case = undefined;
};
