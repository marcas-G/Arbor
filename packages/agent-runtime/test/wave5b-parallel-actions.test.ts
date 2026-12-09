import { TransactionScope } from "@arbor/ports";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { executeAgentLoopActions } from "../src/agent-loop-actions.js";
import { fixtureExecutionProviderTurnId } from "./fixtures/provider-turn.js";

const executionId = "exe_00000000-0000-7000-8000-0000000005b1";
const projectId = "prj_00000000-0000-7000-8000-0000000005b1";
const sessionId = "ses_wave5b_parallel";
const workspaceId = "ws_wave5b_parallel";
const workId = "wrk_00000000-0000-7000-8000-0000000005b1";
const providerTurnId = fixtureExecutionProviderTurnId(executionId);

const makeStepHarness = () => {
  const state = {
    step: {
      identity: { executionId, logicalStepNo: 0, repairAttempt: 0 },
      providerTurnId,
      state: "ActionsInProgress" as const,
      nextActionIndex: 0,
      revision: 0,
      updatedAt: "2026-10-12T00:00:00.000Z",
    },
    actions: [] as Array<Record<string, unknown>>,
    items: [] as Array<Record<string, unknown>>,
  };

  const loopSteps = {
    listActions: () => Effect.sync(() => state.actions),
    createAction: (action: Record<string, unknown>) =>
      Effect.sync(() => {
        state.actions.push(action);
        return action;
      }),
    transitionAction: (input: {
      readonly actionIndex: number;
      readonly next: Record<string, unknown>;
    }) =>
      Effect.sync(() => {
        state.actions[input.actionIndex] = input.next;
        return input.next;
      }),
    transition: (input: { readonly next: typeof state.step }) =>
      Effect.sync(() => {
        state.step = input.next;
        return input.next;
      }),
  };

  const sessions = {
    supportsTypedTimeline: () => Effect.succeed(true),
    appendItemIdempotent: (_id: string, input: { readonly item: unknown }) =>
      Effect.sync(() => {
        state.items.push(input.item as Record<string, unknown>);
      }),
  };

  const tx = {
    transact: (body: Effect.Effect<unknown, unknown, TransactionScope>) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          Effect.provideService(body, TransactionScope, {
            session: { id: "wave5b-parallel-tx" },
          }),
        );
        if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
        return exit.value;
      }),
  };

  return { state, loopSteps, sessions, tx };
};

const baseExecution = {
  executionId,
  projectId,
  sessionId,
  workspaceId,
  binding: {
    _tag: "WorkspaceExecution",
    workspaceId,
    episode: {
      _tag: "WorkEpisode",
      workId,
      targetWorkRevision: 0,
    },
  },
  admittedAt: "2026-10-12T00:00:00.000Z",
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
};

describe("Wave 5B — parallel read-only executable batching & concurrent spawn_agent fan-out", () => {
  it("executes contiguous read-only executable tools concurrently and commits in strict actionIndex order", async () => {
    const harness = makeStepHarness();
    let currentInFlight = 0;
    let maxInFlight = 0;
    const delaysByCall = new Map([
      ["call_0", 40],
      ["call_1", 10],
      ["call_2", 25],
    ]);

    const outcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: { execution: baseExecution as never, context: {} as never },
        preparedTurn: {
          manifest: { providerTurnId, contextEpoch: 0, controlBasis: {} },
          toolRoutes: [
            { name: "read", route: "Executable" },
            { name: "grep", route: "Executable" },
            { name: "glob", route: "Executable" },
          ],
        } as never,
        decodedOutput: {
          text: "",
          finishReason: "ToolCalls",
          toolInvocations: [
            {
              providerTurnId,
              outputPosition: 0,
              callRef: "call_0",
              toolName: "read",
              argumentsJson: '{"target":{"mount":"workspace","path":"a.ts"}}',
            },
            {
              providerTurnId,
              outputPosition: 1,
              callRef: "call_1",
              toolName: "grep",
              argumentsJson:
                '{"target":{"mount":"workspace","path":"."},"query":"x"}',
            },
            {
              providerTurnId,
              outputPosition: 2,
              callRef: "call_2",
              toolName: "glob",
              argumentsJson:
                '{"target":{"mount":"workspace","path":"."},"pattern":"*.ts"}',
            },
          ],
        } as never,
        turn: 0,
        currentLoopStep: harness.state.step as never,
        loopSteps: harness.loopSteps as never,
        loopStepFence: {
          executionId,
          workerId: "w",
          workerIncarnationId: "i",
          fencingGeneration: 0,
        } as never,
        tx: harness.tx as never,
        sessions: harness.sessions as never,
        controlRegistry: {
          classify: () => "NotControl",
          definitions: () => [],
          decode: () => Effect.die("unused"),
          handle: () => Effect.die("unused"),
        } as never,
        executableInvocationHandler: {
          handle: (req: {
            readonly invocation: {
              readonly callRef: string;
              readonly toolName: string;
            };
          }) =>
            Effect.promise(async () => {
              currentInFlight += 1;
              maxInFlight = Math.max(maxInFlight, currentInFlight);
              await new Promise((resolve) =>
                setTimeout(
                  resolve,
                  delaysByCall.get(req.invocation.callRef) ?? 10,
                ),
              );
              currentInFlight -= 1;
              return {
                _tag: "Observation" as const,
                source: "Tool" as const,
                observation: {
                  text: `result:${req.invocation.callRef}`,
                  truncated: false,
                },
                status: "Succeeded" as const,
              };
            }),
        } as never,
        currentControlBasis: () => Effect.succeed({} as never),
        admit: () => Effect.succeed("Continue"),
        failure: (cause: unknown) => cause as never,
        now: () => Effect.succeed("2026-10-12T00:00:01.000Z"),
      } as never),
    );

    expect(outcome._tag).toBe("Completed");
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(harness.state.items.map((item) => item.callRef)).toEqual([
      "call_0",
      "call_1",
      "call_2",
    ]);
    expect(harness.state.step.nextActionIndex).toBe(3);
  });

  it("treats mutating tools like edit as strict barriers between parallel read-only batches", async () => {
    const harness = makeStepHarness();
    let inFlight = 0;
    const events: string[] = [];

    const outcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: { execution: baseExecution as never, context: {} as never },
        preparedTurn: {
          manifest: { providerTurnId, contextEpoch: 0, controlBasis: {} },
          toolRoutes: [
            { name: "read", route: "Executable" },
            { name: "edit", route: "Executable" },
          ],
        } as never,
        decodedOutput: {
          text: "",
          finishReason: "ToolCalls",
          toolInvocations: [
            {
              providerTurnId,
              outputPosition: 0,
              callRef: "r0",
              toolName: "read",
              argumentsJson: '{"path":"r0"}',
            },
            {
              providerTurnId,
              outputPosition: 1,
              callRef: "r1",
              toolName: "read",
              argumentsJson: '{"path":"r1"}',
            },
            {
              providerTurnId,
              outputPosition: 2,
              callRef: "w2",
              toolName: "edit",
              argumentsJson: "{}",
            },
            {
              providerTurnId,
              outputPosition: 3,
              callRef: "r3",
              toolName: "read",
              argumentsJson: '{"path":"r3"}',
            },
            {
              providerTurnId,
              outputPosition: 4,
              callRef: "r4",
              toolName: "read",
              argumentsJson: '{"path":"r4"}',
            },
          ],
        } as never,
        turn: 0,
        currentLoopStep: harness.state.step as never,
        loopSteps: harness.loopSteps as never,
        loopStepFence: {
          executionId,
          workerId: "w",
          workerIncarnationId: "i",
          fencingGeneration: 0,
        } as never,
        tx: harness.tx as never,
        sessions: harness.sessions as never,
        controlRegistry: {
          classify: () => "NotControl",
          definitions: () => [],
          decode: () => Effect.die("unused"),
          handle: () => Effect.die("unused"),
        } as never,
        executableInvocationHandler: {
          handle: (req: {
            readonly invocation: { readonly callRef: string };
          }) =>
            Effect.promise(async () => {
              inFlight += 1;
              events.push(
                `start:${req.invocation.callRef}:inFlight=${inFlight}`,
              );
              await new Promise((resolve) => setTimeout(resolve, 20));
              events.push(`end:${req.invocation.callRef}`);
              inFlight -= 1;
              return {
                _tag: "Observation" as const,
                source: "Tool" as const,
                observation: { text: req.invocation.callRef, truncated: false },
                status: "Succeeded" as const,
              };
            }),
        } as never,
        currentControlBasis: () => Effect.succeed({} as never),
        admit: () => Effect.succeed("Continue"),
        failure: (cause: unknown) => cause as never,
        now: () => Effect.succeed("2026-10-12T00:00:01.000Z"),
      } as never),
    );

    expect(outcome._tag).toBe("Completed");
    expect(events).toContain("start:w2:inFlight=1");
    expect(events.indexOf("start:w2:inFlight=1")).toBeGreaterThan(
      events.indexOf("end:r0"),
    );
    expect(events.indexOf("start:w2:inFlight=1")).toBeGreaterThan(
      events.indexOf("end:r1"),
    );
    expect(
      events.indexOf("start:r3:inFlight=1") >= 0 ||
        events.indexOf("start:r3:inFlight=2") >= 0,
    ).toBe(true);
    expect(events.indexOf("end:w2")).toBeLessThan(
      events.findIndex((e) => e.startsWith("start:r3")),
    );
    expect(harness.state.items.map((item) => item.callRef)).toEqual([
      "r0",
      "r1",
      "w2",
      "r3",
      "r4",
    ]);
  });

  it("fans out contiguous spawn_agent calls concurrently and disables batching when qualificationProbe is set", async () => {
    const parallelHarness = makeStepHarness();
    let inFlight = 0;
    let maxParallel = 0;

    const makeSpawnConfig = (
      harness: ReturnType<typeof makeStepHarness>,
      withProbe: boolean,
    ) => ({
      input: { execution: baseExecution as never, context: {} as never },
      preparedTurn: {
        manifest: { providerTurnId, contextEpoch: 0, controlBasis: {} },
        toolRoutes: [{ name: "spawn_agent", route: "Control" }],
      } as never,
      decodedOutput: {
        text: "",
        finishReason: "ToolCalls",
        toolInvocations: [
          {
            providerTurnId,
            outputPosition: 0,
            callRef: "sp0",
            toolName: "spawn_agent",
            argumentsJson: '{"mission":"m0"}',
          },
          {
            providerTurnId,
            outputPosition: 1,
            callRef: "sp1",
            toolName: "spawn_agent",
            argumentsJson: '{"mission":"m1"}',
          },
          {
            providerTurnId,
            outputPosition: 2,
            callRef: "sp2",
            toolName: "spawn_agent",
            argumentsJson: '{"mission":"m2"}',
          },
        ],
      } as never,
      turn: 0,
      currentLoopStep: harness.state.step as never,
      loopSteps: harness.loopSteps as never,
      loopStepFence: {
        executionId,
        workerId: "w",
        workerIncarnationId: "i",
        fencingGeneration: 0,
      } as never,
      tx: harness.tx as never,
      sessions: harness.sessions as never,
      controlRegistry: {
        classify: () => "Control",
        definitions: () => [],
        decode: (inv: { readonly argumentsJson: string }) =>
          Effect.succeed({
            action: {
              _tag: "SpawnReadOnlySubagent",
              mission: JSON.parse(inv.argumentsJson).mission,
              constraints: [],
            },
          }),
        handle: (req: { readonly invocation: { readonly callRef: string } }) =>
          Effect.promise(async () => {
            inFlight += 1;
            maxParallel = Math.max(maxParallel, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 25));
            inFlight -= 1;
            return {
              _tag: "Observation" as const,
              source: "Runtime" as const,
              observation: {
                text: `spawn:${req.invocation.callRef}`,
                truncated: false,
              },
            };
          }),
      } as never,
      currentControlBasis: () => Effect.succeed({} as never),
      admit: () => Effect.succeed("Continue"),
      failure: (cause: unknown) => cause as never,
      now: () => Effect.succeed("2026-10-12T00:00:01.000Z"),
      ...(withProbe ? { qualificationProbe: async () => undefined } : {}),
    });

    const resParallel = await Effect.runPromise(
      executeAgentLoopActions(makeSpawnConfig(parallelHarness, false) as never),
    );
    expect(resParallel._tag).toBe("Completed");
    expect(maxParallel).toBeGreaterThanOrEqual(2);
    expect(parallelHarness.state.items.map((item) => item.callRef)).toEqual([
      "sp0",
      "sp1",
      "sp2",
    ]);

    inFlight = 0;
    maxParallel = 0;
    const probeHarness = makeStepHarness();
    const resProbe = await Effect.runPromise(
      executeAgentLoopActions(makeSpawnConfig(probeHarness, true) as never),
    );
    expect(resProbe._tag).toBe("Completed");
    expect(maxParallel).toBe(1);
  });
});
