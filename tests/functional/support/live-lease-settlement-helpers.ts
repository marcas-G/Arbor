import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect } from "vitest";
import {
  captureEvidenceSafely,
  deriveCatalogSnapshot,
  executionRows,
  fenceChild,
  type LeaseProbe,
  leaseDiagnosticErrors,
  leaseFailureSnapshot,
  leaseFailureState,
  recordProbe,
  schedulerDiagnosticLines,
  writeEvidenceSafely,
} from "./live-lease-snapshot-helpers.js";
import type { ProductionFixture } from "./production-fixture.js";
import { waitForPublic } from "./public-client.js";

export const verifyLiveLeaseContentionAndSettlement = async (input: {
  readonly fixture: ProductionFixture;
  readonly executionId: string;
  readonly marker: string;
  readonly effectFile: string;
  readonly effectMarker: string;
  readonly events: LeaseProbe[];
  readonly approvalEntry: { readonly entryKey: string } | undefined;
  readonly approvalId: string;
  readonly approvalRevision: number;
  readonly resolution: unknown;
  readonly approval: unknown;
  readonly consumedApproval: {
    readonly tool_invocation_id: string;
  };
  readonly project: {
    readonly projectId: string;
    readonly rootWorkspaceId: string;
  };
  readonly currentWork: { readonly workId?: string };
  readonly steerMarker: string;
  readonly gateDirectory: string;
  readonly oldAcquired: {
    readonly pid: number;
    readonly workerId?: string;
    readonly workerIncarnationId?: string;
    readonly fencingGeneration?: number;
  };
  readonly providerTimeline: ReadonlyArray<unknown>;
  readonly leaseExpiryHistory: Array<{
    readonly observedAt: string;
    readonly generation: number;
    readonly expiresAt: string;
  }>;
  readonly daemonEnvironment: Readonly<Record<string, string>>;
}): Promise<void> => {
  const {
    fixture,
    executionId,
    effectFile,
    effectMarker,
    events,
    approvalEntry,
    approvalId,
    approvalRevision,
    resolution,
    approval,
    consumedApproval,
    project,
    currentWork,
    steerMarker,
    gateDirectory,
    oldAcquired,
    providerTimeline,
    leaseExpiryHistory,
    daemonEnvironment,
  } = input;
  const effectEvent = await waitForPublic(
    async () =>
      events.find(
        (event) =>
          event.role === "old" &&
          event.boundary === "AH7AfterToolEffectBeforeSettlement" &&
          event.executionId === executionId,
      ),
    (event) => event !== undefined,
    60_000,
  ).catch((error: unknown) => {
    const failure = error instanceof Error ? error.message : String(error);
    const evidenceDirectory = resolve(".test-results");
    const evidencePath = join(
      evidenceDirectory,
      `p4-live-lease-failure-${executionId}.json`,
    );
    const builtinCatalog = events.find(
      (event) => event.boundary === "P4BuiltinCatalogSnapshot",
    );
    const evidence: Record<string, unknown> = {
      failure,
      fixtureDirectory: fixture.directory,
      databaseFile: fixture.databaseFile,
      targetExecutionId: executionId,
      publicApproval: {
        eapEntryKey: approvalEntry?.entryKey ?? null,
        approvalId,
        expectedRevision: approvalRevision,
        resolution,
        binding: approval,
      },
      oldAcquired,
      shellDefinition: events.find(
        (event) => event.boundary === "P4ShellDefinitionSnapshot",
      ),
      builtinCatalog,
      catalogRefs: events.filter(
        (event) => event.boundary === "P4ExecutableCatalogRefs",
      ),
      toolRuntimeProgress: events.filter(
        (event) =>
          event.role === "old" &&
          (event.boundary.startsWith("AH7") ||
            event.boundary === "P4ExecutableCatalogRefs" ||
            event.boundary === "P4ExecutableToolRuntimeOutcome" ||
            event.boundary === "P4P39BindClaimBranch" ||
            event.boundary === "AH10AfterLeaseAcquired"),
      ),
      probeEvents: events,
      schedulerDiagnostics: schedulerDiagnosticLines.map((line) =>
        JSON.parse(line),
      ),
      providerTimeline,
      providerCalls: fixture.providerCalls.map((call, callIndex) => ({
        callIndex,
        messages: call.messages,
        availableTools: call.tools
          .map((tool) => tool.function?.name)
          .filter((name): name is string => name !== undefined),
      })),
      daemonErrors: fixture.daemonErrors,
      ...(leaseDiagnosticErrors.length > 0
        ? { leaseDiagnosticErrors: [...leaseDiagnosticErrors] }
        : {}),
    };
    leaseFailureState.pending = {
      fixture,
      path: evidencePath,
      executionId,
      report: evidence,
      daemonSnapshots: () => ({
        old: fixture.daemonProcessSnapshot(),
        errors: [...fixture.daemonErrors],
      }),
    };
    const executionSnapshot = captureEvidenceSafely(
      evidence,
      "execution database snapshot",
      () => leaseFailureSnapshot(fixture.databaseFile, executionId),
    );
    evidence.executionSnapshot = executionSnapshot;
    evidence.currentLease = captureEvidenceSafely(
      evidence,
      "current lease snapshot",
      () => executionRows(fixture.databaseFile, executionId).lease,
    );
    if (executionSnapshot !== null) {
      evidence.derivedCatalog = captureEvidenceSafely(
        evidence,
        "derived catalog snapshot",
        () => deriveCatalogSnapshot(executionSnapshot, builtinCatalog),
      );
      evidence.projectToolRegistryRows =
        executionSnapshot.projectToolRegistryRows;
    }
    evidence.oldDaemon = captureEvidenceSafely(
      evidence,
      "old daemon snapshot",
      () => fixture.daemonProcessSnapshot(),
    );
    writeEvidenceSafely(evidencePath, evidence);
    throw error;
  });
  if (effectEvent === undefined) {
    throw new Error(
      `Old daemon did not reach the after-effect gate; p4=${JSON.stringify(leaseFailureSnapshot(fixture.databaseFile, executionId))}`,
    );
  }
  expect(consumedApproval.tool_invocation_id).toBe(effectEvent.invocationId);
  const beforeRetry = executionRows(fixture.databaseFile, executionId).lease;
  expect(beforeRetry).toMatchObject({
    execution_id: executionId,
    generation: oldAcquired.fencingGeneration,
  });
  expect(
    Date.parse(beforeRetry?.expires_at ?? "1970-01-01T00:00:00.000Z"),
  ).toBeGreaterThan(Date.now());
  const initialLeaseExpiry = beforeRetry?.expires_at;
  if (initialLeaseExpiry === undefined) {
    throw new Error("P4 target lease was absent at the old effect gate");
  }
  leaseExpiryHistory.push({
    observedAt: new Date().toISOString(),
    generation: Number(
      oldAcquired.fencingGeneration ?? beforeRetry?.generation,
    ),
    expiresAt: initialLeaseExpiry,
  });
  const effectLines = readFileSync(
    `${fixture.workspaceDirectory}/${effectFile}`,
    "utf8",
  )
    .split(/\r?\n/u)
    .filter((line) => line === effectMarker);
  expect(effectLines).toHaveLength(1);
  expect(executionRows(fixture.databaseFile, executionId).invocations).toEqual([
    expect.objectContaining({
      invocation_id: effectEvent.invocationId,
      settled_at: null,
      settlement_kind: null,
    }),
  ]);

  const newDaemon = await fixture.startAdditionalDaemon({
    entry: fenceChild,
    daemonEnvironment: {
      ...daemonEnvironment,
      ARBOR_P4_FENCE_ROLE: "new",
      ARBOR_P4_FENCE_NON_IDEMPOTENT: "1",
      ARBOR_P4_FENCE_EXPLICIT_EXECUTION_ID: executionId,
      ARBOR_P4_FENCE_TARGET_WORKSPACE_ID: project.rootWorkspaceId,
      ARBOR_P4_FENCE_TARGET_WORK_ID: currentWork.workId ?? "",
      ARBOR_P4_SCHEDULER_DIAGNOSTICS: "1",
    },
    onStdout: (line) => recordProbe(events, line),
  });
  const schedulerSkip = await waitForPublic(
    async () =>
      events.find(
        (event) =>
          event.role === "new" &&
          event.boundary === "AH10PreDispatchSkippedLiveLease" &&
          event.executionId === executionId,
      ),
    (event) => event !== undefined,
    45_000,
  );
  expect(schedulerSkip?.pid).not.toBe(oldAcquired.pid);
  const steerCallsBeforeContention = fixture.providerCalls.filter((call) =>
    JSON.stringify(call.messages).includes(steerMarker),
  ).length;
  expect(steerCallsBeforeContention).toBe(2);
  expect(executionRows(fixture.databaseFile, executionId).invocations).toEqual([
    expect.objectContaining({
      invocation_id: effectEvent.invocationId,
      settled_at: null,
      settlement_kind: null,
    }),
  ]);
  writeFileSync(
    join(gateDirectory, "new-explicit-runExecution.release"),
    "invoke the production runExecution path for the exact active Execution",
  );
  const rejectedAttempt = await waitForPublic(
    async () =>
      events.find(
        (event) =>
          event.role === "new" &&
          event.boundary === "AH10LeaseAcquisitionRejected" &&
          event.executionId === executionId &&
          event.source === "test-runExecution",
      ),
    (event) => event !== undefined,
    45_000,
  );
  expect(rejectedAttempt).toMatchObject({
    executionId,
    fencingGeneration: oldAcquired.fencingGeneration,
    workerId: beforeRetry?.worker_id,
  });
  expect(rejectedAttempt?.pid).not.toBe(oldAcquired.pid);
  expect(rejectedAttempt?.workerIncarnationId).toMatch(
    /^wic_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(rejectedAttempt?.workerIncarnationId).not.toBe(
    oldAcquired.workerIncarnationId,
  );
  expect(
    fixture.providerCalls.filter((call) =>
      JSON.stringify(call.messages).includes(steerMarker),
    ),
  ).toHaveLength(steerCallsBeforeContention);
  expect(
    events.some(
      (event) =>
        event.role === "new" &&
        event.boundary === "AH10AfterLeaseAcquired" &&
        event.executionId === executionId,
    ),
  ).toBe(false);
  const afterRejectedAcquire = executionRows(fixture.databaseFile, executionId);
  expect(afterRejectedAcquire.lease).toMatchObject({
    worker_id: beforeRetry?.worker_id,
    worker_incarnation_id: beforeRetry?.worker_incarnation_id,
    generation: oldAcquired.fencingGeneration,
  });
  expect(afterRejectedAcquire.invocations).toEqual([
    expect.objectContaining({
      invocation_id: effectEvent.invocationId,
      settled_at: null,
      settlement_kind: null,
    }),
  ]);
  expect(
    events.some(
      (event) =>
        event.role === "new" &&
        event.boundary === "AH10ExplicitRunExecutionError" &&
        event.executionId === executionId,
    ),
  ).toBe(false);

  expect(
    executionRows(fixture.databaseFile, executionId).lease?.generation,
  ).toBe(oldAcquired.fencingGeneration);
  expect(
    readFileSync(`${fixture.workspaceDirectory}/${effectFile}`, "utf8")
      .split(/\r?\n/u)
      .filter((line) => line === effectMarker),
  ).toHaveLength(1);
  writeFileSync(
    join(gateDirectory, "old-tool-effect.release"),
    "allow the old owner to settle the observed tool effect",
  );

  const settled = await waitForPublic(
    async () => executionRows(fixture.databaseFile, executionId),
    (rows) =>
      rows.invocations.length === 1 &&
      rows.invocations[0]?.settled_at !== null &&
      rows.execution?.settled_at !== null,
    45_000,
  );
  expect(settled.invocations).toHaveLength(1);
  expect(settled.invocations[0]).toMatchObject({
    invocation_id: effectEvent?.invocationId,
    settlement_kind: "Success",
  });
  expect(settled.execution?.settled_at).not.toBeNull();
  expect(settled.lease?.generation).toBe(oldAcquired.fencingGeneration);
  expect(settled.providerTurnCount).toBe(4);
  expect(settled.providerAttempts).toHaveLength(4);
  expect(
    new Set(settled.providerAttempts.map((attempt) => attempt.provider_turn_id))
      .size,
  ).toBe(settled.providerAttempts.length);
  expect(
    settled.providerAttempts.every(
      (attempt) => attempt.attempt_no === 0 && attempt.outcome === "Success",
    ),
  ).toBe(true);
  expect(
    readFileSync(`${fixture.workspaceDirectory}/${effectFile}`, "utf8")
      .split(/\r?\n/u)
      .filter((line) => line === effectMarker),
  ).toHaveLength(1);
  expect(fixture.daemonErrors).toEqual([]);
  expect(newDaemon.daemonErrors).toEqual([]);
  const resultDirectory = resolve(".test-results");
  const observationEvidence: Record<string, unknown> = {
    targetExecutionId: executionId,
    oldAcquired,
    schedulerSkip,
    rejectedAttempt,
    providerTimeline,
    leaseExpiryHistory,
    settledExecution: settled.execution,
    settledInvocations: settled.invocations,
    oldEffectObserved: readFileSync(
      `${fixture.workspaceDirectory}/${effectFile}`,
      "utf8",
    )
      .split(/\r?\n/u)
      .filter((line) => line === effectMarker).length,
    oldDaemon: fixture.daemonProcessSnapshot(),
    newDaemon: newDaemon.daemonProcessSnapshot(),
  };
  writeEvidenceSafely(
    join(resultDirectory, `p4-live-lease-observation-${executionId}.json`),
    observationEvidence,
  );
  leaseFailureState.pending = undefined;
};
