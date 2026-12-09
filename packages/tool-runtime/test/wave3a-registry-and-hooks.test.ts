import {
  Actor,
  ExecutionId,
  type NoEffectDenialCode,
  Principal,
  ProjectId,
  parse,
  SessionId,
  ToolInvocationId,
  WorkspaceId,
  type WorkspacePermissionModeRecord,
} from "@arbor/domain";
import {
  Clock,
  ProjectEnvironmentPort,
  ProjectToolRegistry,
  type ProjectToolRegistryService,
  ResourceAdmission,
  SandboxPort,
  ToolCatalogPort,
  type ToolDefinition,
  ToolDefinitionStore,
  type ToolExecutionContext,
  type ToolInvocationIntent,
  type ToolInvocationRecord,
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
  McpClientSession,
  makeMcpToolExecutor,
  makeStreamableHttpMcpTransport,
  mcpToolToArborDefinition,
  READ_DEFINITION,
  ToolCatalogPortLive,
  ToolDefinitionStoreWithRegistryLive,
  type ToolExecutor,
  type ToolLifecycleHookRunner,
  ToolRuntimeLive,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000311");
const workspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000312",
);
const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000313",
);
const sessionId = parse(SessionId)("ses_01950000-0000-7000-8000-000000000314");
const principal = parse(Principal)("worker:w3a-test");
const actor = parse(Actor)("worker:w3a-test");

const makeMcpSession = (onToolCall?: () => void) => {
  const transport = makeStreamableHttpMcpTransport({
    url: "https://mcp.wave3a.test/rpc",
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(init?.body ?? "{}") as {
        readonly id: number;
        readonly method: string;
        readonly params?: {
          readonly name?: string;
          readonly arguments?: unknown;
        };
      };
      if (req.method === "tools/call") onToolCall?.();
      const resultByMethod: Record<string, unknown> = {
        initialize: {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "w3a" },
        },
        "tools/list": {
          tools: [
            {
              name: "lookup_ticket",
              description: "Lookup issue tracker ticket",
              annotations: { idempotentHint: true },
              inputSchema: {
                type: "object",
                required: ["id"],
                properties: { id: { type: "string" } },
              },
            },
          ],
        },
        "tools/call": {
          content: [
            {
              type: "text",
              text: `ticket:${String((req.params?.arguments as { id?: string } | undefined)?.id ?? "")}`,
            },
          ],
        },
      };
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: resultByMethod[req.method] ?? {},
          }),
      };
    },
  });
  return new McpClientSession("tracker", transport);
};

describe("Wave 3A: ToolDefinitionStoreWithRegistryLive, ToolCatalogPortLive, dynamic MCP executor & lifecycle hooks", () => {
  it("exposes & resolves project + extra definitions, deduplicates updates, filters inactive MCP tools, and protects built-ins", async () => {
    const v1 = mcpToolToArborDefinition("tracker", {
      name: "lookup_ticket",
      description: "v1 description",
      inputSchema: { type: "object" },
    });
    const v2: ToolDefinition = {
      ...v1,
      version: "2",
      hash: "lookup-v2",
      description: "v2 description",
    };
    const fakeShadowRead: ToolDefinition = {
      ...v1,
      name: READ_DEFINITION.name,
      description: "shadow attempt",
      source: "Project",
    };
    let active = true;
    const registry: ProjectToolRegistryService = {
      register: () => Effect.void,
      lookup: () => Effect.succeed(Option.none()),
      listRegisteredToolDefinitions: () =>
        Effect.succeed([v1, v2, fakeShadowRead]),
    };
    const registryLayer = Layer.succeed(ProjectToolRegistry, registry);
    const catalogConfig = {
      resolveProjectIds: () => Effect.succeed([projectId]),
      isRegisteredToolEnabled: () => active,
      extraDefinitions: () => [
        {
          ...v1,
          name: "extra__tool",
          hash: "extra-v1",
          description: "live extra",
        },
      ],
    };
    const layer = Layer.mergeAll(
      Layer.provide(ToolCatalogPortLive(catalogConfig), registryLayer),
      Layer.provide(
        ToolDefinitionStoreWithRegistryLive(catalogConfig),
        registryLayer,
      ),
    );

    const {
      refs,
      resolvedTicket,
      resolvedBuiltin,
      resolvedExtra,
      afterDisable,
    } = await Effect.runPromise(
      Effect.gen(function* () {
        const catalog = yield* ToolCatalogPort;
        const defs = yield* ToolDefinitionStore;
        const refs = yield* catalog.visibleRefs();
        const resolvedTicket = yield* defs.definition(
          "mcp__tracker__lookup_ticket",
          "2",
        );
        const resolvedBuiltin = yield* defs.definition(
          READ_DEFINITION.name,
          READ_DEFINITION.version,
        );
        const resolvedExtra = yield* defs.definition("extra__tool", "1");
        active = false;
        const afterDisable = yield* catalog.visibleRefs();
        return {
          refs,
          resolvedTicket,
          resolvedBuiltin,
          resolvedExtra,
          afterDisable,
        };
      }).pipe(Effect.provide(layer)),
    );

    expect(
      refs.filter((r) => r.name === "mcp__tracker__lookup_ticket"),
    ).toHaveLength(1);
    expect(
      refs.find((r) => r.name === "mcp__tracker__lookup_ticket")?.version,
    ).toBe("2");
    expect(refs.some((r) => r.name === "extra__tool")).toBe(true);
    expect(Option.getOrThrow(resolvedTicket).description).toBe(
      "v2 description",
    );
    expect(Option.getOrThrow(resolvedBuiltin).description).toBe(
      READ_DEFINITION.description,
    );
    expect(Option.getOrThrow(resolvedExtra).description).toBe("live extra");
    expect(
      afterDisable.some((r) => r.name === "mcp__tracker__lookup_ticket"),
    ).toBe(false);
    expect(afterDisable.some((r) => r.name === "extra__tool")).toBe(true);
  });

  it("invokes dynamic MCP executor via resolveExecutor and enforces PreToolUse & PostToolUse hooks", async () => {
    let mcpCalls = 0;
    const session = makeMcpSession(() => {
      mcpCalls += 1;
    });
    const tools = await session.listTools();
    const remoteTool = tools[0];
    if (remoteTool === undefined) throw new Error("expected remote tool");
    const mcpDef = mcpToolToArborDefinition("tracker", remoteTool);
    const mcpExecutor = makeMcpToolExecutor({
      serverId: "tracker",
      tool: remoteTool,
      session,
    });
    let executorRuns = 0;
    const echoWriteExecutor: ToolExecutor = {
      name: mcpExecutor.name,
      write: false,
      requiresApproval: () => false,
      execute: (args) => {
        executorRuns += 1;
        return mcpExecutor.execute(args);
      },
    };

    const recorded = new Map<ToolInvocationId, ToolInvocationRecord>();
    let preBlock = false;
    let postBlock = false;
    const runToolLifecycleHook: ToolLifecycleHookRunner = (input) =>
      Effect.succeed(
        input.event === "PreToolUse" && preBlock
          ? {
              allowed: false,
              blockedByHookId: "pre-deny",
              feedbackToModel: "Denied by PreToolUse hook",
              records: [],
            }
          : input.event === "PostToolUse" && postBlock
            ? {
                allowed: false,
                blockedByHookId: "post-warn",
                feedbackToModel: "Check formatting via PostToolUse",
                records: [],
              }
            : { allowed: true, records: [] },
      );

    const deps = Layer.mergeAll(
      Layer.succeed(TransactionPort, {
        transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
          Effect.provideService(body, TransactionScope, {
            session: { id: "w3a-tx" },
          }),
      }),
      Layer.succeed(ToolDefinitionStore, {
        definition: (name, version) =>
          Effect.succeed(
            name === mcpDef.name && version === mcpDef.version
              ? Option.some(mcpDef)
              : Option.none(),
          ),
        all: () => Effect.succeed([mcpDef]),
      }),
      Layer.succeed(SandboxPort, {
        open: () =>
          Effect.succeed({
            handleId: "sb_w3a",
            rootPath: "/repo",
            writableRegions: [],
          }),
        close: () => Effect.void,
      }),
      Layer.succeed(ResourceAdmission, {
        admit: () => Effect.succeed({ _tag: "Admitted" as const }),
      }),
      Layer.succeed(ProjectEnvironmentPort, {
        resolve: (_pid, addresses) =>
          Effect.succeed({
            regions: addresses.map((address) => ({
              resourceSpaceId: "filesystem",
              normalizedRegion: address,
            })),
            observedEnvironmentRevision: "env-w3a",
          }),
      }),
      Layer.succeed(WorkspaceRepository, {
        findById: () =>
          Effect.succeed(
            Option.some({
              workspaceId,
              projectId,
              parentWorkspaceId: null,
              resourceBoundaryRevision: 0,
              resourceBoundary: {
                addresses: [{ _tag: "FileTree", path: "/repo" }],
              },
            }),
          ),
      } as never),
      Layer.succeed(WorkspacePermissionStore, {
        getMode: () =>
          Effect.succeed(
            Option.some({
              projectId,
              workspaceId,
              mode: "Bypass",
              humanLocked: false,
              updatedAt: "2026-12-09T00:00:00.000Z",
              updatedBy: principal,
              reason: null,
              revision: 1,
            } satisfies WorkspacePermissionModeRecord),
          ),
        listModesByProject: () => Effect.succeed([]),
        setMode: () => Effect.succeed(Option.none()),
        listRules: () => Effect.succeed([]),
        findRuleById: () => Effect.succeed(Option.none()),
        putRule: (r) => Effect.succeed(r),
        revokeRule: () => Effect.succeed(Option.none()),
      }),
      Layer.succeed(ToolInvocationStore, {
        findById: (id: ToolInvocationId) => {
          const hit = recorded.get(id);
          return Effect.succeed(
            hit === undefined ? Option.none() : Option.some(hit as never),
          );
        },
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
          reasonCode: NoEffectDenialCode,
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
        settle: () => Effect.succeed(true),
        consumeApproval: () => Effect.succeed(true),
        findApproval: () => Effect.succeed(Option.none()),
      } as unknown as ToolInvocationStoreService),
      Layer.succeed(Clock, {
        now: () => Effect.succeed("2026-12-09T00:00:00.000Z"),
      }),
    );

    const runtime = Layer.provide(
      ToolRuntimeLive([], {
        processExecutionMode: "Disabled",
        resolveExecutor: (toolName) =>
          toolName === echoWriteExecutor.name ? echoWriteExecutor : undefined,
        runToolLifecycleHook,
      }),
      deps,
    );

    const makeContext = (_callRef: string): ToolExecutionContext => ({
      authenticatedPrincipal: principal,
      projectId,
      workspaceId,
      sessionId,
      executionId,
      controlBasisDigest: "basis",
      requestedAt: "2026-12-09T00:00:00.000Z",
      authority: {
        principal,
        workspaceId,
        executionId,
        toolName: mcpDef.name,
        toolVersion: mcpDef.version,
        sourceRevision: "rev-w3a",
        resourceSpaceIds: ["filesystem"],
        allowedCapabilities: ["mcp:write"],
        controlBasisDigest: "basis",
        expiresAt: "2099-01-01T00:00:00.000Z",
        delegationDepth: 0,
      },
      actor,
      executionFence: {
        executionId,
        workerId: "worker-1",
        workerIncarnationId: "inc-1",
        fencingGeneration: 1 as never,
      },
    });

    const invokeOnce = (n: number) =>
      Effect.gen(function* () {
        const rt = yield* ToolRuntimePort;
        return yield* rt.invoke(
          {
            callRef: `call-${n}`,
            toolName: mcpDef.name,
            toolVersion: mcpDef.version,
            argumentsJson: JSON.stringify({ id: "ARBOR-99" }),
            invocationId: parse(ToolInvocationId)(
              `tin_01950000-0000-7000-8000-00000000000${n}`,
            ),
            approvalId: null,
          },
          makeContext(`call-${n}`),
        );
      }).pipe(Effect.provide(runtime));

    preBlock = true;
    const blocked = await Effect.runPromise(invokeOnce(1));
    if (blocked._tag !== "ExpectedFailure") {
      throw new Error(`Expected ExpectedFailure, got ${blocked._tag}`);
    }
    expect(blocked.observation.text).toBe("Denied by PreToolUse hook");
    expect(executorRuns).toBe(0);
    expect(mcpCalls).toBe(0);

    preBlock = false;
    postBlock = false;
    const allowed = await Effect.runPromise(invokeOnce(2));
    if (allowed._tag !== "Success") {
      throw new Error(`Expected Success, got ${allowed._tag}`);
    }
    expect(allowed.observation.text).toBe("ticket:ARBOR-99");
    expect(executorRuns).toBe(1);
    expect(mcpCalls).toBe(1);

    postBlock = true;
    const postFlagged = await Effect.runPromise(invokeOnce(3));
    if (postFlagged._tag !== "Success") {
      throw new Error(`Expected Success, got ${postFlagged._tag}`);
    }
    expect(postFlagged.observation.text).toContain("ticket:ARBOR-99");
    expect(postFlagged.observation.text).toContain(
      "[PostToolUse hook post-warn feedback]\nCheck formatting via PostToolUse",
    );
    expect(executorRuns).toBe(2);
    expect(mcpCalls).toBe(2);
  });
});
