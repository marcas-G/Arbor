import {
  type Execution,
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import type { PreparedModelTurn } from "@arbor/model-context";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { executeAgentLoopActions } from "../src/agent-loop-actions.js";
import { MAX_TURNS, runtimeSafetyFragment } from "../src/agent-loop-policy.js";
import { makeControlToolRegistry } from "../src/control.js";
import { WAIT_SCHEMA } from "../src/control-catalog-schemas.js";
import { GENERIC_INSTRUCTION_ASSETS } from "../src/prompt-assets.js";
import { loadRolePromptProgramFragments } from "../src/prompt-programs.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000001");
const workspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000001",
);
const workId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000001");
const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000001",
);
const sessionId = parse(SessionId)("ses_01950000-0000-7000-8000-000000000001");
const providerTurnId = parse(ProviderTurnId)(
  "ptn_01950000-0000-7000-8000-000000000001",
);

const makeWorkExecution = (): Execution =>
  ({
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
    state: { status: "Running" },
    stopRequestedAt: null,
  }) as unknown as Execution;

const makePreparedTurn = (): PreparedModelTurn =>
  ({
    manifest: {
      providerTurnId,
      contextEpoch: 0,
      controlBasis: {
        workspaceRevision: 1,
        workRevision: 1,
        inboxSequence: 0,
        policyRevision: 1,
      },
    },
    toolRoutes: [
      { name: "edit", route: "Executable" },
      { name: "claim_completion", route: "Control" },
    ],
  }) as unknown as PreparedModelTurn;

describe("harness loop & prompt regressions (S-07, 3.1, S-06)", () => {
  it("S-07: blocks claim_completion in the same turn when an earlier executable action failed", async () => {
    let claimHandled = false;
    const controlRegistry = makeControlToolRegistry([
      {
        action: "ClaimCompletion",
        handle: () => {
          claimHandled = true;
          return Effect.succeed({
            _tag: "Settle" as const,
            settlement: {
              _tag: "CompletionClaimed" as const,
              claim: { summary: "claimed", evidenceRefs: [] },
            } as never,
          });
        },
      },
    ]);

    const outcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: {
          execution: makeWorkExecution(),
          context: {
            _tag: "SystemOrigin",
            principal: "runtime:system",
          } as never,
        } as never,
        preparedTurn: makePreparedTurn(),
        decodedOutput: {
          directives: [],
          toolInvocations: [
            {
              toolName: "edit",
              callRef: "call_1",
              argumentsJson: '{"path":"a.ts"}',
              providerTurnId,
              outputPosition: 0,
            },
            {
              toolName: "claim_completion",
              callRef: "call_2",
              argumentsJson: '{"claim":"all done"}',
              providerTurnId,
              outputPosition: 1,
            },
          ],
        } as never,
        turn: 0,
        controlRegistry,
        executableInvocationHandler: {
          handle: () =>
            Effect.succeed({
              _tag: "Observation" as const,
              source: "Tool" as const,
              status: "Failed" as const,
              observation: { text: "oldString not found", truncated: false },
            }),
        },
        tx: { transact: (eff: unknown) => eff } as never,
        sessions: { append: () => Effect.void } as never,
        currentControlBasis: () =>
          Effect.succeed({
            workspaceRevision: 1,
            workRevision: 1,
            inboxSequence: 0,
            policyRevision: 1,
          } as never),
        admit: () => Effect.succeed("Continue" as const),
        failure: (cause) => ({ _tag: "ExecutionDriverError", cause }) as never,
        now: () => Effect.succeed("2026-12-02T00:00:00.000Z" as never),
      }),
    );

    expect(claimHandled).toBe(false);
    expect(outcome._tag).toBe("Completed");
    if (outcome._tag === "Completed") {
      expect(outcome.observations.length).toBe(2);
      expect(outcome.observations[1]?.observation.text).toContain(
        "prior_action_failed_in_turn",
      );
    }
  });

  it("3.1: converts UnknownTool into a recoverable ToolResult error instead of killing the Execution", async () => {
    const controlRegistry = makeControlToolRegistry([]);
    const outcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: {
          execution: makeWorkExecution(),
          context: {
            _tag: "SystemOrigin",
            principal: "runtime:system",
          } as never,
        } as never,
        preparedTurn: makePreparedTurn(),
        decodedOutput: {
          directives: [],
          toolInvocations: [
            {
              toolName: "bash",
              callRef: "call_unknown",
              argumentsJson: '{"cmd":"ls"}',
              providerTurnId,
              outputPosition: 0,
            },
          ],
        } as never,
        turn: 0,
        controlRegistry,
        tx: { transact: (eff: unknown) => eff } as never,
        sessions: { append: () => Effect.void } as never,
        currentControlBasis: () =>
          Effect.succeed({
            workspaceRevision: 1,
            workRevision: 1,
            inboxSequence: 0,
            policyRevision: 1,
          } as never),
        admit: () => Effect.succeed("Continue" as const),
        failure: (cause) => ({ _tag: "ExecutionDriverError", cause }) as never,
        now: () => Effect.succeed("2026-12-02T00:00:00.000Z" as never),
      }),
    );

    expect(outcome._tag).toBe("Completed");
    if (outcome._tag === "Completed") {
      expect(outcome.observations.length).toBe(1);
      const parsed = JSON.parse(
        outcome.observations[0]?.observation.text ?? "{}",
      );
      expect(parsed.code).toBe("unknown_tool");
      expect(parsed.toolName).toBe("bash");
      expect(parsed.availableTools).toEqual(["edit", "claim_completion"]);
    }
  });

  it("3.1: wires GENERIC_INSTRUCTION_ASSETS.runtimeSafety into A0 runtimeSafetyFragment", () => {
    expect(runtimeSafetyFragment.authorityRole).toBe("A0");
    expect(runtimeSafetyFragment.contentRef).toBe(
      GENERIC_INSTRUCTION_ASSETS.runtimeSafety.contentRef,
    );
    expect(runtimeSafetyFragment.contentRef).not.toBe("runtime safety");
    expect(MAX_TURNS).toBe(48);
  });

  it("3.1: loads verified role-specific Markdown prompt programs as Stable cacheable fragments", () => {
    const verifier = loadRolePromptProgramFragments("Verifier");
    expect(verifier.fragments.length).toBe(1);
    expect(verifier.fragments[0]?.cacheClass).toBe("Stable");
    expect(verifier.fragments[0]?.authorityRole).toBe("A4");
    const verifierContent = verifier.contents.get(
      verifier.fragments[0]?.contentRef ?? "",
    );
    expect(verifierContent).toContain("Verifier judges; the Producer fixes");

    const rootConv = loadRolePromptProgramFragments("RootConversation");
    expect(rootConv.fragments.length).toBe(2);
    expect(rootConv.fragments.every((f) => f.cacheClass === "Stable")).toBe(
      true,
    );
  });

  it("S-06: WAIT_SCHEMA has no top-level oneOf and uses flat optional properties", () => {
    const schema = JSON.parse(WAIT_SCHEMA) as Record<string, unknown>;
    expect(schema.type).toBe("object");
    expect(schema.oneOf).toBeUndefined();
    expect(schema.anyOf).toBeUndefined();
    expect(schema.allOf).toBeUndefined();
    const waitSpec = (schema.properties as Record<string, unknown>)
      .waitSpec as Record<string, unknown>;
    const conditions = (waitSpec.properties as Record<string, unknown>)
      .conditions as Record<string, unknown>;
    const items = conditions.items as Record<string, unknown>;
    expect(items.oneOf).toBeUndefined();
    expect(items.type).toBe("object");
  });
});
