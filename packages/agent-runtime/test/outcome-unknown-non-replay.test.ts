import { Principal, parse } from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { executeAgentLoopActions } from "../src/agent-loop-actions.js";
import { fixtureExecutionProviderTurnId } from "./fixtures/provider-turn.js";

const executionId = "exe_018f2b3c-4d5e-7abc-8def-0123456789f5";
const projectId = "prj_018f2b3c-4d5e-7abc-8def-0123456789f5";
const sessionId = "ses_outcome_unknown_non_replay";
const workspaceId = "ws_outcome_unknown_non_replay";
const workId = "wrk_018f2b3c-4d5e-7abc-8def-0123456789f5";
const providerTurnId = fixtureExecutionProviderTurnId(executionId);

describe("agent-runtime OutcomeUnknown non-replay guard", () => {
  it("escalates and settles OutcomeUnknown executable actions without replaying them", async () => {
    const actions: Array<Record<string, unknown>> = [];
    const escalations: Array<ReadonlyArray<string>> = [];
    let executableHandleCalls = 0;
    let step = {
      identity: { executionId, logicalStepNo: 0, repairAttempt: 0 },
      providerTurnId,
      state: "ActionsInProgress",
      nextActionIndex: 0,
      settlement: undefined as unknown,
      revision: 0,
      updatedAt: "2026-11-29T00:00:00.000Z",
    };

    const result = await Effect.runPromise(
      executeAgentLoopActions({
        input: {
          execution: {
            executionId,
            projectId,
            workspaceId,
            sessionId,
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId,
              episode: {
                _tag: "WorkEpisode",
                workId,
                targetWorkRevision: 1,
              },
            },
            admittedAt: "2026-11-29T00:00:00.000Z",
            stopRequestedAt: null,
            state: { status: "Active", settlement: null },
          } as never,
          context: {
            principal: parse(Principal)("worker:non-replay"),
          } as never,
        },
        preparedTurn: {
          manifest: { providerTurnId, contextEpoch: 0, controlBasis: {} },
          toolRoutes: [{ name: "shell", route: "Executable" }],
        } as never,
        decodedOutput: {
          text: "",
          finishReason: "ToolCalls",
          toolInvocations: [
            {
              providerTurnId,
              outputPosition: 0,
              callRef: "call_shell_timeout",
              toolName: "shell",
              argumentsJson: JSON.stringify({
                command: "git push origin main",
                cwd: { mount: "workspace", path: "." },
              }),
            },
          ],
        } as never,
        turn: 0,
        currentLoopStep: step as never,
        loopSteps: {
          listActions: () => Effect.sync(() => actions),
          createAction: (action: Record<string, unknown>) =>
            Effect.sync(() => {
              actions.push(action);
              return action;
            }),
          transitionAction: (transitionInput: {
            readonly actionIndex: number;
            readonly next: Record<string, unknown>;
          }) =>
            Effect.sync(() => {
              actions[transitionInput.actionIndex] = transitionInput.next;
              return transitionInput.next;
            }),
          transition: (transitionInput: { readonly next: typeof step }) =>
            Effect.sync(() => {
              step = transitionInput.next;
              return transitionInput.next;
            }),
        } as never,
        loopStepFence: {
          executionId,
          workerId: "worker_non_replay",
          workerIncarnationId: "inc_non_replay",
          fencingGeneration: 1,
        } as never,
        tx: {
          transact: <A, E, R>(
            body: Effect.Effect<A, E, R | TransactionScope>,
          ) =>
            Effect.provideService(body, TransactionScope, {
              session: { id: "agent-non-replay" },
            }),
        } as never,
        sessions: {
          supportsTypedTimeline: () => Effect.succeed(false),
          appendEntryIdempotent: () => Effect.void,
          appendItemIdempotent: () => Effect.void,
          appendMessage: () => Effect.void,
        } as never,
        controlRegistry: {
          classify: () => "Executable",
          definitions: () => [],
        } as never,
        executableInvocationHandler: {
          handle: () => {
            executableHandleCalls += 1;
            return Effect.succeed({
              _tag: "Settle" as const,
              settlement: {
                _tag: "OutcomeUnknown" as const,
                reconciliation: {
                  invocationRefs: ["tin_018f2b3c-4d5e-7abc-8def-0123456789f5"],
                },
              },
            });
          },
        } as never,
        recordReconciliationEscalation: (escInput: {
          readonly invocationRefs: ReadonlyArray<string>;
        }) =>
          Effect.sync(() => {
            escalations.push(escInput.invocationRefs);
          }),
        currentControlBasis: () => Effect.succeed({} as never),
        admit: () => Effect.succeed("Continue"),
        failure: (cause: unknown) => cause as never,
        now: () => Effect.succeed("2026-11-29T00:00:01.000Z"),
      } as never),
    );

    expect(executableHandleCalls).toBe(1);
    expect(escalations).toEqual([["tin_018f2b3c-4d5e-7abc-8def-0123456789f5"]]);
    expect(result).toMatchObject({
      _tag: "Settle",
      settlement: {
        _tag: "OutcomeUnknown",
        reconciliation: {
          invocationRefs: ["tin_018f2b3c-4d5e-7abc-8def-0123456789f5"],
        },
      },
    });
    expect(actions[0]).toMatchObject({
      state: "ReconciliationPending",
    });
  });
});
