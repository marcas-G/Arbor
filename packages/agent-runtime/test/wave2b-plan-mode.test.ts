import {
  type Execution,
  ExecutionId,
  ProjectId,
  parse,
  providerTurnInferenceId,
  SessionId,
  WorkId,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import type { ToolInvocation } from "@arbor/model-context";
import {
  LocalPlanStore,
  ToolCatalogPort,
  TransactionPort,
  type TransactionScope,
  WorkspaceKnowledgePort,
  WorkspacePermissionStore,
  WorkspacePlacementPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { completeAgentLoopStep } from "../src/agent-loop-step-completion.js";
import { controlToolDefinitions } from "../src/control-catalog.js";
import { decodeControlInvocation } from "../src/control-decoder.js";
import { loadDecisionWorkspaceContext } from "../src/decision/context/workspace.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789b1");
const rootWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789b1",
);
const childWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789b2",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789b1");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789b1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789b1");

const makeWorkspace = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
): Workspace =>
  ({
    workspaceId,
    projectId,
    parentWorkspaceId,
    name: parentWorkspaceId === null ? "root" : "child",
    lifecycle: "Active",
    currentWorkId: null,
    responsibilityRevision: 0 as never,
    responsibilityDefinition: {
      purpose: "test",
      ownedResponsibilities: [],
      obligations: [],
      includes: [],
      excludes: [],
      interfaces: [],
    },
    resourceBoundaryRevision: 0 as never,
    resourceBoundary: {
      basisResponsibilityRevision: 0 as never,
      addresses: [],
    },
    workspacePolicyRevision: 0 as never,
    workspacePolicy: {},
  }) as unknown as Workspace;

describe("Wave 2B: spawn_agent decoding, Plan mode resolution, and step completion", () => {
  it("exposes spawn_agent in controlToolDefinitions and decodes mission, agentProfile, and constraints", async () => {
    const def = controlToolDefinitions().find(
      (tool) => tool.name === "spawn_agent",
    );
    expect(def?.stableId).toBe("core.control.spawn-agent");

    const invocation: ToolInvocation = {
      providerTurnId: providerTurnInferenceId(executionId, 0),
      outputPosition: 0,
      callRef: "call_spawn_1",
      toolName: "spawn_agent",
      argumentsJson: JSON.stringify({
        mission: "Inspect auth middleware",
        agentProfile: "reviewer",
        constraints: ["read-only", "focus on src/auth"],
      }),
    };
    const decoded = await Effect.runPromise(
      decodeControlInvocation(invocation),
    );
    expect(decoded.action).toEqual({
      _tag: "SpawnReadOnlySubagent",
      mission: "Inspect auth middleware",
      agentProfile: "reviewer",
      constraints: ["read-only", "focus on src/auth"],
    });
  });

  it("resolves effective Plan mode (including inherited from parent) in loadDecisionWorkspaceContext", async () => {
    const workspacesMap = new Map<WorkspaceId, Workspace>([
      [rootWorkspaceId, makeWorkspace(rootWorkspaceId, null)],
      [childWorkspaceId, makeWorkspace(childWorkspaceId, rootWorkspaceId)],
    ]);
    const execution: Execution = {
      executionId,
      projectId,
      workspaceId: childWorkspaceId,
      sessionId,
      admittedAt: "2026-12-09T00:00:00Z",
      stopRequestedAt: null,
      state: { status: "Active", settlement: null },
      binding: {
        _tag: "WorkspaceExecution",
        workspaceId: childWorkspaceId,
        focus: { _tag: "Coordination" },
      },
    };
    const env = Layer.mergeAll(
      Layer.succeed(WorkspaceKnowledgePort, {
        load: () =>
          Effect.succeed({
            entries: [],
            fingerprint: "k_0",
          }),
      } as never),
      Layer.succeed(WorkspacePlacementPort, {} as never),
      Layer.succeed(LocalPlanStore, {
        findByWork: () => Effect.succeed(Option.none()),
        save: () => Effect.void,
      }),
      Layer.succeed(WorkspacePermissionStore, {
        listModesByProject: () =>
          Effect.succeed([
            {
              projectId,
              workspaceId: rootWorkspaceId,
              mode: "Plan" as const,
              humanLocked: true,
              revision: 1,
              updatedAt: "2026-12-09T00:00:00Z",
              updatedBy: "user:local" as never,
              reason: "plan first",
            },
            {
              projectId,
              workspaceId: childWorkspaceId,
              mode: "Bypass" as const,
              humanLocked: false,
              revision: 1,
              updatedAt: "2026-12-09T00:00:00Z",
              updatedBy: "user:local" as never,
              reason: null,
            },
          ]),
      } as never),
    );
    const result = await Effect.runPromise(
      loadDecisionWorkspaceContext(
        {
          input: { execution, agentExecutionState: {} as never },
          tx: {
            transact: <A, E, R>(
              body: Effect.Effect<A, E, R | TransactionScope>,
            ) => body.pipe(Effect.provideService(TransactionPort, {} as never)),
          } as never,
          workspaces: {
            findById: (id: WorkspaceId) =>
              Effect.succeed(
                workspacesMap.has(id)
                  ? Option.some(workspacesMap.get(id) as Workspace)
                  : Option.none(),
              ),
          } as never,
          works: {
            findById: () => Effect.succeed(Option.none()),
          } as never,
        },
        false,
      ).pipe(Effect.provide(env)),
    );
    expect(result.effectivePermissionMode).toBe("Plan");
  });

  it("settles ExecutionBoundSpecialist text-only completion with SubagentCompleted and Plan WorkEpisode with Yielded(Manual)", async () => {
    const appended: Array<{ entryKind: string; payload: unknown }> = [];
    const sessions = {
      appendEntry: (
        _sid: SessionId,
        entry: { entryKind: string; payload: unknown },
      ) => {
        appended.push(entry);
        return Effect.succeed({ sequence: appended.length });
      },
    } as never;
    const tx = {
      transact: <A, E>(eff: Effect.Effect<A, E, unknown>) => eff,
    } as never;
    const baseContext = {
      _tag: "System" as const,
      principal: "system:test" as never,
      causationRef: "test",
    };

    const subagentSettlement = await Effect.runPromise(
      completeAgentLoopStep({
        input: {
          execution: {
            executionId,
            projectId,
            workspaceId: rootWorkspaceId,
            sessionId,
            admittedAt: "2026-12-09T00:00:00Z",
            stopRequestedAt: null,
            state: { status: "Active", settlement: null },
            binding: {
              _tag: "ExecutionBoundAgentBinding",
              parentExecutionId: executionId,
              mission: "inspect codebase",
            },
          },
          context: baseContext,
        },
        decodedOutput: {
          text: "Found auth middleware in src/auth.ts.",
          finishReason: "Stop",
          toolInvocations: [],
        },
        observations: [],
        conversation: false,
        turnPurpose: "ExecutionBoundSpecialist",
        turn: 0,
        tx,
        sessions,
        now: () => Effect.succeed("2026-12-09T00:00:01Z"),
      }),
    );
    expect(subagentSettlement).toEqual({
      _tag: "Settle",
      settlement: {
        _tag: "Completed",
        result: { _tag: "SubagentCompleted", executionId },
      },
    });

    appended.length = 0;
    const planSettlement = await Effect.runPromise(
      completeAgentLoopStep({
        input: {
          execution: {
            executionId,
            projectId,
            workspaceId: rootWorkspaceId,
            sessionId,
            admittedAt: "2026-12-09T00:00:00Z",
            stopRequestedAt: null,
            state: { status: "Active", settlement: null },
            binding: {
              _tag: "WorkspaceExecution",
              workspaceId: rootWorkspaceId,
              episode: {
                _tag: "WorkEpisode",
                workId,
                targetWorkRevision: 0 as never,
              },
            },
          },
          context: baseContext,
        },
        decodedOutput: {
          text: "Plan prepared: step 1 inspect, step 2 edit.",
          finishReason: "Stop",
          toolInvocations: [],
        },
        observations: [],
        conversation: false,
        effectivePermissionMode: "Plan",
        turnPurpose: "WorkspaceWork",
        turn: 0,
        tx,
        sessions,
        now: () => Effect.succeed("2026-12-09T00:00:02Z"),
      }),
    );
    expect(planSettlement).toEqual({
      _tag: "Settle",
      settlement: {
        _tag: "Completed",
        result: {
          _tag: "Yielded",
          reason:
            "Plan ready for review (Workspace is in Plan mode; approve to switch to Ask/Bypass and execute)",
          waitSpec: {
            mode: "Any",
            conditions: [{ _tag: "Manual" }],
          },
        },
      },
    });
    expect(appended).toHaveLength(0);
    // Keep unused import ToolCatalogPort referenced cleanly if needed
    expect(ToolCatalogPort).toBeDefined();
  });
});
