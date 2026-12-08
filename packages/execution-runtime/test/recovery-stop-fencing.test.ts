import { createHash } from "node:crypto";
import { CommandGateway } from "@arbor/application";
import type {
  DecisionId,
  ExecutionId,
  LeaseGeneration,
  Principal,
  ProjectId,
  ProviderTurnId,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  AgentLoopStepStore,
  Clock,
  DecisionRequestStore,
  DomainEventJournal,
  ExecutionRepository,
  IdGenerator,
  LeaseService,
  ProviderTurnStore,
  ReconciliationSource,
  RecoveryAttentionFactStore,
  SessionRepository,
  TransactionPort,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { runRecovery } from "../src/recovery.js";

const sha256Hex = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const executionId = "exe_stop_fencing_test" as ExecutionId;
const projectId = "prj_stop_fencing_test" as ProjectId;
const workspaceId = "ws_stop_fencing_test" as WorkspaceId;
const foreignWorkspaceId = "ws_foreign_test" as WorkspaceId;
const decisionId = "dec_stop_fencing_test" as DecisionId;
const sessionId = "ses_stop_fencing_test" as SessionId;
const providerTurnId =
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789a2" as ProviderTurnId;
const selectedWorkId = "wrk_selected_test" as WorkId;
const principal = "recovery:stop-fencing-test" as Principal;

const runStopScenario = async (
  gatewayBehavior:
    | { readonly _tag: "FencedError" }
    | { readonly _tag: "TerminalRejected" }
    | { readonly _tag: "UnexpectedError" },
) => {
  const stepIdentity = {
    executionId,
    logicalStepNo: 0,
    repairAttempt: 0,
  };
  const callRef = "call_sel_1";
  const actionKind = "select_current_work";
  const routeKind = "Control" as const;
  const logicalActionId = `lac_${sha256Hex(
    JSON.stringify({
      executionId,
      providerTurnId,
      callRef,
      routeKind,
      actionKind,
    }),
  )}`;
  const outputContractRef = "decision-v1";
  const argumentsJson = JSON.stringify({ workId: selectedWorkId });
  const toolInvocations = [
    {
      providerTurnId,
      outputPosition: 0,
      callRef,
      toolName: actionKind,
      argumentsJson,
    },
  ];
  const expectedOutput = {
    providerTurnId,
    outputContractRef,
    decoderVersion: "decode-turn-v1",
    text: "",
    finishReason: "ToolCall" as const,
    toolInvocations,
  };
  const decodedOutputHash = sha256Hex(JSON.stringify(expectedOutput));
  const modelOutputSessionSequence = 1;

  const step = {
    identity: stepIdentity,
    providerTurnId,
    manifestId: "manifest_step",
    state: "ActionsInProgress" as const,
    nextActionIndex: 0,
    decodedOutputHash,
    modelOutputSessionSequence,
    revision: 3,
    updatedAt: "2026-12-06T00:00:01.000Z",
  };
  const action = {
    identity: stepIdentity,
    actionIndex: 0,
    logicalActionId: logicalActionId as never,
    callRef,
    routeKind,
    actionKind,
    inputHash: sha256Hex(argumentsJson),
    state: "Pending" as const,
    revision: 0,
    updatedAt: "2026-12-06T00:00:01.000Z",
  };
  const execution = {
    executionId,
    projectId,
    workspaceId,
    binding: {
      _tag: "WorkspaceExecution" as const,
      workspaceId,
      episode: {
        _tag: "DecisionEpisode" as const,
        decisionId,
        decisionKind: "SelectCurrentWork" as const,
        requestRevision: 0,
      },
    },
    sessionId,
    admittedAt: "2026-12-06T00:00:00.000Z",
    stopRequestedAt: "2026-12-06T00:00:02.000Z",
    state: { status: "Active" as const, settlement: null },
  };
  const acquiredLease = {
    executionId,
    workerId: "worker:recovery-controller",
    workerIncarnationId: "inc-rec",
    generation: 7 as LeaseGeneration,
    acquiredAt: "2026-12-06T00:00:03.000Z",
    expiresAt: "2026-12-06T00:00:33.000Z",
  };

  let acquireCount = 0;
  let releaseCount = 0;
  let gatewayCount = 0;
  let currentStep: Record<string, unknown> = { ...step };

  const tx = {
    transact: (body: Effect.Effect<unknown, unknown, TransactionScope>) =>
      Effect.provideService(body, TransactionScope, {
        session: { id: "stop-fencing-tx" },
      }),
  };

  const manifestJson = JSON.stringify({
    providerTurnId,
    executionId,
    sessionId,
    contextEpoch: 0,
    modelRef: "test-model",
    outputContractRef,
    toolRoutes: [{ name: actionKind, route: routeKind }],
    logicalStepNo: 0,
    repairAttempt: 0,
  });

  const app = Layer.mergeAll(
    Layer.succeed(TransactionPort, tx as never),
    Layer.succeed(ExecutionRepository, {
      findUnsettledExecutions: () => Effect.succeed([execution]),
      findById: () => Effect.succeed(Option.some(execution)),
      findSettledExecutions: () => Effect.succeed([]),
    } as never),
    Layer.succeed(LeaseService, {
      invalidateExpired: () => Effect.succeed(0),
      acquire: () =>
        Effect.sync(() => {
          acquireCount += 1;
          return acquiredLease;
        }),
      renew: () => Effect.succeed(acquiredLease),
      release: () =>
        Effect.sync(() => {
          releaseCount += 1;
          return true;
        }),
    } as never),
    Layer.succeed(ReconciliationSource, {
      pending: () => Effect.succeed([]),
    } as never),
    Layer.succeed(RecoveryAttentionFactStore, {
      isSubmittedDecisionBindingAvailable: () => Effect.succeed(true),
      listSubmittedDecisionBindingFailures: () => Effect.succeed([]),
      findSubmittedDecisionBindingFailure: () => Effect.succeed(Option.none()),
      recordSubmittedDecisionBindingFailure: (fact: unknown) =>
        Effect.succeed(fact),
    } as never),
    Layer.succeed(AgentLoopStepStore, {
      findCurrent: () => Effect.succeed(Option.some(currentStep)),
      find: () => Effect.succeed(Option.some(currentStep)),
      listByExecution: () => Effect.succeed([currentStep]),
      listActions: () => Effect.succeed([action]),
      createAction: (next: unknown) => Effect.succeed(next),
      transitionAction: (input: { readonly next: unknown }) =>
        Effect.succeed(input.next),
      transition: (input: { readonly next: Record<string, unknown> }) =>
        Effect.sync(() => {
          currentStep = {
            ...input.next,
            settlement: input.next.settlement ?? {
              _tag: "Interrupted",
              result: { _tag: "StopRequested" },
            },
          };
          return currentStep;
        }),
    } as never),
    Layer.succeed(DecisionRequestStore, {
      findById: () =>
        Effect.succeed(
          Option.some({
            decisionId,
            workspaceId: foreignWorkspaceId,
            candidateWorkIds: [selectedWorkId],
            workspaceRevision: 10,
            state: {
              _tag: "Submitted" as const,
              selectedWorkId,
            },
            revision: 1,
            createdAt: "2026-12-06T00:00:00.000Z",
            updatedAt: "2026-12-06T00:00:01.000Z",
          }),
        ),
    } as never),
    Layer.succeed(ProviderTurnStore, {
      findSettledResult: () =>
        Effect.succeed({
          _tag: "SettledSuccess",
          evidenceVersion: "provider-success-v1",
          manifestId: "manifest_step",
          manifestJson,
          turn: {
            providerTurnId,
            executionId,
            sessionId,
            contextEpoch: 0,
            modelRef: "test-model",
            outputContractRef,
          },
          canonicalEvents: [
            { _tag: "TurnStarted", providerTurnId },
            {
              _tag: "ToolCallProposed",
              callRef,
              toolName: actionKind,
              argumentsJson: JSON.stringify({ workId: selectedWorkId }),
            },
            { _tag: "TurnCompleted", finishReason: "ToolCall" },
          ],
        }),
    } as never),
    Layer.succeed(SessionRepository, {
      listEntries: () =>
        Effect.succeed([
          {
            sessionId,
            sequence: modelOutputSessionSequence,
            entryKind: "ModelOutput",
            source: {
              kind: "ProviderTurn",
              ref: `${providerTurnId}:assistant`,
            },
            payload: expectedOutput,
          },
        ]),
    } as never),
    Layer.succeed(CommandGateway, {
      execute: () => {
        gatewayCount += 1;
        if (gatewayBehavior._tag === "FencedError") {
          return Effect.fail({
            _tag: "LeaseFencingRejected",
            executionId,
            generation: acquiredLease.generation,
          });
        }
        if (gatewayBehavior._tag === "UnexpectedError") {
          return Effect.fail({
            _tag: "UnexpectedGatewayFailure",
            message: "boom",
          });
        }
        return Effect.succeed({
          resolution: {
            _tag: "TerminalRejected",
            error: {
              _tag: "TerminalLifecycleMutation",
              entity: "Execution",
              lifecycle: "Settled",
            },
          },
        } as never);
      },
    } as never),
    Layer.succeed(Clock, {
      now: () => Effect.succeed("2026-12-06T00:00:05.000Z"),
    }),
    Layer.succeed(IdGenerator, {
      generate: (kind: string) => Effect.succeed(`${kind}_test` as never),
    }),
    Layer.succeed(DomainEventJournal, {
      readAfter: () => Effect.succeed([]),
      append: () => Effect.void,
      appendReturningIds: () => Effect.succeed(["evt_stop_fencing_1" as never]),
    } as never),
  );

  const outcome = await Effect.runPromise(
    Effect.match(Effect.provide(runRecovery(principal), app), {
      onFailure: (left) => ({ _tag: "Left" as const, left }),
      onSuccess: (right) => ({ _tag: "Right" as const, right }),
    }),
  );
  return { outcome, acquireCount, releaseCount, gatewayCount };
};

describe("runRecovery stop branch fencing & lease cleanup (R6.5)", () => {
  it("catches fencedTakeover and releases recovery lease via Effect.ensuring without marking settled", async () => {
    const { outcome, acquireCount, releaseCount, gatewayCount } =
      await runStopScenario({
        _tag: "FencedError",
      });

    expect(acquireCount).toBe(1);
    expect(gatewayCount).toBe(1);
    expect(releaseCount).toBe(1);
    expect(outcome._tag).toBe("Right");
    if (outcome._tag === "Right") {
      expect(outcome.right.settled).toEqual([]);
    }
  });

  it("does NOT mark TerminalRejected as settled and still releases recovery lease via Effect.ensuring", async () => {
    const { outcome, acquireCount, releaseCount, gatewayCount } =
      await runStopScenario({
        _tag: "TerminalRejected",
      });

    expect(acquireCount).toBe(1);
    expect(gatewayCount).toBe(1);
    expect(releaseCount).toBe(1);
    expect(outcome._tag).toBe("Right");
    if (outcome._tag === "Right") {
      expect(outcome.right.settled).toEqual([]);
      expect(outcome.right.escalated).toEqual([executionId]);
    }
  });

  it("releases recovery lease via Effect.ensuring even when SettleExecution fails unexpectedly", async () => {
    const { outcome, acquireCount, releaseCount, gatewayCount } =
      await runStopScenario({
        _tag: "UnexpectedError",
      });

    expect(acquireCount).toBe(1);
    expect(gatewayCount).toBe(1);
    expect(releaseCount).toBe(1);
    expect(outcome._tag).toBe("Left");
  });
});
