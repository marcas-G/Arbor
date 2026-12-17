import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import {
  type AdmissionRows,
  type Probe,
  parentStepKeyOf,
  readRows,
} from "./effect-admission-takeover-helpers.js";
import type { ProductionFixture } from "./production-fixture.js";
import { waitForPublic } from "./public-client.js";

export const verifyEffectAdmissionTakeoverRecovery = async (input: {
  readonly scenario: {
    readonly sideEffectSemantics: string;
    readonly boundary: string;
    readonly admission: "NotAdmitted" | "MayHaveStarted";
  };
  readonly fixture: ProductionFixture;
  readonly newDaemon: Awaited<
    ReturnType<ProductionFixture["startAdditionalDaemon"]>
  >;
  readonly executionId: string;
  readonly invocationId: string;
  readonly callRef: string;
  readonly approvalId: string;
  readonly executableApprovalId: string;
  readonly beforeTakeover: AdmissionRows;
  readonly getTargetProviderCalls: () => number;
  readonly effectFile: string;
  readonly effectMarker: string;
  readonly events: ReadonlyArray<Probe>;
}): Promise<void> => {
  const {
    scenario,
    fixture,
    newDaemon,
    executionId,
    invocationId,
    callRef,
    approvalId,
    executableApprovalId,
    beforeTakeover,
    getTargetProviderCalls,
    effectFile,
    effectMarker,
  } = input;
  const stepCallRef = parentStepKeyOf(callRef);
  const isDelegatedExecutor = stepCallRef !== callRef;
  if (scenario.admission === "NotAdmitted") {
    const recovered = await waitForPublic(
      async () =>
        readRows(
          fixture.databaseFile,
          executionId,
          invocationId,
          callRef,
          approvalId,
          executableApprovalId,
        ),
      (rows) => {
        const successorStep = rows.steps.find(
          (step) =>
            step.logical_step_no ===
              (beforeTakeover.step?.logical_step_no ?? -1) + 1 &&
            step.repair_attempt === 0,
        );
        const successorTurn =
          successorStep === undefined
            ? undefined
            : rows.providerTurns.find(
                (turn) =>
                  turn.provider_turn_id === successorStep.provider_turn_id &&
                  turn.settled_at !== null,
              );
        return (
          rows.invocation?.settlement_kind === "Success" &&
          rows.action?.state === "Applied" &&
          rows.toolResults.length === 1 &&
          successorTurn !== undefined &&
          rows.modelOutputSources.some(
            (source) =>
              source.source_ref ===
              `${successorTurn.provider_turn_id}:assistant`,
          )
        );
      },
      60_000,
    );
    expect(recovered.invocation).toMatchObject({
      invocation_id: invocationId,
      effect_admission_state: "MayHaveStarted",
      settlement_kind: "Success",
      approval_id: executableApprovalId,
    });
    expect(recovered.action).toMatchObject({
      logical_action_id: beforeTakeover.action?.logical_action_id,
      call_ref: stepCallRef,
      state: "Applied",
    });
    expect(recovered.action?.observation_source_ref).toEqual(
      expect.any(String),
    );
    expect(recovered.step?.provider_turn_id).toBe(
      beforeTakeover.step?.provider_turn_id,
    );
    expect(recovered.step).toMatchObject({
      logical_step_no: beforeTakeover.step?.logical_step_no,
      repair_attempt: beforeTakeover.step?.repair_attempt,
      decoded_output_hash: beforeTakeover.step?.decoded_output_hash,
      model_output_session_sequence:
        beforeTakeover.step?.model_output_session_sequence,
      next_action_index: 1,
    });
    expect(recovered.toolResults).toHaveLength(1);
    const result = JSON.parse(
      recovered.toolResults[0]?.payload_json ?? "{}",
    ) as {
      _tag?: string;
      callRef?: string;
      actionKind?: string;
      status?: string;
      invocationId?: string;
    };
    if (isDelegatedExecutor) {
      expect(result).toMatchObject({
        _tag: "ControlResult",
        callRef: stepCallRef,
        actionKind: "dispatch_executor",
        status: "Succeeded",
      });
    } else {
      expect(result).toMatchObject({ callRef, invocationId });
    }
    const originalProviderTurnId = beforeTakeover.step?.provider_turn_id ?? "";
    const originalModelOutput = beforeTakeover.modelOutputSources.filter(
      (source) => source.source_ref === `${originalProviderTurnId}:assistant`,
    );
    expect(originalModelOutput).toHaveLength(1);
    expect(
      recovered.modelOutputSources.filter(
        (source) => source.source_ref === `${originalProviderTurnId}:assistant`,
      ),
    ).toEqual(originalModelOutput);
    expect(
      recovered.providerAttempts.filter(
        (attempt) => attempt.provider_turn_id === originalProviderTurnId,
      ),
    ).toEqual(
      beforeTakeover.providerAttempts.filter(
        (attempt) => attempt.provider_turn_id === originalProviderTurnId,
      ),
    );
    const successorStep = recovered.steps.find(
      (step) =>
        step.logical_step_no ===
          (beforeTakeover.step?.logical_step_no ?? -1) + 1 &&
        step.repair_attempt === 0,
    );
    const successorTurn =
      successorStep === undefined
        ? undefined
        : recovered.providerTurns.find(
            (turn) => turn.provider_turn_id === successorStep.provider_turn_id,
          );
    expect(successorTurn).toBeDefined();
    expect(successorStep?.provider_turn_id).toBe(
      successorTurn?.provider_turn_id,
    );
    expect(successorStep?.provider_turn_id).not.toBe(originalProviderTurnId);
    expect(
      recovered.modelOutputSources.filter(
        (source) =>
          source.source_ref === `${successorTurn?.provider_turn_id}:assistant`,
      ),
    ).toHaveLength(1);
    expect(
      readFileSync(join(fixture.workspaceDirectory, effectFile), "utf8")
        .split(/\r?\n/u)
        .filter((line) => line === effectMarker),
    ).toHaveLength(1);
  } else {
    const recovered = await waitForPublic(
      async () =>
        readRows(
          fixture.databaseFile,
          executionId,
          invocationId,
          callRef,
          approvalId,
          executableApprovalId,
        ),
      (rows) =>
        rows.execution?.settlement_kind === "OutcomeUnknown" &&
        rows.action?.state === "ReconciliationPending",
      60_000,
    );
    expect(recovered.invocation).toMatchObject({
      invocation_id: invocationId,
      effect_admission_state: "MayHaveStarted",
      approval_id: executableApprovalId,
      ...(scenario.sideEffectSemantics === "NonIdempotent"
        ? {
            settled_at: expect.any(String),
            settlement_kind: "OutcomeUnknown",
          }
        : {
            settled_at: null,
            settlement_kind: null,
          }),
    });
    expect(recovered.execution).toMatchObject({
      settlement_kind: "OutcomeUnknown",
    });
    expect(JSON.parse(recovered.execution?.settlement_json ?? "null")).toEqual({
      _tag: "OutcomeUnknown",
      reconciliation: {
        _tag: "ReconciliationRequired",
        invocationRefs: [invocationId],
      },
    });
    expect(recovered.action).toMatchObject({
      logical_action_id: beforeTakeover.action?.logical_action_id,
      call_ref: stepCallRef,
      state: "ReconciliationPending",
    });
    expect(JSON.parse(recovered.action?.disposition_json ?? "null")).toEqual({
      _tag: "ExecutionSettlement:OutcomeUnknown",
      status: "OutcomeUnknown",
    });
    expect(recovered.step?.provider_turn_id).toBe(
      beforeTakeover.step?.provider_turn_id,
    );
    expect(recovered.shellInvocationCount).toBe(1);
    const actionObservations = recovered.observations.filter(
      (observation) =>
        observation.source_ref === recovered.action?.observation_source_ref,
    );
    const terminalProjectionRefs = new Set([
      ...recovered.toolResults.map((result) => result.source_ref),
      ...actionObservations.map((observation) => observation.source_ref),
    ]);
    // A typed unresolved ToolResult/ControlResult is also stored as the action's
    // Observation entry, so count the one canonical sourceRef once.
    expect(terminalProjectionRefs.size).toBe(1);
    const terminalResult = JSON.parse(
      recovered.toolResults[0]?.payload_json ?? "{}",
    ) as Record<string, unknown>;
    if (isDelegatedExecutor) {
      expect(terminalResult).toMatchObject({
        _tag: "ControlResult",
        callRef: stepCallRef,
        actionKind: "dispatch_executor",
        status: "OutcomeUnknown",
        disposition: "ExecutionSettlement:OutcomeUnknown",
        outputText: "Control action settled the execution (OutcomeUnknown)",
      });
    } else {
      expect(terminalResult).toMatchObject({
        _tag: "ToolResult",
        callRef,
        status: "OutcomeUnknown",
        outputText: "Control action settled the execution (OutcomeUnknown)",
        artifactRefs: [],
      });
      expect(terminalResult.canonicalRefs).toBeUndefined();
    }
    expect(recovered.toolResults).toHaveLength(1);
    expect(recovered.toolResults[0]).toMatchObject({
      source_kind: "AgentLoopAction",
      source_ref: recovered.action?.observation_source_ref,
    });
    expect(terminalResult.invocationId).toBeUndefined();
    expect(existsSync(join(fixture.workspaceDirectory, effectFile))).toBe(
      false,
    );
  }
  const reconciliationAuditPath = join(
    dirname(fixture.databaseFile),
    "p4-fence-gates",
    "reconciliation-port-calls.jsonl",
  );
  const reconciliationCalls = existsSync(reconciliationAuditPath)
    ? readFileSync(reconciliationAuditPath, "utf8")
        .split(/\r?\n/u)
        .filter((line) => line.length > 0)
        .map(
          (line) =>
            JSON.parse(line) as {
              readonly role: string;
              readonly invocationId: string;
              readonly attemptNo: number;
              readonly result: string;
              readonly reasonCode: string;
            },
        )
    : [];
  if (
    scenario.sideEffectSemantics === "NonIdempotent" ||
    scenario.admission === "NotAdmitted"
  ) {
    expect(reconciliationCalls).toHaveLength(0);
  } else {
    expect(reconciliationCalls).toEqual([
      {
        role: "new",
        invocationId,
        attemptNo: 0,
        result: "StillUnknown",
        reasonCode: "AttemptNotFinal",
      },
    ]);
  }
  // NotAdmitted resumes the original Step's persisted ModelOutput and then
  // legitimately asks its distinct successor ProviderTurn to consume the
  // ToolResult. MayHaveStarted recovery stops before another model request.
  if (scenario.admission === "NotAdmitted") {
    expect(getTargetProviderCalls()).toBeGreaterThan(1);
  } else {
    expect(getTargetProviderCalls()).toBe(1);
  }
  expect(existsSync(join(fixture.workspaceDirectory, effectFile))).toBe(
    scenario.admission === "NotAdmitted",
  );
  expect(fixture.daemonErrors).toEqual([]);
  expect(newDaemon.daemonErrors).toEqual([]);
};
