import {
  type AgentAction,
  ControlActionAuthorizer,
} from "@arbor/agent-runtime";
import { CommandHandlerRegistry } from "@arbor/application";
import {
  type CommandId,
  type Execution,
  ExecutionId,
  ProjectId,
  parse,
  providerTurnInferenceId,
  SessionId,
  ToolInvocationId,
  WorkId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  CommandStore,
  ControlApprovalStore,
  InboxProjectionStore,
  type LocalPlan,
  PermissionGrantRepository,
  TransactionPort,
  TransactionScope,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import {
  deriveCurrentWork,
  deriveWorkDetail,
  deriveWorkspaceDetail,
} from "@arbor/projection-runtime";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { ControlActionAuthorizerLive } from "../src/runtime/control-action-authorizer.js";
import {
  intrinsicControlActions,
  mutatingControlActionsBlockedInPlan,
  stableIdOfAction,
} from "../src/runtime/control-action-authorizer-policy.js";
import { spawnAgentHandler } from "../src/runtime/control-actions/spawn-agent.js";
import { makeExecutableToolHandler } from "../src/runtime/executable-tool-handler.js";
import { makeSpawnReadOnlySubagentHandler } from "../src/runtime/legacy-directive-handlers.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789d1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789d1");
const parentExecutionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
const parentSessionId = parse(SessionId)(
  "ses_018f2b3c-4d5e-7abc-8def-0123456789d1",
);

const workspaceFixture: Workspace = {
  workspaceId,
  projectId,
  parentWorkspaceId: null,
  name: "root",
  lifecycle: "Active",
  currentWorkId: workId,
  responsibilityRevision: 0 as never,
  responsibilityDefinition: {
    purpose: "root",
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
} as unknown as Workspace;

const parentExecution: Execution = {
  executionId: parentExecutionId,
  projectId,
  workspaceId,
  sessionId: parentSessionId,
  admittedAt: "2026-12-09T00:00:00Z",
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
  binding: {
    _tag: "WorkspaceExecution",
    workspaceId,
    episode: {
      _tag: "WorkEpisode",
      workId,
      targetWorkRevision: parse(WorkRevision)(1),
    },
  },
};

const systemTx = {
  transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
    Effect.provideService(body, TransactionScope, {
      session: { id: "wave2b-tx" },
    }),
};

describe("Wave 2B: spawn_agent execution, Plan authorization, read-only defense, and work_plans projection", () => {
  it("authorizes SpawnReadOnlySubagent (including in Plan mode) while blocking mutating controls in Plan mode", async () => {
    const action: AgentAction = {
      _tag: "SpawnReadOnlySubagent",
      mission: "Check test coverage",
      constraints: [],
    };
    expect(stableIdOfAction(action)).toBe("core.control.spawn-agent");
    expect(intrinsicControlActions.has("SpawnReadOnlySubagent")).toBe(true);
    expect(
      mutatingControlActionsBlockedInPlan.has("SpawnReadOnlySubagent"),
    ).toBe(false);

    const authLayer = Layer.provide(
      ControlActionAuthorizerLive,
      Layer.mergeAll(
        Layer.succeed(CommandHandlerRegistry, {
          lookup: () => Option.none(),
        } as never),
        Layer.succeed(Clock, {
          now: () => Effect.succeed("2026-12-09T00:00:00Z"),
        } as never),
        Layer.succeed(TransactionPort, systemTx as never),
        Layer.succeed(WorkspaceRepository, {
          findById: () => Effect.succeed(Option.some(workspaceFixture)),
        } as never),
        Layer.succeed(PermissionGrantRepository, {
          activeGrants: () => Effect.succeed([]),
        } as never),
        Layer.succeed(ControlApprovalStore, {
          findById: () => Effect.succeed(Option.none()),
        } as never),
        Layer.succeed(CommandStore, {
          findResolution: () => Effect.succeed(Option.none()),
        } as never),
        Layer.succeed(InboxProjectionStore, {} as never),
        Layer.succeed(WorkspacePermissionStore, {
          listModesByProject: () =>
            Effect.succeed([
              {
                projectId,
                workspaceId,
                mode: "Plan" as const,
                humanLocked: true,
                revision: 1,
                updatedAt: "2026-12-09T00:00:00Z",
                updatedBy: "user:local" as never,
                reason: null,
              },
            ]),
        } as never),
      ),
    );

    const controlBasis = {
      projectPolicyRevision: 0,
      workspacePolicyRevision: 0,
      responsibilityRevision: 0,
      resourceBoundaryRevision: 0,
      workRevision: 1,
      authorizationDigest: "auth_0",
      environmentRevision: "env_0",
    };
    const spawnAuth = await Effect.runPromise(
      Effect.gen(function* () {
        const authorizer = yield* ControlActionAuthorizer;
        return yield* authorizer.authorize({
          execution: parentExecution,
          invocation: {
            callRef: "call_1",
            toolName: "spawn_agent",
            argumentsJson: "{}",
            providerTurnId: providerTurnInferenceId(parentExecutionId, 0),
            outputPosition: 0,
          },
          action,
          controlBasis: controlBasis as never,
          context: {
            _tag: "System",
            principal: "system:test" as never,
            causationRef: "t",
          },
        });
      }).pipe(Effect.provide(authLayer)),
    );
    expect(spawnAuth._tag).toBe("Authorized");

    const claimAuth = await Effect.runPromise(
      Effect.gen(function* () {
        const authorizer = yield* ControlActionAuthorizer;
        return yield* authorizer.authorize({
          execution: parentExecution,
          invocation: {
            callRef: "call_2",
            toolName: "claim_completion",
            argumentsJson: "{}",
            providerTurnId: providerTurnInferenceId(parentExecutionId, 0),
            outputPosition: 1,
          },
          action: { _tag: "ClaimCompletion", claim: "done" },
          controlBasis: controlBasis as never,
          context: {
            _tag: "System",
            principal: "system:test" as never,
            causationRef: "t",
          },
        });
      }).pipe(Effect.provide(authLayer)),
    );
    expect(claimAuth._tag).toBe("Denied");
  });

  it("executes spawned ReadOnlySubagent, isolates unique IDs, returns structured findings, and rejects nested spawns", async () => {
    const admitted: Array<{
      executionId: string;
      sessionId: string;
      mission: string;
    }> = [];
    const consumedInboxKeys: string[] = [];
    const handler = spawnAgentHandler({
      gateway: {
        execute: (cmd: { commandId: CommandId; payload: unknown }) =>
          Effect.sync(() => {
            const p = cmd.payload as {
              executionId: string;
              sessionId: string;
              mission: string;
            };
            admitted.push(p);
            return {
              commandId: cmd.commandId,
              resolution: { _tag: "Committed" as const },
            };
          }),
      } as never,
      clock: { now: () => Effect.succeed("2026-12-09T00:00:00Z") } as never,
      tx: systemTx as never,
      workspaces: {
        findById: () => Effect.succeed(Option.some(workspaceFixture)),
      } as never,
      sessions: {
        listEntries: (sid) =>
          Effect.succeed([
            {
              sessionId: sid,
              sequence: 1,
              entryKind: "ModelOutput" as const,
              payload: {
                _tag: "AssistantMessage",
                text: `Findings for ${sid}: zero security issues found.`,
              },
              createdAt: "2026-12-09T00:00:01Z",
            },
          ]),
        listRecentEntries: (sid) =>
          Effect.succeed([
            {
              sessionId: sid,
              sequence: 1,
              entryKind: "ModelOutput" as const,
              payload: {
                _tag: "AssistantMessage",
                text: `Findings for ${sid}: zero security issues found.`,
              },
              createdAt: "2026-12-09T00:00:01Z",
            },
          ]),
      },
      runSubagentExecution: (executionId) =>
        Effect.succeed({
          _tag: "Completed" as const,
          result: { _tag: "SubagentCompleted" as const, executionId },
        }),
      inbox: {
        admitUpsert: () => Effect.void,
        markConsumed: (_wsId, entryKey) =>
          Effect.sync(() => {
            consumedInboxKeys.push(entryKey);
          }),
      },
    });

    const invoke = (mission: string, exec = parentExecution) =>
      Effect.runPromise(
        handler.handle({
          execution: exec,
          invocation: {
            callRef: "call_spawn",
            toolName: "spawn_agent",
            argumentsJson: JSON.stringify({ mission }),
            providerTurnId: providerTurnInferenceId(exec.executionId, 0),
            outputPosition: 0,
          },
          action: {
            _tag: "SpawnReadOnlySubagent",
            mission,
            constraints: ["strictly read-only"],
          },
          context: {
            _tag: "ExecutionOrigin",
            principal: "system:test" as never,
            executionId: exec.executionId,
            fencingGeneration: 1 as never,
            workerId: "w1",
            workerIncarnationId: "wi1",
          },
        }),
      );

    const first = await invoke("Inspect module A");
    const second = await invoke("Inspect module B");
    expect(first._tag).toBe("Observation");
    expect(second._tag).toBe("Observation");
    expect(admitted).toHaveLength(2);
    expect(admitted[0]?.executionId).not.toBe(admitted[1]?.executionId);
    expect(admitted[0]?.sessionId).not.toBe(admitted[1]?.sessionId);
    expect(admitted[0]?.mission).toContain("strictly read-only");
    if (first._tag === "Observation") {
      const parsed = JSON.parse(first.observation.text) as {
        readonly ok: boolean;
        readonly status: string;
        readonly output: string;
        readonly executionId: string;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.status).toBe("Completed");
      expect(parsed.executionId).toBe(admitted[0]?.executionId);
      expect(parsed.output).toContain("zero security issues found.");
      // Synchronous spawn_agent pre-consumes specialist settlement keys so no redundant phantom wake fires
      expect(
        consumedInboxKeys.some(
          (k) =>
            k.startsWith(`spc:${parsed.executionId}:`) ||
            k.startsWith(`sub:${parsed.executionId}:`),
        ),
      ).toBe(true);
    }

    // Legacy directive handler also mints distinct executionIds on repeat calls.
    const legacyIds: string[] = [];
    const legacyHandler = makeSpawnReadOnlySubagentHandler({
      tx: systemTx as never,
      workspaces: {
        findById: () => Effect.succeed(Option.some(workspaceFixture)),
      } as never,
      clock: { now: () => Effect.succeed("2026-12-09T00:00:00Z") } as never,
      gateway: {
        execute: (cmd: { commandId: CommandId; payload: unknown }) =>
          Effect.sync(() => {
            legacyIds.push(
              (cmd.payload as { executionId: string }).executionId,
            );
            return {
              commandId: cmd.commandId,
              resolution: { _tag: "Committed" as const },
            };
          }),
      } as never,
    } as never);
    for (const mission of ["Scan 1", "Scan 2"]) {
      await Effect.runPromise(
        legacyHandler.handle({
          directive: {
            _tag: "SpawnReadOnlySubagent",
            spec: { mission, mountAccess: "ReadOnly" },
          },
          execution: parentExecution,
          context: {
            _tag: "System",
            principal: "system:test" as never,
            causationRef: "test",
          },
        }),
      );
    }
    expect(legacyIds).toHaveLength(2);
    expect(legacyIds[0]).not.toBe(legacyIds[1]);

    // Nested spawn_agent inside a subagent rejects cleanly.
    const nestedErr = await invoke("Nested scan", {
      ...parentExecution,
      binding: {
        _tag: "ExecutionBoundAgentBinding",
        parentExecutionId,
        mission: "outer scan",
      },
    }).catch((err: unknown) => err);
    expect(nestedErr).toMatchObject({
      _tag: "AgentActionRejected",
      code: "action/not-applicable",
    });
  });

  it("enforces defense-in-depth read-only tool guard on ReadOnlySubagent inside makeExecutableToolHandler", async () => {
    const execHandler = makeExecutableToolHandler(
      {
        invoke: () => Effect.die("should not reach ToolRuntimePort for write"),
      } as never,
      { now: () => Effect.succeed("2026-12-09T00:00:00Z") } as never,
      {
        visibleRefs: () =>
          Effect.succeed([{ name: "write", version: "1", hash: "write-h" }]),
        resolveForModel: () =>
          Effect.succeed({
            name: "write",
            description: "write",
            schemaJson: "{}",
            version: "1",
            hash: "write-h",
            capabilityMetadata: ["fs:write"],
            sideEffectSemantics: "Idempotent",
          }),
      } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      () => Effect.succeed(Option.none()),
    );

    const subagentExec: Execution = {
      ...parentExecution,
      executionId: parse(ExecutionId)(
        "exe_018f2b3c-4d5e-7abc-8def-0123456789d9",
      ),
      binding: {
        _tag: "ExecutionBoundAgentBinding",
        parentExecutionId,
        mission: "read-only audit",
      },
    };
    const rejected = await Effect.runPromise(
      execHandler
        .handle({
          execution: subagentExec,
          invocation: {
            invocationId: parse(ToolInvocationId)(
              "tin_018f2b3c-4d5e-7abc-8def-0123456789d9",
            ),
            callRef: "call_write_1",
            toolName: "write",
            argumentsJson: JSON.stringify({ path: "README.md", content: "x" }),
          },
          action: {
            _tag: "InvokeTool",
            toolName: "write",
            argumentsJson: "{}",
          },
          controlBasis: {} as never,
          context: {
            _tag: "ExecutionOrigin",
            principal: "system:test" as never,
            executionId: subagentExec.executionId,
            fencingGeneration: 1 as never,
            workerId: "w1",
            workerIncarnationId: "wi1",
          },
        } as never)
        .pipe(Effect.flip),
    );
    expect(rejected).toMatchObject({
      _tag: "AgentActionRejected",
      code: "action/tool-unavailable",
    });
  });

  it("projects matching-revision work_plans onto current-work, work-detail, and workspace-detail and omits stale revisions", async () => {
    const work = {
      workId,
      projectId,
      workspaceId,
      objective: "Ship Wave 2B",
      why: "Feature parity",
      completionExpectation: "All checks green",
      constraints: [],
      verificationMission: {
        goal: "verify",
        criteria: [],
        riskRequirements: [],
      },
      lifecycle: "Open" as const,
      revision: parse(WorkRevision)(2),
    };
    const matchingPlan: LocalPlan = {
      workId,
      targetWorkRevision: parse(WorkRevision)(2),
      revision: 3,
      updatedAt: "2026-12-09T02:00:00Z",
      items: [
        { itemId: "1", text: "Step 1", status: "Completed" },
        { itemId: "2", text: "Step 2", status: "InProgress" },
      ],
    };
    const stalePlan: LocalPlan = {
      ...matchingPlan,
      targetWorkRevision: parse(WorkRevision)(1),
    };

    const currentMatched = await Effect.runPromise(
      deriveCurrentWork(workspaceId, {
        findWorkspace: () => Effect.succeed(Option.some(workspaceFixture)),
        findWork: () => Effect.succeed(Option.some(work as never)),
        findActiveMainExecution: () => Effect.succeed(Option.none()),
        findWorkPlan: () => Effect.succeed(Option.some(matchingPlan)),
      }),
    );
    expect(currentMatched?.plan).toEqual(matchingPlan);

    const detailMatched = await Effect.runPromise(
      deriveWorkDetail(
        { projectId, workspaceId, workId },
        {
          findWork: () => Effect.succeed(Option.some(work as never)),
          findAcceptanceByWorkRevision: () => Effect.succeed(Option.none()),
          findVerification: () => Effect.succeed(Option.none()),
          findWorkPlan: () => Effect.succeed(Option.some(matchingPlan)),
        },
      ),
    );
    expect(detailMatched.plan).toEqual(matchingPlan);

    const workspaceMatched = await Effect.runPromise(
      deriveWorkspaceDetail(workspaceId, {
        findWorkspace: () => Effect.succeed(Option.some(workspaceFixture)),
        findWork: () => Effect.succeed(Option.some(work as never)),
        listWorksByWorkspace: () => Effect.succeed([work as never]),
        findActiveMainExecution: () => Effect.succeed(Option.none()),
        listDependenciesByWorkspace: () => Effect.succeed([]),
        listUnconsumedInbox: () => Effect.succeed([]),
        listVerificationsByWork: () => Effect.succeed([]),
        listEvidenceByVerification: () => Effect.succeed([]),
        findAcceptanceByWorkRevision: () => Effect.succeed(Option.none()),
        journalLastSequence: () => Effect.succeed(0),
        readEventsAfter: () => Effect.succeed([]),
        proposalOriginWorkspace: () => Effect.succeed(Option.none()),
        findWorkPlan: () => Effect.succeed(Option.some(matchingPlan)),
      }),
    );
    expect(workspaceMatched.currentWork?.plan).toEqual(matchingPlan);

    const currentStale = await Effect.runPromise(
      deriveCurrentWork(workspaceId, {
        findWorkspace: () => Effect.succeed(Option.some(workspaceFixture)),
        findWork: () => Effect.succeed(Option.some(work as never)),
        findActiveMainExecution: () => Effect.succeed(Option.none()),
        findWorkPlan: () => Effect.succeed(Option.some(stalePlan)),
      }),
    );
    expect(currentStale?.plan).toBeUndefined();
  });
});
