import { existsSync, readFileSync } from "node:fs";
import { expect } from "vitest";
import type { ProductionFixture } from "../../functional/support/production-fixture.js";
import {
  type FunctionalProject,
  waitForPublic,
} from "../../functional/support/public-client.js";
import {
  captureWorkspaceSnapshot,
  makeDeadlinePublicClient,
  type ProviderCapture,
  type ProviderResponseGateSelector,
} from "./public-real-journey-support.js";
import {
  approveExactPatchIfPending,
  heldResponseContainsActionCall,
  readExecutionStopSnapshot,
  readInvocationFacts,
  waitForWork,
} from "./public-s2-helpers.js";

export const runS2NonCriticalStopOrSteerBranch = async (input: {
  readonly mode: "normal-steer" | "immediate-stop";
  readonly marker: string;
  readonly fixture: ProductionFixture;
  readonly captureFile: string;
  readonly deadlineAt: number;
  readonly client: ReturnType<typeof makeDeadlinePublicClient>;
  readonly project: FunctionalProject;
  readonly firstHeldResponse: ProviderCapture;
  readonly releaseTrackedProviderResponse: (requestId: string) => void;
  readonly waitForTrackedHeldProviderResponse: (
    selector: Parameters<
      typeof import("./public-real-journey-support.js").waitForHeldProviderResponse
    >[1],
  ) => Promise<ProviderCapture>;
  readonly state: Record<string, unknown>;
  readonly proofPath: string;
  readonly initialContent: string;
  readonly workGateSelector: ProviderResponseGateSelector;
  readonly work: { readonly workId: string; readonly revision: number };
}): Promise<void> => {
  const {
    marker,
    fixture,
    captureFile,
    deadlineAt,
    client,
    project,
    firstHeldResponse,
    releaseTrackedProviderResponse,
    waitForTrackedHeldProviderResponse,
    state,
    proofPath,
    initialContent,
    workGateSelector,
    work,
  } = input;
  let lastSequence = firstHeldResponse.sequence;
  releaseTrackedProviderResponse(firstHeldResponse.requestId);
  while (
    Date.now() < deadlineAt &&
    !(
      existsSync(proofPath) &&
      readFileSync(proofPath, "utf8") === initialContent
    )
  ) {
    await approveExactPatchIfPending({
      client,
      project,
      workId: work.workId,
      marker,
      deadlineAt,
    });
    try {
      const nextHeld = await waitForTrackedHeldProviderResponse({
        afterSequence: lastSequence,
        deadlineAt: Math.min(deadlineAt, Date.now() + 1_000),
        selector: workGateSelector,
      });
      lastSequence = nextHeld.sequence;
      releaseTrackedProviderResponse(nextHeld.requestId);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  if (
    !(
      existsSync(proofPath) &&
      readFileSync(proofPath, "utf8") === initialContent
    )
  )
    throw new Error(
      "REAL NOT QUALIFIED: bounded Work effect missing before deadline",
    );
  let heldAfterEffect: ProviderCapture | undefined;
  while (Date.now() < deadlineAt && heldAfterEffect === undefined) {
    try {
      heldAfterEffect = await waitForTrackedHeldProviderResponse({
        afterSequence: lastSequence,
        deadlineAt: Math.min(deadlineAt, Date.now() + 3_000),
        selector: workGateSelector,
      });
    } catch {
      const current = await client.view<{
        workId?: string;
        status: string;
        activeExecution?: { executionId: string };
      } | null>("current-work", { workspaceId: project.rootWorkspaceId });
      if (
        current?.workId !== work.workId ||
        current?.activeExecution === undefined
      ) {
        throw new Error(
          "REAL NOT QUALIFIED: Work settled or stopped before a second genuine response gate could establish the StopExecution boundary",
        );
      }
    }
  }
  if (heldAfterEffect === undefined) {
    throw new Error(
      "REAL NOT QUALIFIED: deadline waiting for post-effect provider response",
    );
  }
  if (!heldResponseContainsActionCall(heldAfterEffect)) {
    throw new Error(
      "REAL NOT QUALIFIED: post-effect held real Provider response did not contain an action call to fence",
    );
  }
  lastSequence = heldAfterEffect.sequence;
  const workspaceAtStop = captureWorkspaceSnapshot(fixture.workspaceDirectory);
  const active = await waitForWork(
    client,
    project.rootWorkspaceId,
    marker,
    deadlineAt,
  );
  if (
    active === null ||
    active.workId === undefined ||
    active.activeExecution?.executionId === undefined
  )
    throw new Error(
      "REAL NOT QUALIFIED: no active execution at StopExecution boundary",
    );
  const targetExecutionId = active.activeExecution.executionId;
  expect(active.revision).toBe(work.revision);
  const toolFactsAtStop = readInvocationFacts(
    fixture.databaseFile,
    targetExecutionId,
  );
  const executionAtStop = readExecutionStopSnapshot(
    fixture.databaseFile,
    targetExecutionId,
  );
  expect(executionAtStop.stop_requested_at).toBeNull();
  expect(executionAtStop.settlement_kind).toBeNull();
  expect(
    toolFactsAtStop.some(
      (fact) =>
        fact.tool_name === "patch" && fact.settlement_kind === "Success",
    ),
  ).toBe(true);
  expect(toolFactsAtStop.every((fact) => fact.settlement_kind !== null)).toBe(
    true,
  );
  const stopReceipt = await client.command(project.projectId, "StopExecution", {
    executionId: targetExecutionId,
  });
  const stopRequestedSnapshot = readExecutionStopSnapshot(
    fixture.databaseFile,
    targetExecutionId,
  );
  expect(stopRequestedSnapshot.stop_requested_at).not.toBeNull();
  expect(stopRequestedSnapshot.settlement_kind).toBeNull();
  state.publicStopCommand = {
    commandType: "StopExecution",
    executionId: targetExecutionId,
    resolution: "Committed",
  };
  state.stopScope =
    "StopExecution fences this exact Execution; the Work remains Open at the same revision. This does not qualify the currently unwired CriticalSteer composite or assert a permanent Work pause; any future distinct Execution/revision is not counted as activity by this stopped execution.";
  state.auxiliaryOracle =
    "ExactExecutionReadOnlySQLiteStop/ProviderTurn/ToolInvocationSnapshot; primary outcome read from public Work/Workspace views";
  state.stopCommandReceipt = stopReceipt;
  state.executionAfterStopCommit = stopRequestedSnapshot;
  state.heldActualProviderResponse = {
    requestId: heldAfterEffect.requestId,
    sequence: heldAfterEffect.sequence,
    status: heldAfterEffect.status,
    actualUpstreamBodyCapturedBeforeStop: true,
    responseReleasedAfterStopCommit: true,
  };
  releaseTrackedProviderResponse(heldAfterEffect.requestId);
  const quiesced = await waitForPublic(
    async () => {
      const current = await client.view<{
        workId?: string;
        revision: number;
        status: string;
        activeExecution?: { executionId: string };
      } | null>("current-work", { workspaceId: project.rootWorkspaceId });
      return {
        current,
        execution: readExecutionStopSnapshot(
          fixture.databaseFile,
          targetExecutionId,
        ),
      };
    },
    ({ current, execution }) =>
      execution.stop_requested_at !== null &&
      execution.settlement_kind === "Interrupted" &&
      current?.activeExecution?.executionId !== targetExecutionId,
    Math.max(1, deadlineAt - Date.now()),
  );
  const currentAfterStop = quiesced.current;
  expect(quiesced.execution.stop_requested_at).not.toBeNull();
  expect(quiesced.execution.settlement_kind).toBe("Interrupted");
  expect(JSON.parse(quiesced.execution.settlement_json ?? "{}")).toMatchObject({
    _tag: "Interrupted",
    result: { _tag: "StopRequested" },
  });
  expect(quiesced.execution.providerTurnCount).toBe(
    executionAtStop.providerTurnCount,
  );
  expect(readInvocationFacts(fixture.databaseFile, targetExecutionId)).toEqual(
    toolFactsAtStop,
  );
  expect(readFileSync(proofPath, "utf8")).toBe(initialContent);
  state.executionAtStop = executionAtStop;
  state.executionAfterQuiescence = quiesced.execution;
  state.workspaceSnapshotAtStop = workspaceAtStop;
  expect(currentAfterStop?.workId).toBe(active.workId);
  expect(currentAfterStop?.revision).toBe(active.revision);
  expect(currentAfterStop?.status).toBe("Open");
  expect(currentAfterStop?.activeExecution?.executionId).not.toBe(
    targetExecutionId,
  );
  const stoppedWork = await client.view<{
    lifecycle: string;
    revision: number;
    acceptedResult?: unknown;
  }>("work-detail", {
    projectId: project.projectId,
    workspaceId: project.rootWorkspaceId,
    workId: active.workId,
  });
  expect(stoppedWork.lifecycle).toBe("Open");
  expect(stoppedWork.revision).toBe(active.revision);
  expect(stoppedWork.acceptedResult).toBeUndefined();
  await fixture.restart({
    daemonEnvironment: {
      ARBOR_PUBLIC_S1_CAPTURE_FILE: captureFile,
      ARBOR_PUBLIC_S1_RESPONSE_GATE_DIR: "",
    },
  });
  const restarted = makeDeadlinePublicClient(fixture, deadlineAt);
  const afterRestart = await restarted.view<typeof currentAfterStop>(
    "current-work",
    { workspaceId: project.rootWorkspaceId },
  );
  expect(afterRestart?.workId).toBe(active.workId);
  expect(afterRestart?.revision).toBe(active.revision);
  expect(afterRestart?.activeExecution?.executionId).not.toBe(
    targetExecutionId,
  );
  const executionAfterRestart = readExecutionStopSnapshot(
    fixture.databaseFile,
    targetExecutionId,
  );
  expect(executionAfterRestart).toEqual(quiesced.execution);
  expect(readInvocationFacts(fixture.databaseFile, targetExecutionId)).toEqual(
    toolFactsAtStop,
  );
  state.afterStop = currentAfterStop;
  state.afterRestart = afterRestart;
  state.executionAfterRestart = executionAfterRestart;
  state.proofFileRetainedAfterStop = true;
};
