import {
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { executeAgentLoopActions } from "../src/agent-loop-actions.js";
import { makeControlToolRegistry } from "../src/control.js";
import { decodeControlInvocation } from "../src/control-decoder.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-012345678901");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-012345678902",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-012345678903");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-012345678904",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-012345678905");
const providerTurnId = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-012345678906",
);

describe("Wave 1A — Parallel read-only batching & ask_question control registry/decoder", () => {
  it("runs contiguous read-only executable invocations concurrently while keeping deterministic observation order", async () => {
    let activeCount = 0;
    let maxConcurrent = 0;
    const executedOrder: string[] = [];

    const outcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: {
          execution: {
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
            admittedAt: "2026-12-09T00:00:00.000Z",
            stopRequestedAt: null,
            state: { status: "Active", settlement: null },
          } as never,
          context: {} as never,
        },
        preparedTurn: {
          manifest: { providerTurnId, contextEpoch: 0, controlBasis: {} },
          toolRoutes: [
            { name: "read", route: "Executable" },
            { name: "grep", route: "Executable" },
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
              callRef: "c0",
              toolName: "read",
              argumentsJson: '{"target":{"mount":"workspace","path":"a.ts"}}',
            },
            {
              providerTurnId,
              outputPosition: 1,
              callRef: "c1",
              toolName: "grep",
              argumentsJson:
                '{"target":{"mount":"workspace","path":"."},"query":"foo"}',
            },
            {
              providerTurnId,
              outputPosition: 2,
              callRef: "c2",
              toolName: "read",
              argumentsJson: '{"target":{"mount":"workspace","path":"b.ts"}}',
            },
            {
              providerTurnId,
              outputPosition: 3,
              callRef: "c3",
              toolName: "edit",
              argumentsJson:
                '{"target":{"mount":"workspace","path":"a.ts"},"oldString":"x","newString":"y"}',
            },
          ],
        } as never,
        turn: 0,
        tx: {
          transact: <A, E, R>(eff: Effect.Effect<A, E, R>) => eff,
        } as never,
        sessions: {
          supportsTypedTimeline: () => Effect.succeed(false),
        } as never,
        controlRegistry: {
          classify: () => "NotControl",
          definitions: () => [],
          decode: () => Effect.die("unused"),
          handle: () => Effect.die("unused"),
        } as never,
        executableInvocationHandler: {
          handle: ({
            invocation,
          }: {
            readonly invocation: { readonly callRef: string };
          }) =>
            Effect.promise(async () => {
              activeCount += 1;
              maxConcurrent = Math.max(maxConcurrent, activeCount);
              const delayMs =
                invocation.callRef === "c0"
                  ? 40
                  : invocation.callRef === "c1"
                    ? 15
                    : invocation.callRef === "c2"
                      ? 5
                      : 5;
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              // Verify write tool ("c3") never overlaps with the read batch
              if (invocation.callRef === "c3") {
                expect(activeCount).toBe(1);
              }
              executedOrder.push(invocation.callRef);
              activeCount -= 1;
              return {
                source: "Tool" as const,
                status: "Succeeded" as const,
                disposition: "ModelUsable:Success",
                observation: {
                  text: `obs:${invocation.callRef}`,
                  truncated: false,
                },
              };
            }),
        } as never,
        currentControlBasis: () => Effect.succeed({} as never),
        admit: () => Effect.succeed("Continue"),
        failure: (cause: unknown) => cause as never,
        now: () => Effect.succeed("2026-12-09T00:00:01.000Z"),
      }),
    );

    expect(outcome._tag).toBe("Completed");
    if (outcome._tag !== "Completed") return;
    expect(maxConcurrent).toBeGreaterThanOrEqual(2);
    expect(outcome.observations.map((entry) => entry.observation.text)).toEqual(
      ["obs:c0", "obs:c1", "obs:c2", "obs:c3"],
    );
    expect(outcome.mutatingProgress).toBe(false);
    expect(executedOrder).toContain("c3");
    expect(executedOrder[3]).toBe("c3");
  });

  it("exposes ask_question in ControlToolRegistryLive when handler is provided and validates arguments", async () => {
    const registry = makeControlToolRegistry([
      {
        action: "AskQuestion",
        handle: () =>
          Effect.succeed({
            _tag: "Observation",
            source: "Runtime",
            observation: { text: '{"ok":true}', truncated: false },
          }),
      },
    ]);
    const visible = await Effect.runPromise(registry.visibleDefinitions());
    expect(visible.some((tool) => tool.name === "ask_question")).toBe(true);

    const decoded = await Effect.runPromise(
      decodeControlInvocation({
        providerTurnId,
        outputPosition: 0,
        callRef: "call_ask_1",
        toolName: "ask_question",
        argumentsJson: JSON.stringify({
          questions: [
            {
              id: "db_choice",
              question: "Which database should we target?",
              multiSelect: false,
              options: [
                { label: "SQLite", recommended: true },
                { label: "PostgreSQL", description: "Managed RDS" },
              ],
            },
          ],
        }),
      }),
    );
    expect(decoded.action._tag).toBe("AskQuestion");

    const invalid = await Effect.runPromise(
      Effect.flip(
        decodeControlInvocation({
          providerTurnId,
          outputPosition: 0,
          callRef: "call_ask_bad",
          toolName: "ask_question",
          argumentsJson: JSON.stringify({
            questions: [
              {
                id: "only_one",
                question: "Too few options?",
                options: [{ label: "OnlyOne" }],
              },
            ],
          }),
        }),
      ),
    );
    expect(invalid._tag).toBe("InvalidControlArguments");
  });
});
