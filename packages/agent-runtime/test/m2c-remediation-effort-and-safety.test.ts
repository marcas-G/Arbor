import type { Actor, DomainEvent, EventSequence } from "@arbor/domain";
import type {
  DomainEventJournalService,
  FinOpsBudgetReadPortService,
  ProviderRuntimeService,
  SessionRepositoryService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { resolveExecutionReasoningEffort } from "../src/decision/reasoning-effort.js";
import { runModelDecision } from "../src/model-decision.js";
import {
  CAPABILITY,
  CONTROL_BASIS,
  FENCE,
  MESSAGE_ID,
  makeAgentExecutionState,
  makeConversationExecution,
  makeDecisionContextLayers,
  makeInMemoryLoopSteps,
  makeSession,
  makeWork,
  makeWorkExecution,
  makeWorkspace,
  NOW,
  PROJECT_ID,
  TX,
  USER_ID,
  WORK_ID,
} from "./m2c-remediation.support.js";

describe("M2C Agent Runtime Remediation — Effort and Safety", () => {
  it("R2.4c: halts pre-turn admission when FinOpsBudgetReadPort reports an exceeded budget", async () => {
    const execution = makeWorkExecution();
    const { store: loopStepsStore, steps } = makeInMemoryLoopSteps();
    let providerCalled = 0;

    const providerRuntime: ProviderRuntimeService = {
      runTurn: () =>
        Effect.sync(() => {
          providerCalled += 1;
          return {
            attemptNo: 1,
            events: [],
            retryDecisions: [],
          };
        }),
    };

    const sessions: SessionRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeSession())),
      listRecentEntries: () => Effect.succeed([]),
      listWorkActiveFrontier: () => Effect.succeed([]),
      supportsTypedTimeline: () => Effect.succeed(true),
      appendEntryIdempotent: () => Effect.succeed({ inserted: true } as never),
    } as never;

    const works: WorkRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeWork())),
    } as never;

    const workspaces: WorkspaceRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeWorkspace())),
    } as never;

    const finOpsBudget: FinOpsBudgetReadPortService = {
      readBudgetCapSettings: () =>
        Effect.succeed({
          maxWorkCostUsd: 1,
          maxDailyCostUsd: 10,
          maxWorkTokens: 1_000,
          warningRatio: 0.8,
        }),
      readUsageTotals: () =>
        Effect.succeed({
          workTokens: 1_500,
          workCostUsd: 0.5,
          dailyCostUsd: 0.5,
          projectTokens: 1_500,
          projectCostUsd: 0.5,
          workspaceTokens: 1_500,
          workspaceCostUsd: 0.5,
        }),
      readBudgetSnapshot: () =>
        Effect.succeed({
          settings: {
            maxWorkCostUsd: 1,
            maxDailyCostUsd: 10,
            maxWorkTokens: 1_000,
            warningRatio: 0.8,
          },
          usage: {
            workTokens: 1_500,
            workCostUsd: 0.5,
            dailyCostUsd: 0.5,
            projectTokens: 1_500,
            projectCostUsd: 0.5,
            workspaceTokens: 1_500,
            workspaceCostUsd: 0.5,
          },
        }),
    };

    const outcome = await Effect.runPromise(
      runModelDecision(
        {
          input: {
            execution,
            agentExecutionState: makeAgentExecutionState(),
          },
          capability: CAPABILITY,
          currentControlBasis: () => Effect.succeed(CONTROL_BASIS),
          providerRuntime,
          tx: TX,
          loopSteps: loopStepsStore,
          loopStepFence: FENCE,
          sessions,
          works,
          workspaces,
          options: {},
          admitProviderTurn: () =>
            Effect.succeed({
              activity: {} as never,
              decision: "Continue" as const,
            }),
          completeProviderTurn: () => Effect.succeed("Continue" as const),
          failure: (cause) => cause as never,
          now: () => Effect.succeed(NOW),
        },
        0,
      ).pipe(Effect.provide(makeDecisionContextLayers({ finOpsBudget }))),
    );

    expect(providerCalled).toBe(0);
    expect(outcome._tag).toBe("Settle");
    if (outcome._tag === "Settle") {
      expect(outcome.settlement).toEqual({
        _tag: "Interrupted",
        result: {
          _tag: "ControlledInterruption",
          reason: "RuntimeSafetyStop",
        },
      });
    }
    const persisted = [...steps.values()][0];
    expect(persisted?.state).toBe("SettlementProposed");
  });

  it("R2.4c: proceeds normally when FinOpsBudgetReadPort is not provided", async () => {
    const execution = makeWorkExecution();
    let providerCalled = 0;

    const providerRuntime: ProviderRuntimeService = {
      runTurn: () =>
        Effect.sync(() => {
          providerCalled += 1;
          return {
            attemptNo: 1,
            events: [
              {
                _tag: "TextDelta" as const,
                text: '{"assistantText":"done","toolInvocations":[]}',
              },
            ],
            retryDecisions: [],
          };
        }),
    };

    const sessions: SessionRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeSession())),
      listRecentEntries: () => Effect.succeed([]),
      listWorkActiveFrontier: () => Effect.succeed([]),
      supportsTypedTimeline: () => Effect.succeed(true),
      appendEntryIdempotent: () => Effect.succeed({ inserted: true } as never),
    } as never;

    const works: WorkRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeWork())),
    } as never;

    const workspaces: WorkspaceRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeWorkspace())),
    } as never;

    const outcome = await Effect.runPromise(
      runModelDecision(
        {
          input: {
            execution,
            agentExecutionState: makeAgentExecutionState(),
          },
          capability: CAPABILITY,
          currentControlBasis: () => Effect.succeed(CONTROL_BASIS),
          providerRuntime,
          tx: TX,
          sessions,
          works,
          workspaces,
          options: {},
          admitProviderTurn: () =>
            Effect.succeed({
              activity: {} as never,
              decision: "Continue" as const,
            }),
          completeProviderTurn: () => Effect.succeed("Continue" as const),
          failure: (cause) => cause as never,
          now: () => Effect.succeed(NOW),
        },
        0,
      ).pipe(Effect.provide(makeDecisionContextLayers())),
    );

    expect(providerCalled).toBe(1);
    expect(outcome._tag).toBe("Ready");
  });

  it("R3.4: resolves reasoningEffort from HumanMessageSubmitted and latest WorkSteered/WorkAmended and forwards into PrepareTurnInput", async () => {
    const makeJournal = (
      events: ReadonlyArray<DomainEvent<unknown>>,
    ): DomainEventJournalService => ({
      append: () => Effect.succeed(events[0] as DomainEvent<unknown>),
      appendReturningIds: () => Effect.succeed([]),
      readAfter: (_projectId, afterSequence) =>
        Effect.succeed(
          events.filter((event) => event.sequence > afterSequence),
        ),
      readAfterRaw: () => Effect.succeed([]),
      decodeRaw: () => Effect.die("unused"),
      lastSequence: () =>
        Effect.succeed(events.at(-1)?.sequence ?? (0 as EventSequence)),
    });

    const workEvents: DomainEvent<unknown>[] = [
      {
        eventId: "evt_01960000-0000-7000-8000-000000000101" as never,
        projectId: PROJECT_ID,
        sequence: 1 as EventSequence,
        eventType: "WorkSteered",
        eventVersion: 1,
        aggregateRef: WORK_ID,
        payload: {
          workId: WORK_ID,
          instruction: "be concise",
          reasoningEffort: "low",
        },
        actor: USER_ID as unknown as Actor,
        occurredAt: NOW,
      },
      {
        eventId: "evt_01960000-0000-7000-8000-000000000102" as never,
        projectId: PROJECT_ID,
        sequence: 2 as EventSequence,
        eventType: "WorkAmended",
        eventVersion: 1,
        aggregateRef: WORK_ID,
        payload: {
          workId: WORK_ID,
          goal: "think deeply",
          reasoningEffort: "xhigh",
        },
        actor: USER_ID as unknown as Actor,
        occurredAt: NOW,
      },
    ];

    const convEvents: DomainEvent<unknown>[] = [
      {
        eventId: "evt_01960000-0000-7000-8000-000000000103" as never,
        projectId: PROJECT_ID,
        sequence: 1 as EventSequence,
        eventType: "HumanMessageSubmitted",
        eventVersion: 1,
        aggregateRef: MESSAGE_ID,
        payload: {
          messageId: MESSAGE_ID,
          content: "explain",
          reasoningEffort: "high",
        },
        actor: USER_ID as unknown as Actor,
        occurredAt: NOW,
      },
    ];

    const resolvedWork = await Effect.runPromise(
      resolveExecutionReasoningEffort({
        execution: makeWorkExecution(),
        tx: TX,
        journal: makeJournal(workEvents),
      }),
    );
    expect(resolvedWork).toBe("xhigh");

    const resolvedConv = await Effect.runPromise(
      resolveExecutionReasoningEffort({
        execution: makeConversationExecution(),
        tx: TX,
        journal: makeJournal(convEvents),
      }),
    );
    expect(resolvedConv).toBe("high");

    let capturedReasoningEffort: unknown;
    const providerRuntime: ProviderRuntimeService = {
      runTurn: () =>
        Effect.succeed({
          attemptNo: 1,
          events: [
            {
              _tag: "TextDelta" as const,
              text: '{"assistantText":"ok","toolInvocations":[]}',
            },
          ],
          retryDecisions: [],
        }),
    };

    const sessions: SessionRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeSession())),
      listRecentEntries: () => Effect.succeed([]),
      listWorkActiveFrontier: () => Effect.succeed([]),
      supportsTypedTimeline: () => Effect.succeed(true),
      appendEntryIdempotent: () => Effect.succeed({ inserted: true } as never),
    } as never;

    await Effect.runPromise(
      runModelDecision(
        {
          input: {
            execution: makeWorkExecution(),
            agentExecutionState: makeAgentExecutionState(),
          },
          capability: CAPABILITY,
          currentControlBasis: () => Effect.succeed(CONTROL_BASIS),
          providerRuntime,
          tx: TX,
          sessions,
          works: {
            findById: () => Effect.succeed(Option.some(makeWork())),
          } as never,
          workspaces: {
            findById: () => Effect.succeed(Option.some(makeWorkspace())),
          } as never,
          options: {},
          admitProviderTurn: () =>
            Effect.succeed({
              activity: {} as never,
              decision: "Continue" as const,
            }),
          completeProviderTurn: () => Effect.succeed("Continue" as const),
          failure: (cause) => cause as never,
          now: () => Effect.succeed(NOW),
        },
        0,
      ).pipe(
        Effect.provide(
          makeDecisionContextLayers({
            journal: makeJournal(workEvents),
            onPrepareTurn: (prepareInput) => {
              capturedReasoningEffort = prepareInput.reasoningEffort;
            },
          }),
        ),
      ),
    );

    expect(capturedReasoningEffort).toBe("xhigh");
  });
});
