import {
  Actor,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  ToolInvocationId,
  WorkspaceId,
  type WorkspacePermissionModeRecord,
  type WorkspacePermissionRule,
} from "@arbor/domain";
import {
  Clock,
  ProjectEnvironmentPort,
  ResourceAdmission,
  SandboxPort,
  type ToolDefinition,
  ToolDefinitionStore,
  type ToolExecutionContext,
  type ToolIntent,
  type ToolInvocationIntent,
  type ToolInvocationRecord,
  type ToolInvocationSettlement,
  ToolInvocationStore,
  type ToolInvocationStoreService,
  ToolRuntimePort,
  TransactionPort,
  TransactionScope,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  classifyShellCommand,
  type ToolExecutor,
  ToolRuntimeLive,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789d1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789d1");
const principal = parse(Principal)("worker:wave6b-test");
const actor = parse(Actor)("worker:wave6b-test");

const mcpToolDefinition: ToolDefinition = {
  name: "mcp__github__create_issue",
  version: "1",
  hash: "mcp-gh-issue-v1",
  description: "Create a GitHub issue via MCP",
  inputSchemaJson: JSON.stringify({ type: "object" }),
  resultSchemaJson: JSON.stringify({ type: "object" }),
  capabilityMetadata: ["mcp:write"],
  sideEffectSemantics: "Reconcilable",
  source: "Project",
};

const buildLayer = (input: {
  readonly mode: WorkspacePermissionModeRecord["mode"];
  readonly rules: ReadonlyArray<WorkspacePermissionRule>;
  readonly onExecuteMcp: () => void;
}) => {
  const recorded = new Map<ToolInvocationId, ToolInvocationRecord>();
  const toOption = <T>(v: T | undefined): Option.Option<T> =>
    v === undefined ? Option.none() : Option.some(v);

  const mcpExecutor: ToolExecutor = {
    name: mcpToolDefinition.name,
    write: true,
    requiresApproval: () => true,
    execute: () => {
      input.onExecuteMcp();
      return Effect.succeed({
        settlement: { _tag: "Success" as const },
        observation: { text: "created issue #42", truncated: false },
        resultRef: null,
      });
    },
  };

  const deps = Layer.mergeAll(
    Layer.succeed(ToolDefinitionStore, {
      definition: (name) =>
        Effect.succeed(
          name === mcpToolDefinition.name
            ? Option.some(mcpToolDefinition)
            : Option.none(),
        ),
      all: () => Effect.succeed([mcpToolDefinition]),
    }),
    Layer.succeed(ProjectEnvironmentPort, {
      resolve: (_pid, addresses) =>
        Effect.succeed({
          regions: addresses.map((address) => ({
            resourceSpaceId: "filesystem",
            normalizedRegion: address,
          })),
          observedEnvironmentRevision: "env-6b",
        }),
    }),
    Layer.succeed(ResourceAdmission, {
      admit: () => Effect.succeed({ _tag: "Admitted" as const }),
    }),
    Layer.succeed(SandboxPort, {
      open: () =>
        Effect.succeed({
          handleId: "sb_6b",
          rootPath: "/repo",
          writableRegions: [],
        }),
      close: () => Effect.void,
    }),
    Layer.succeed(TransactionPort, {
      transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
        Effect.provideService(body, TransactionScope, {
          session: { id: "tx-wave6b" },
        }),
    }),
    Layer.succeed(WorkspaceRepository, {
      findById: (id: WorkspaceId) =>
        Effect.succeed(
          id === workspaceId
            ? Option.some({
                workspaceId,
                projectId,
                parentWorkspaceId: null,
                resourceBoundaryRevision: 0,
                resourceBoundary: {
                  addresses: [{ _tag: "FileTree", path: "/repo" }],
                },
              })
            : Option.none(),
        ),
    } as never),
    Layer.succeed(WorkspacePermissionStore, {
      getMode: () =>
        Effect.succeed(
          Option.some({
            workspaceId,
            projectId,
            mode: input.mode,
            humanLocked: false,
            revision: 1,
            updatedAt: "2026-12-09T00:00:00.000Z",
            updatedBy: principal,
            reason: null,
          }),
        ),
      listModesByProject: () =>
        Effect.succeed([
          {
            workspaceId,
            projectId,
            mode: input.mode,
            humanLocked: false,
            revision: 1,
            updatedAt: "2026-12-09T00:00:00.000Z",
            updatedBy: principal,
            reason: null,
          },
        ]),
      setMode: () => Effect.succeed(Option.none()),
      listRules: () => Effect.succeed(input.rules),
      findRuleById: () => Effect.succeed(Option.none()),
      putRule: (rule) => Effect.succeed(rule),
      revokeRule: () => Effect.succeed(Option.none()),
    }),
    Layer.succeed(ToolInvocationStore, {
      findById: (id: ToolInvocationId) =>
        Effect.succeed(toOption(recorded.get(id))),
      findUnsettled: () => Effect.succeed([]),
      recordIntent: (record: ToolInvocationIntent) => {
        recorded.set(record.invocationId, {
          ...record,
          effectAdmissionState: "NotAdmitted",
          settledAt: null,
          settlement: null,
          resultRef: null,
        });
        return Effect.succeed("Recorded" as const);
      },
      recordNoEffectDenial: (
        record: ToolInvocationIntent,
        reasonCode: import("@arbor/domain").NoEffectDenialCode,
        settledAt: string,
      ) => {
        const denied: ToolInvocationRecord = {
          ...record,
          effectAdmissionState: "NotAdmitted",
          settledAt,
          settlement: { _tag: "Denied", reasonCode },
          resultRef: null,
        };
        recorded.set(record.invocationId, denied);
        return Effect.succeed(denied);
      },
      recordNoEffectInterruption: () => Effect.succeed(true),
      admitEffect: () => Effect.succeed({ _tag: "Admitted" as const }),
      settle: (
        id: ToolInvocationId,
        settlement: ToolInvocationSettlement,
        resultRef: string | null,
        settledAt: string,
      ) => {
        const cur = recorded.get(id);
        if (cur !== undefined) {
          recorded.set(id, { ...cur, settlement, resultRef, settledAt });
        }
        return Effect.succeed(true);
      },
      consumeApproval: () => Effect.succeed(true),
      findApproval: () => Effect.succeed(Option.none()),
    } as unknown as ToolInvocationStoreService),
    Layer.succeed(Clock, {
      now: () => Effect.succeed("2026-12-09T00:00:00.000Z"),
    }),
  );

  return Layer.provide(ToolRuntimeLive([mcpExecutor]), deps);
};

const mcpIntent = (idSuffix: string): ToolIntent => ({
  invocationId: parse(ToolInvocationId)(
    `tin_018f2b3c-4d5e-7abc-8def-012345678${idSuffix}`,
  ),
  callRef: `call_${idSuffix}`,
  toolName: mcpToolDefinition.name,
  toolVersion: mcpToolDefinition.version,
  argumentsJson: JSON.stringify({ title: "Fix CI" }),
  approvalId: null,
});

const context: ToolExecutionContext = {
  authenticatedPrincipal: principal,
  actor,
  projectId,
  workspaceId,
  executionId,
  sessionId,
  controlBasisDigest: "digest-wave6b",
  executionFence: {
    executionId,
    workerId: "worker:wave6b-test",
    workerIncarnationId: "inc:wave6b-test",
    fencingGeneration: 0 as never,
  },
  requestedAt: "2026-12-09T00:00:00.000Z",
  authority: {
    principal,
    workspaceId,
    executionId,
    toolName: mcpToolDefinition.name,
    toolVersion: mcpToolDefinition.version,
    sourceRevision: "fixture-authority-revision",
    resourceSpaceIds: ["filesystem"],
    allowedCapabilities: ["mcp:write"],
    controlBasisDigest: "digest-wave6b",
    expiresAt: "2999-01-01T00:00:00.000Z",
    delegationDepth: 0,
  },
};

describe("Wave 6B shell prefix rules & persistent MCP tool rules", () => {
  it("allows matching shell prefix patterns in classifyShellCommand under Ask", () => {
    const allowed = classifyShellCommand("git push origin feat/wave6b", {
      mode: "Ask",
      rememberedPatterns: ["git push *"],
    });
    expect(allowed.decision).toBe("Allow");

    const blocked = classifyShellCommand("npm publish --tag latest", {
      mode: "Ask",
      rememberedPatterns: ["git push *"],
    });
    expect(blocked.decision).toBe("RequireApproval");
  });

  it("auto-allows remembered mcp__* tools in Ask mode without skipping Plan denial", async () => {
    let executed = 0;
    const rule: WorkspacePermissionRule = {
      ruleId: "wpr_mcp_1",
      workspaceId,
      projectId,
      toolName: mcpToolDefinition.name,
      commandPattern: null,
      createdAt: "2026-12-09T00:00:00.000Z",
      createdBy: principal,
      revokedAt: null,
      revokedBy: null,
    };

    const allowedObs = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* ToolRuntimePort;
        return yield* runtime.invoke(mcpIntent("101"), context);
      }).pipe(
        Effect.provide(
          buildLayer({
            mode: "Ask",
            rules: [rule],
            onExecuteMcp: () => {
              executed += 1;
            },
          }),
        ),
      ),
    );
    expect(allowedObs._tag).toBe("Success");
    expect(executed).toBe(1);

    const requiresApprovalObs = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* ToolRuntimePort;
        return yield* runtime.invoke(mcpIntent("102"), context);
      }).pipe(
        Effect.provide(
          buildLayer({
            mode: "Ask",
            rules: [],
            onExecuteMcp: () => {
              executed += 1;
            },
          }),
        ),
      ),
    );
    expect(requiresApprovalObs._tag).toBe("ApprovalRequired");

    const planDeniedObs = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* ToolRuntimePort;
        return yield* runtime.invoke(mcpIntent("103"), context);
      }).pipe(
        Effect.provide(
          buildLayer({
            mode: "Plan",
            rules: [rule],
            onExecuteMcp: () => {
              executed += 1;
            },
          }),
        ),
      ),
    );
    expect(planDeniedObs._tag).toBe("Denied");
  });
});
