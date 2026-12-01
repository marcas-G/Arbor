import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import type { expireLiveOwnerLeaseForStaleProbe } from "./direct-control-effects-stale.js";
import {
  archiveProductionFixtureFailure,
  writeProductionFixtureArchiveSkipped,
} from "./fixture-failure-evidence.js";
import type { ProductionFixture } from "./production-fixture.js";
import { waitForPublic } from "./public-client.js";

export type ActionKind =
  | "propose_workspace"
  | "update_plan"
  | "claim_completion";
export type Boundary =
  | "AH7AfterActionIntentCommit"
  | "AH7BeforeActionResultCommit"
  | "AH7AfterActionResultCommit"
  | "AH9BeforeTerminalActionCommit"
  | "AH9AfterTerminalActionCommit";

export interface Probe {
  readonly tag: "AH10_PROBE";
  readonly role: "old" | "new";
  readonly boundary: string;
  readonly executionId: string;
  readonly providerTurnId?: string;
  readonly logicalActionId?: string;
  readonly actionKind?: string;
  readonly routeKind?: "Control" | "Executable";
  readonly actionIndex?: number;
  readonly callRef?: string;
  readonly fencingGeneration?: number;
  readonly pauseRequested?: boolean;
  readonly controlEffectGate?: boolean;
  readonly staleEffectSuppressed?: boolean;
  readonly stage?: string;
}

export const fixtures: ProductionFixture[] = [];
export const childEntry = resolve("tests/functional/support/process-child.mjs");

export const manualWait = (reason: string) => ({
  _tag: "ToolCall" as const,
  name: "wait",
  arguments: { mode: "Any", conditions: [{ _tag: "Manual" }], reason },
});

export const releaseGate = (
  fixture: ProductionFixture,
  role: string,
  name: string,
) => {
  writeFileSync(
    resolve(fixture.directory, "ah10-gates", `${role}-${name}.release`),
    "release",
  );
};

export const waitForActionIntent = async (input: {
  readonly fixture: ProductionFixture;
  readonly events: ReadonlyArray<Probe>;
  readonly role: "old" | "new";
  readonly action: ActionKind;
  readonly executionId?: string;
  readonly logicalActionId?: string;
}): Promise<Probe> => {
  const intent = await waitForPublic(
    async () =>
      input.events.find(
        (event) =>
          event.role === input.role &&
          event.boundary === "AH7AfterActionIntentCommit" &&
          event.actionKind === input.action &&
          (input.executionId === undefined ||
            event.executionId === input.executionId) &&
          (input.logicalActionId === undefined ||
            event.logicalActionId === input.logicalActionId),
      ),
    (event) => event !== undefined,
    45_000,
  );
  expect(intent).toMatchObject({
    executionId: input.executionId ?? expect.any(String),
    providerTurnId: expect.any(String),
    logicalActionId: input.logicalActionId ?? expect.any(String),
    callRef: expect.any(String),
  });
  return intent as Probe;
};

export const readLiveTakeoverFailureSnapshot = (input: {
  readonly databaseFile: string;
  readonly projectId: string;
  readonly executionId: string;
  readonly workId: string;
  readonly parentWorkspaceId: string;
}) => {
  const db = new DatabaseSync(input.databaseFile, { readOnly: true });
  try {
    db.exec("BEGIN");
    const snapshot = {
      projectId: input.projectId,
      workspaceId: input.parentWorkspaceId,
      workId: input.workId,
      executionId: input.executionId,
      execution: db
        .prepare(
          `SELECT execution_id, project_id, workspace_id, episode_kind,
                  episode_ref, stop_requested_at, settled_at, settlement_kind,
                  settlement_json
             FROM executions
            WHERE project_id = ? AND execution_id = ?`,
        )
        .get(input.projectId, input.executionId),
      lease: db
        .prepare(
          `SELECT execution_id, worker_id, worker_incarnation_id, generation,
                  expires_at, updated_at
             FROM execution_leases WHERE execution_id = ?`,
        )
        .get(input.executionId),
      executionState: db
        .prepare(
          `SELECT episode_json, wake_reason, current_mode, turn_no, updated_at
             FROM agent_execution_state WHERE execution_id = ?`,
        )
        .get(input.executionId),
      steps: db
        .prepare(
          `SELECT execution_id, logical_step_no, repair_attempt,
                  provider_turn_id, manifest_id, state, revision,
                  next_action_index, settlement_json
             FROM agent_loop_steps WHERE execution_id = ?
            ORDER BY logical_step_no, repair_attempt`,
        )
        .all(input.executionId),
      actions: db
        .prepare(
          `SELECT execution_id, logical_step_no, repair_attempt,
                  action_index, logical_action_id, call_ref, action_kind,
                  state, result_ref, settlement_ref, disposition_json
             FROM agent_loop_step_actions WHERE execution_id = ?
            ORDER BY logical_step_no, repair_attempt, action_index`,
        )
        .all(input.executionId),
      providerTurns: db
        .prepare(
          `SELECT provider_turn_id, execution_id, session_id, manifest_id,
                  settled_at, finish_reason
             FROM provider_turns WHERE execution_id = ?
            ORDER BY provider_turn_id`,
        )
        .all(input.executionId),
      attempts: db
        .prepare(
          `SELECT a.provider_turn_id, a.attempt_no, a.outcome, a.settled_at,
                  a.success_evidence_version
             FROM provider_attempts a JOIN provider_turns p
               ON p.provider_turn_id = a.provider_turn_id
            WHERE p.execution_id = ? ORDER BY a.provider_turn_id, a.attempt_no`,
        )
        .all(input.executionId),
      workspace: db
        .prepare(
          `SELECT workspace_id, project_id, parent_workspace_id,
                  current_work_id, revision
             FROM workspaces WHERE workspace_id = ? AND project_id = ?`,
        )
        .get(input.parentWorkspaceId, input.projectId),
      work: db
        .prepare(
          `SELECT work_id, workspace_id, objective, lifecycle, revision
             FROM works WHERE work_id = ? AND workspace_id = ?`,
        )
        .get(input.workId, input.parentWorkspaceId),
      plan: db
        .prepare(
          `SELECT work_id, target_work_revision, plan_revision, items_json,
                  updated_at FROM work_plans WHERE work_id = ?`,
        )
        .get(input.workId),
      wait: db
        .prepare(
          `SELECT work_id, wait_mode, conditions_json, registered_at, updated_at
             FROM work_waits WHERE work_id = ?`,
        )
        .get(input.workId),
      projectEvents: db
        .prepare(
          `SELECT event_id, sequence, event_type, aggregate_ref, payload_json,
                  occurred_at FROM domain_events
            WHERE project_id = ? ORDER BY sequence`,
        )
        .all(input.projectId),
    };
    db.exec("COMMIT");
    return snapshot;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the original diagnostic snapshot error.
    }
    throw error;
  } finally {
    db.close();
  }
};

export const captureGen1TakeoverWaitFailure = async (input: {
  readonly fixture: ProductionFixture;
  readonly newDaemon: Awaited<
    ReturnType<ProductionFixture["startAdditionalDaemon"]>
  >;
  readonly events: ReadonlyArray<Probe>;
  readonly action: "update_plan" | "claim_completion";
  readonly marker: string;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly workId: string;
  readonly oldIntent: Probe;
  readonly oldLeaseBeforeExpiry?: ReturnType<
    typeof expireLiveOwnerLeaseForStaleProbe
  >;
  readonly targetCalls: number;
  readonly armed: boolean;
  readonly seedWaitIssued: boolean;
  readonly startupPhases: ReadonlyArray<
    Readonly<Record<string, string | number>>
  >;
  readonly oldStartupPhases: ReadonlyArray<
    Readonly<Record<string, string | number>>
  >;
  readonly providerCalls: ProductionFixture["providerCalls"];
  readonly gateFiles: ReadonlyArray<string>;
  readonly waitError: unknown;
}): Promise<never> => {
  let snapshot: unknown;
  let snapshotError: string | undefined;
  try {
    snapshot = readLiveTakeoverFailureSnapshot({
      databaseFile: input.fixture.databaseFile,
      projectId: input.projectId,
      executionId: input.oldIntent.executionId,
      workId: input.workId,
      parentWorkspaceId: input.workspaceId,
    });
  } catch (error) {
    snapshotError = error instanceof Error ? error.message : String(error);
  }
  const evidence = {
    testCase: "P9 direct Control effect process takeover",
    action: input.action,
    marker: input.marker,
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    workId: input.workId,
    executionId: input.oldIntent.executionId,
    logicalActionId: input.oldIntent.logicalActionId ?? null,
    providerTurnId: input.oldIntent.providerTurnId ?? null,
    callRef: input.oldIntent.callRef ?? null,
    actionIndex: input.oldIntent.actionIndex ?? null,
    oldLeaseBeforeExpiry: input.oldLeaseBeforeExpiry ?? null,
    testState: {
      armed: input.armed,
      seedWaitIssued: input.seedWaitIssued,
      targetCalls: input.targetCalls,
      gateFiles: input.gateFiles,
    },
    waitError:
      input.waitError instanceof Error
        ? input.waitError.message
        : String(input.waitError),
    processes: {
      oldGen0: input.fixture.daemonProcessSnapshot(),
      newGen1: input.newDaemon.daemonProcessSnapshot(),
      newGen1StderrTail: input.newDaemon.daemonErrors.slice(-24),
      fixtureStderrTail: input.fixture.daemonErrors.slice(-24),
    },
    startupPhases: {
      oldGen0: input.oldStartupPhases,
      newGen1: input.startupPhases,
    },
    probeTail: input.events.slice(-80),
    providerCalls: input.providerCalls.slice(-12).map((call) => ({
      toolNames: call.tools
        .map((tool) => tool.function?.name)
        .filter((name): name is string => name !== undefined)
        .sort(),
      mentionsMarker: JSON.stringify(call.messages).includes(input.marker),
    })),
    snapshot: snapshot ?? null,
    snapshotError: snapshotError ?? null,
  };

  let stopError: string | undefined;
  try {
    await input.fixture.stop();
  } catch (error) {
    stopError = error instanceof Error ? error.message : String(error);
  }

  const resultDirectory = process.env.ARBOR_TEST_RESULT_DIRECTORY;
  let artifactPath: string | undefined;
  let archiveError: string | undefined;
  if (resultDirectory === undefined || resultDirectory.length === 0) {
    archiveError = "ARBOR_TEST_RESULT_DIRECTORY is unset";
  } else {
    try {
      artifactPath = archiveProductionFixtureFailure({
        fixture: input.fixture,
        resultDirectory,
        artifactPrefix: "p9-direct-control-gen1-lease-timeout",
        evidence: { ...evidence, stopError: stopError ?? null },
      });
    } catch (error) {
      archiveError = error instanceof Error ? error.message : String(error);
      try {
        writeProductionFixtureArchiveSkipped({
          fixture: input.fixture,
          resultDirectory,
          evidence: { ...evidence, stopError: stopError ?? null, archiveError },
        });
      } catch (skipError) {
        archiveError = `${archiveError}; archive-skip record: ${skipError instanceof Error ? skipError.message : String(skipError)}`;
      }
    }
  }

  throw new Error(
    `gen1 did not emit AH10AfterLeaseAcquired for ${input.action}; project=${input.projectId}; execution=${input.oldIntent.executionId}; action=${input.oldIntent.logicalActionId ?? "unknown"}; artifact=${artifactPath ?? "archive skipped"}; archiveError=${archiveError ?? "none"}; waitError=${input.waitError instanceof Error ? input.waitError.message : String(input.waitError)}`,
    { cause: input.waitError },
  );
};
