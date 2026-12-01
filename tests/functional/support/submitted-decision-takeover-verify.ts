import { expect } from "vitest";
import { expireExecutionLeaseAfterOwnerExitForQualification } from "./lease-qualification.js";
import type { ProductionFixture } from "./production-fixture.js";
import { makePublicClient, waitForPublic } from "./public-client.js";
import {
  ah10Child,
  type Probe,
  pushProbe,
  type Rows,
  readBindingFacts,
  readRows,
  selectReceipt,
} from "./submitted-decision-takeover-helpers.js";

export const verifyGen2AndStopBindingRecovery = async (input: {
  readonly fixture: ProductionFixture;
  readonly project: {
    readonly projectId: string;
    readonly rootWorkspaceId: string;
  };
  readonly events: Probe[];
  readonly oldAction: {
    readonly executionId: string;
    readonly providerTurnId?: string;
    readonly logicalActionId?: string;
  };
  readonly corruption: "workspace" | "manifest";
  readonly corrupted: Rows;
  readonly pinnedProviderAttempts: Rows["attempts"];
  readonly oldWorkspace: Rows["workspaces"][number] | undefined;
  readonly selectedWorkId: string;
  readonly originalReceipt: unknown;
  readonly selectionProviderCalls: number;
  readonly gen1DaemonErrors: ReadonlyArray<string>;
}): Promise<void> => {
  const {
    fixture,
    project,
    events,
    oldAction,
    corruption,
    corrupted,
    pinnedProviderAttempts,
    oldWorkspace,
    selectedWorkId,
    originalReceipt,
    selectionProviderCalls,
    gen1DaemonErrors,
  } = input;
  const gen2 = await fixture.startAdditionalDaemon({
    entry: ah10Child,
    daemonEnvironment: {
      ARBOR_AH10_ROLE: "new",
      ARBOR_AH10_GATE_ACTION_KIND: "select_current_work",
      ARBOR_AH10_PAUSE_AFTER_CONTROL_RETURN: "0",
      ARBOR_WORKSPACE_ID: project.rootWorkspaceId,
    },
    onStdout: (line) => pushProbe(events, line),
  });
  const recoveryClient = makePublicClient(gen2.baseUrl);
  const gen2LeaseProbe = await waitForPublic(
    async () =>
      events.find(
        (event) =>
          event.role === "new" &&
          event.boundary === "AH10AfterLeaseAcquired" &&
          event.executionId === oldAction.executionId &&
          event.fencingGeneration === 2,
      ),
    (event) => event !== undefined,
    45_000,
  );
  expect(gen2LeaseProbe?.fencingGeneration).toBe(2);

  const recovered = await waitForPublic(
    async () => ({
      rows: readRows(fixture.databaseFile),
      facts: readBindingFacts(fixture.databaseFile, oldAction.executionId),
    }),
    ({ facts }) => facts.length === 1,
    20_000,
  ).catch((error: unknown) => {
    throw new Error(
      `gen2 did not persist the P41 fact: ${error instanceof Error ? error.message : String(error)}; gen2Errors=${JSON.stringify(gen2.daemonErrors)}; probes=${JSON.stringify(events.filter((event) => event.executionId === oldAction.executionId))}; rows=${JSON.stringify(readRows(fixture.databaseFile))}; facts=${JSON.stringify(readBindingFacts(fixture.databaseFile, oldAction.executionId))}`,
    );
  });
  const recoveredAttention = await recoveryClient.view<{
    rows: Array<{
      source: string;
      severity: string;
      targetWorkspaceId: string;
      dedupKey: string;
    }>;
  }>("attention", { projectId: project.projectId });
  expect(recoveredAttention.rows).toContainEqual(
    expect.objectContaining({
      source: "SubmittedDecisionBindingFailure",
      severity: "ActionRequired",
      targetWorkspaceId: project.rootWorkspaceId,
      dedupKey: recovered.facts[0]?.attention_fact_id,
    }),
  );
  const finalRows = recovered.rows;
  const fact = recovered.facts[0];
  expect(recovered.facts).toHaveLength(1);
  expect(fact).toMatchObject({
    execution_id: oldAction.executionId,
    project_id: project.projectId,
    workspace_id: project.rootWorkspaceId,
    logical_step_no: 0,
    repair_attempt: 0,
    provider_turn_id: oldAction.providerTurnId,
    logical_action_id: oldAction.logicalActionId,
    failure_code:
      corruption === "workspace"
        ? "DecisionRequestWorkspaceMismatch"
        : "StepManifestMismatch",
  });
  expect(
    finalRows.events.filter(
      (event) =>
        event.event_type === "SubmittedDecisionBindingEscalated" &&
        event.aggregate_ref === project.rootWorkspaceId,
    ),
  ).toHaveLength(1);
  expect(
    recoveredAttention.rows.filter(
      (row) =>
        row.source === "SubmittedDecisionBindingFailure" &&
        row.dedupKey === fact?.attention_fact_id,
    ),
  ).toHaveLength(1);

  expect(finalRows.executions).toEqual(corrupted.executions);
  expect(finalRows.steps).toEqual(corrupted.steps);
  expect(finalRows.actions).toEqual(corrupted.actions);
  expect(finalRows.commands).toEqual(corrupted.commands);
  expect(finalRows.decisions).toEqual(corrupted.decisions);
  expect(finalRows.workspaces).toEqual(corrupted.workspaces);
  expect(finalRows.works).toEqual(corrupted.works);
  expect(finalRows.observations).toEqual(corrupted.observations);
  expect(
    finalRows.attempts.filter(
      (attempt) => attempt.provider_turn_id === oldAction.providerTurnId,
    ),
  ).toEqual(pinnedProviderAttempts);
  expect(
    selectReceipt(
      finalRows,
      project.rootWorkspaceId,
      selectedWorkId,
      (oldWorkspace?.revision ?? 0) + 1,
    ),
  ).toEqual(originalReceipt);
  expect(selectionProviderCalls).toBe(1);
  expect(gen1DaemonErrors).toEqual([]);
  expect(gen2.daemonErrors).toEqual([]);

  await recoveryClient.command(project.projectId, "StopExecution", {
    executionId: oldAction.executionId,
  });
  await gen2.crash();
  const gen2LeaseRow = readRows(fixture.databaseFile).leases.find(
    (lease) => lease.execution_id === oldAction.executionId,
  );
  if (gen2LeaseRow === undefined) {
    throw new Error("gen2 lease row is absent after its process exit");
  }
  await expireExecutionLeaseAfterOwnerExitForQualification({
    databaseFile: fixture.databaseFile,
    executionId: oldAction.executionId,
    expected: {
      generation: Number(gen2LeaseRow.generation),
      expiresAt: gen2LeaseRow.expires_at,
    },
    daemon: {
      crash: gen2.crash,
      snapshot: gen2.daemonProcessSnapshot,
    },
  });
  const gen3 = await fixture.startAdditionalDaemon({
    entry: ah10Child,
    daemonEnvironment: {
      ARBOR_AH10_ROLE: "new",
      ARBOR_AH10_GATE_ACTION_KIND: "select_current_work",
      ARBOR_AH10_PAUSE_AFTER_CONTROL_RETURN: "0",
      ARBOR_WORKSPACE_ID: project.rootWorkspaceId,
      ARBOR_AH10_P41_RECOVERY_EXECUTION_ID: oldAction.executionId,
    },
    onStdout: (line) => pushProbe(events, line),
  });
  const stopRecoveryClient = makePublicClient(gen3.baseUrl);
  const stopRecoveryCandidate = await waitForPublic(
    async () =>
      events.find(
        (event) =>
          event.recoveryProbe === true &&
          event.boundary === "AH10P41RecoveryCandidate" &&
          event.executionId === oldAction.executionId,
      ),
    (event) => event !== undefined,
    15_000,
  );
  expect(stopRecoveryCandidate).toMatchObject({
    stopRequested: true,
    factPresent: true,
  });
  const stopSettlement = await waitForPublic(
    async () =>
      events.find(
        (event) =>
          event.recoveryProbe === true &&
          event.boundary === "AH10P41StopSettlement" &&
          event.executionId === oldAction.executionId &&
          event.resolution === "Committed",
      ),
    (event) => event !== undefined,
    15_000,
  ).catch((error: unknown) => {
    throw new Error(
      `P41 RecoveryController did not commit Stop settlement: ${error instanceof Error ? error.message : String(error)}; gen3Errors=${JSON.stringify(gen3.daemonErrors)}; recoveryEvents=${JSON.stringify(events.filter((event) => event.executionId === oldAction.executionId && event.recoveryProbe === true))}; target=${JSON.stringify(readRows(fixture.databaseFile).executions.find((execution) => execution.execution_id === oldAction.executionId))}; lease=${JSON.stringify(readRows(fixture.databaseFile).leases.find((lease) => lease.execution_id === oldAction.executionId))}; fact=${JSON.stringify(readBindingFacts(fixture.databaseFile, oldAction.executionId))}`,
    );
  });
  expect(stopSettlement?.resolution).toBe("Committed");
  const stopped = await waitForPublic(
    async () => ({
      rows: readRows(fixture.databaseFile),
      facts: readBindingFacts(fixture.databaseFile, oldAction.executionId),
      attention: await stopRecoveryClient.view<{
        rows: Array<{
          source: string;
          severity: string;
          targetWorkspaceId: string;
          dedupKey: string;
        }>;
      }>("attention", { projectId: project.projectId }),
    }),
    ({ rows }) =>
      rows.executions.some(
        (execution) =>
          execution.execution_id === oldAction.executionId &&
          execution.settlement_kind === "Interrupted",
      ),
    30_000,
  );
  expect(
    stopped.rows.executions.find(
      (execution) => execution.execution_id === oldAction.executionId,
    ),
  ).toMatchObject({ settlement_kind: "Interrupted" });
  expect(
    stopped.rows.steps.find(
      (step) =>
        step.execution_id === oldAction.executionId &&
        step.logical_step_no === 0 &&
        step.repair_attempt === 0,
    )?.state,
  ).toBe("SettlementProposed");
  expect(
    stopped.rows.actions.find(
      (action) => action.logical_action_id === oldAction.logicalActionId,
    )?.state,
  ).toBe("TerminalRejected");
  expect(stopped.facts).toEqual(recovered.facts);
  expect(
    stopped.attention.rows.filter(
      (row) =>
        row.source === "SubmittedDecisionBindingFailure" &&
        row.dedupKey === fact?.attention_fact_id,
    ),
  ).toHaveLength(1);
  expect(gen3.daemonErrors).toEqual([]);
  await gen3.crash();
};
