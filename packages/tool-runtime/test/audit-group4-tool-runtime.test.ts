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
  WorkspaceSandboxAuthorizationStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  LOAD_SKILL_DEFINITION,
  MULTI_EDIT_DEFINITION,
  ToolCatalogPortLive,
  type ToolExecutor,
  ToolRuntimeLive,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000111");
const workspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000112",
);
const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000113",
);
const sessionId = parse(SessionId)("ses_01950000-0000-7000-8000-000000000114");
const principal = parse(Principal)("worker:g4-test");
const actor = parse(Actor)("worker:g4-test");

const WRITE_DEF: ToolDefinition = {
  name: "write",
  version: "1",
  hash: "write-v1",
  description: "Write workspace file",
  inputSchemaJson: JSON.stringify({ type: "object" }),
  resultSchemaJson: JSON.stringify({ type: "object" }),
  capabilityMetadata: ["fs:write"],
  sideEffectSemantics: "Reconcilable",
  source: "Builtin",
};

describe("Group 4 tool-runtime regressions", () => {
  it("evaluates webSearchConfigured callback dynamically on each visibleRefs lookup", async () => {
    let webSearchEnabled = false;
    const registry = Layer.succeed(ProjectToolRegistry, {
      register: () => Effect.die("unused"),
      lookup: () => Effect.succeed(Option.none()),
      listRegisteredToolDefinitions: () => Effect.succeed([]),
    });
    const catalogLayer = Layer.provide(
      ToolCatalogPortLive({
        processExecutionMode: "Disabled",
        webSearchConfigured: () => webSearchEnabled,
      }),
      registry,
    );

    const before = await Effect.runPromise(
      Effect.gen(function* () {
        const catalog = yield* ToolCatalogPort;
        return (yield* catalog.visibleRefs()).map((r) => r.name);
      }).pipe(Effect.provide(catalogLayer)),
    );
    expect(before).not.toContain("websearch");

    webSearchEnabled = true;
    const after = await Effect.runPromise(
      Effect.gen(function* () {
        const catalog = yield* ToolCatalogPort;
        return (yield* catalog.visibleRefs()).map((r) => r.name);
      }).pipe(Effect.provide(catalogLayer)),
    );
    expect(after).toContain("websearch");
  });

  it("extracts exact targets for multi_edit, binds workspace root for load_skill, and clamps Bypass when sandbox is Revoked", async () => {
    const resolvedAddressBatches: Array<ReadonlyArray<unknown>> = [];
    const definitions: ReadonlyArray<ToolDefinition> = [
      MULTI_EDIT_DEFINITION,
      LOAD_SKILL_DEFINITION,
      WRITE_DEF,
    ];
    const okExecutor = (name: string, write: boolean): ToolExecutor => ({
      name,
      write,
      requiresApproval: () => false,
      execute: () =>
        Effect.succeed({
          settlement: { _tag: "Success" as const },
          observation: { text: `${name}-ok`, truncated: false },
          resultRef: null,
        }),
    });

    let sandboxState: "Granted" | "Revoked" = "Granted";
    const recorded = new Map<ToolInvocationId, ToolInvocationRecord>();

    const deps = Layer.mergeAll(
      Layer.succeed(TransactionPort, {
        transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
          Effect.provideService(body, TransactionScope, {
            session: { id: "g4-tx" },
          }),
      }),
      Layer.succeed(ToolDefinitionStore, {
        definition: (name) =>
          Effect.succeed(
            (() => {
              const found = definitions.find((d) => d.name === name);
              return found === undefined ? Option.none() : Option.some(found);
            })(),
          ),
        all: () => Effect.succeed(definitions),
      }),
      Layer.succeed(SandboxPort, {
        open: () =>
          Effect.succeed({
            handleId: "sb_g4",
            rootPath: "/repo",
            writableRegions: [],
          }),
        close: () => Effect.void,
      }),
      Layer.succeed(ResourceAdmission, {
        admit: () => Effect.succeed({ _tag: "Admitted" as const }),
      }),
      Layer.succeed(ProjectEnvironmentPort, {
        resolve: (_pid, addresses) => {
          resolvedAddressBatches.push(addresses);
          return Effect.succeed({
            regions: addresses.map((address) => ({
              resourceSpaceId: "filesystem",
              normalizedRegion: address,
            })),
            observedEnvironmentRevision: "env-g4",
          });
        },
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
        getMode: (id) =>
          Effect.succeed(
            id === workspaceId
              ? Option.some({
                  projectId,
                  workspaceId,
                  mode: "Bypass",
                  humanLocked: false,
                  updatedAt: "2026-12-06T00:00:00.000Z",
                  updatedBy: principal,
                  reason: null,
                  revision: 1,
                } satisfies WorkspacePermissionModeRecord)
              : Option.none(),
          ),
        listModesByProject: () =>
          Effect.succeed([
            {
              projectId,
              workspaceId,
              mode: "Bypass",
              humanLocked: false,
              updatedAt: "2026-12-06T00:00:00.000Z",
              updatedBy: principal,
              reason: null,
              revision: 1,
            } satisfies WorkspacePermissionModeRecord,
          ]),
        setMode: () => Effect.succeed(Option.none()),
        listRules: () => Effect.succeed([]),
        findRuleById: () => Effect.succeed(Option.none()),
        putRule: (r) => Effect.succeed(r),
        revokeRule: () => Effect.succeed(Option.none()),
      }),
      Layer.succeed(WorkspaceSandboxAuthorizationStore, {
        findCurrent: () =>
          Effect.succeed(
            Option.some({
              authorizationId: "wsa_1" as never,
              projectId,
              workspaceId,
              revision: 1,
              state: sandboxState,
              origin: "HumanAction" as never,
              issuedBy: principal,
              issuedAt: "2026-12-06T00:00:00.000Z",
              reason: "test",
              commandId: "cmd_01950000-0000-7000-8000-000000000119" as never,
            } as never),
          ),
        appendCommitted: () => Effect.void,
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
        now: () => Effect.succeed("2026-12-06T00:00:00.000Z"),
      }),
    );

    const layer = Layer.provideMerge(
      ToolRuntimeLive(
        [
          okExecutor("multi_edit", true),
          okExecutor("load_skill", false),
          okExecutor("write", true),
        ],
        {
          processExecutionMode: "NativeOsSupportedOnly",
          nativeOsSupportedTupleAvailable: true,
        },
      ),
      deps,
    );

    const makeContext = (
      toolName: string,
      version: string,
    ): ToolExecutionContext => {
      const def = definitions.find(
        (d) => d.name === toolName,
      ) as ToolDefinition;
      return {
        executionId,
        workspaceId,
        sessionId,
        projectId,
        actor,
        authenticatedPrincipal: principal,
        authority: {
          principal,
          workspaceId,
          executionId,
          toolName,
          toolVersion: version,
          sourceRevision: "rev-1",
          resourceSpaceIds: ["filesystem"],
          allowedCapabilities: def.capabilityMetadata,
          controlBasisDigest: "basis-g4",
          expiresAt: "2999-01-01T00:00:00.000Z",
          delegationDepth: 0,
        },
        controlBasisDigest: "basis-g4",
        executionFence: {
          executionId,
          workerId: "worker:g4",
          workerIncarnationId: "inc:g4",
          fencingGeneration: 0 as never,
        },
        requestedAt: "2026-12-06T00:00:00.000Z",
      };
    };

    const loadRes = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* ToolRuntimePort;
        return yield* rt.invoke(
          {
            callRef: "call-load",
            toolName: "load_skill",
            toolVersion: LOAD_SKILL_DEFINITION.version,
            argumentsJson: JSON.stringify({ skillId: "grill-me" }),
            invocationId: parse(ToolInvocationId)(
              "tin_01950000-0000-7000-8000-000000000115",
            ),
            approvalId: null,
          },
          makeContext("load_skill", LOAD_SKILL_DEFINITION.version),
        );
      }).pipe(Effect.provide(layer)),
    );
    expect(loadRes._tag).toBe("Success");
    expect(resolvedAddressBatches[0]).toEqual([
      { _tag: "FileTree", path: "/repo" },
    ]);

    resolvedAddressBatches.length = 0;
    const multiRes = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* ToolRuntimePort;
        return yield* rt.invoke(
          {
            callRef: "call-me",
            toolName: "multi_edit",
            toolVersion: MULTI_EDIT_DEFINITION.version,
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: "src/a.ts" },
              edits: [
                { oldString: "a", newString: "b" },
                { oldString: "c", newString: "d" },
              ],
            }),
            invocationId: parse(ToolInvocationId)(
              "tin_01950000-0000-7000-8000-000000000116",
            ),
            approvalId: null,
          },
          makeContext("multi_edit", MULTI_EDIT_DEFINITION.version),
        );
      }).pipe(Effect.provide(layer)),
    );
    expect(multiRes._tag).toBe("Success");
    expect(resolvedAddressBatches[0]).toEqual([
      { _tag: "FileTree", path: "/repo/src/a.ts" },
    ]);

    sandboxState = "Revoked";
    const revokedWrite = await Effect.runPromise(
      Effect.gen(function* () {
        const rt = yield* ToolRuntimePort;
        return yield* rt.invoke(
          {
            callRef: "call-wr",
            toolName: "write",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: "src/a.ts" },
              content: "x",
            }),
            invocationId: parse(ToolInvocationId)(
              "tin_01950000-0000-7000-8000-000000000117",
            ),
            approvalId: null,
          },
          makeContext("write", "1"),
        );
      }).pipe(Effect.provide(layer)),
    );
    expect(revokedWrite).toMatchObject({
      _tag: "Denied",
      reasonCode: "InvocationAuthorityDenied",
    });
  });
});
