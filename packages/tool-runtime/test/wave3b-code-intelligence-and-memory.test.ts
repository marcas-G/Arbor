import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  type WorkspacePermissionMode,
  type WorkspacePermissionModeRecord,
} from "@arbor/domain";
import {
  Clock,
  ExecutionRepository,
  ProjectEnvironmentPort,
  ProjectToolRegistry,
  ResourceAdmission,
  SandboxPort,
  type ToolDefinition,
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
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_EXECUTORS,
  BUILTIN_TOOLS,
  CODE_INTELLIGENCE_DEFINITION,
  codeIntelligenceExecutor,
  MEMORY_READ_DEFINITION,
  MEMORY_WRITE_DEFINITION,
  memoryReadExecutor,
  memoryWriteExecutor,
  ToolDefinitionStoreLive,
  ToolRuntimeLive,
} from "../src/index.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000311");
const workspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000312",
);
const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000313",
);
const sessionId = parse(SessionId)("ses_01950000-0000-7000-8000-000000000314");
const principal = parse(Principal)("worker:w3b-test");
const actor = parse(Actor)("worker:w3b-test");

const invokeWithMode = async (input: {
  readonly rootDir: string;
  readonly mode: WorkspacePermissionMode;
  readonly tool: ToolDefinition;
  readonly callRef: string;
  readonly args: Record<string, unknown>;
}) => {
  const records = new Map<string, ToolInvocationRecord>();
  const modeRecord: WorkspacePermissionModeRecord = {
    workspaceId,
    projectId,
    mode: input.mode,
    humanLocked: false,
    revision: 0,
    updatedAt: "2026-12-09T00:00:00.000Z",
    updatedBy: principal,
    reason: null,
  };
  const workspace = {
    workspaceId,
    projectId,
    parentWorkspaceId: null,
    name: "root",
    lifecycle: "Active" as const,
    resourceBoundaryRevision: 0 as never,
    resourceBoundary: {
      basisResponsibilityRevision: 0 as never,
      addresses: [
        {
          _tag: "FileTree" as const,
          path: input.rootDir,
        },
      ],
    },
  };

  const layer = Layer.provide(
    ToolRuntimeLive(BUILTIN_EXECUTORS),
    Layer.mergeAll(
      ToolDefinitionStoreLive,
      Layer.succeed(ProjectToolRegistry, {
        register: () => Effect.die("unused"),
        lookup: () => Effect.succeed(Option.none()),
        listRegisteredToolDefinitions: () => Effect.succeed([]),
      }),
      Layer.succeed(TransactionPort, {
        transact: <A, E>(body: Effect.Effect<A, E, TransactionScope>) =>
          Effect.provideService(body, TransactionScope, {
            session: { id: "tx" },
          } as never),
      } as never),
      Layer.succeed(Clock, {
        now: () => Effect.succeed("2026-12-09T00:00:01.000Z"),
      } as never),
      Layer.succeed(ToolInvocationStore, {
        findById: (id: ToolInvocationId) => {
          const hit = records.get(id);
          return Effect.succeed(
            hit === undefined ? Option.none() : Option.some(hit),
          );
        },
        findUnsettled: () => Effect.succeed([]),
        recordIntent: (record: ToolInvocationIntent) => {
          records.set(record.invocationId, {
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
          records.set(record.invocationId, denied);
          return Effect.succeed(denied);
        },
        recordNoEffectInterruption: () => Effect.succeed(true),
        admitEffect: () => Effect.succeed({ _tag: "Admitted" as const }),
        settle: () => Effect.succeed(true),
        consumeApproval: () => Effect.succeed(true),
        findApproval: () => Effect.succeed(Option.none()),
      } as unknown as ToolInvocationStoreService),
      Layer.succeed(WorkspaceRepository, {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === workspaceId
              ? Option.some(workspace as never)
              : Option.none(),
          ),
      } as never),
      Layer.succeed(WorkspacePermissionStore, {
        getMode: () => Effect.succeed(Option.some(modeRecord)),
        listModesByProject: () => Effect.succeed([modeRecord]),
        setMode: () => Effect.succeed(Option.none()),
        listRules: () => Effect.succeed([]),
        findRuleById: () => Effect.succeed(Option.none()),
        putRule: (rule: unknown) => Effect.succeed(rule),
        revokeRule: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(ExecutionRepository, {
        findById: () =>
          Effect.succeed(
            Option.some({
              executionId,
              projectId,
              workspaceId,
              sessionId,
              state: { status: "Active", settlement: null },
              binding: {
                _tag: "WorkspaceExecution",
                workspaceId,
                episode: {
                  _tag: "WorkEpisode",
                  workId: "wrk_01950000-0000-7000-8000-000000000315",
                  targetWorkRevision: 0,
                },
              },
            } as never),
          ),
      } as never),
      Layer.succeed(ProjectEnvironmentPort, {
        resolve: (_projectId: ProjectId, addresses: ReadonlyArray<unknown>) =>
          Effect.succeed({
            observedEnvironmentRevision: "env-w3b",
            regions: addresses.map((address) => ({
              resourceSpaceId: "filesystem",
              normalizedRegion: address,
            })),
          }),
      } as never),
      Layer.succeed(ResourceAdmission, {
        admit: () => Effect.succeed({ _tag: "Admitted" as const }),
      } as never),
      Layer.succeed(SandboxPort, {
        open: () =>
          Effect.succeed({
            handleId: "sbx_w3b",
            rootPath: input.rootDir,
            writableRegions: [],
          }),
        close: () => Effect.void,
      } as never),
    ),
  );

  const invocationId = parse(ToolInvocationId)(
    `tin_01950000-0000-7000-8000-${input.callRef.padStart(12, "0").slice(-12)}`,
  );
  const context: ToolExecutionContext = {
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
      toolName: input.tool.name,
      toolVersion: input.tool.version,
      sourceRevision: "rev-w3b",
      resourceSpaceIds: ["filesystem"],
      allowedCapabilities: [...input.tool.capabilityMetadata],
      controlBasisDigest: "basis-w3b",
      expiresAt: "2999-01-01T00:00:00.000Z",
      delegationDepth: 0,
    },
    controlBasisDigest: "basis-w3b",
    executionFence: {
      executionId,
      workerId: "worker:w3b",
      workerIncarnationId: "inc:w3b",
      fencingGeneration: 0 as never,
    },
    requestedAt: "2026-12-09T00:00:00.000Z",
  };

  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const runtime = yield* ToolRuntimePort;
        return yield* runtime.invoke(
          {
            callRef: input.callRef,
            toolName: input.tool.name,
            toolVersion: input.tool.version,
            argumentsJson: JSON.stringify(input.args),
            invocationId,
            approvalId: null,
          },
          context,
        );
      }),
      layer,
    ),
  );
};

describe("Wave 3B: code_intelligence, memory_read, and memory_write", () => {
  it("registers Wave 3B definitions and executors in BUILTIN_TOOLS and BUILTIN_EXECUTORS", () => {
    expect(BUILTIN_TOOLS).toContainEqual(CODE_INTELLIGENCE_DEFINITION);
    expect(BUILTIN_TOOLS).toContainEqual(MEMORY_READ_DEFINITION);
    expect(BUILTIN_TOOLS).toContainEqual(MEMORY_WRITE_DEFINITION);
    expect(BUILTIN_EXECUTORS).toContain(codeIntelligenceExecutor);
    expect(BUILTIN_EXECUTORS).toContain(memoryReadExecutor);
    expect(BUILTIN_EXECUTORS).toContain(memoryWriteExecutor);
  });

  it("code_intelligence indexes symbols/repo_map/diagnostics and rejects escaping paths", async () => {
    const rootDir = makeTempDir("arbor-w3b-codeintel-");
    mkdirSync(join(rootDir, "src"), { recursive: true });
    writeFileSync(
      join(rootDir, "src", "engine.ts"),
      [
        "export interface EngineConfig { readonly name: string; }",
        "export function startEngine(cfg: EngineConfig): void {",
        "  // @ts-ignore testing diag",
        "  console.log(cfg.name);",
        "}",
        "function internalHelper() { return 1; }",
      ].join("\n"),
    );

    const repoMapRes = await invokeWithMode({
      rootDir,
      mode: "Plan",
      tool: CODE_INTELLIGENCE_DEFINITION,
      callRef: "000000000001",
      args: { action: "repo_map", path: "src", exportedOnly: true },
    });
    expect(repoMapRes._tag).toBe("Success");
    if (repoMapRes._tag === "Success") {
      const payload = JSON.parse(repoMapRes.observation.text) as {
        fileCount: number;
        symbols: Array<{ name: string; path: string }>;
        diagnostics: Array<{ message: string }>;
        repoMapMarkdown: string;
      };
      expect(payload.fileCount).toBe(1);
      expect(payload.symbols.map((s) => s.name)).toEqual([
        "EngineConfig",
        "startEngine",
      ]);
      expect(payload.symbols[0]?.path).toBe("src/engine.ts");
      expect(payload.diagnostics).toHaveLength(1);
      expect(payload.repoMapMarkdown).toContain("startEngine");
    }

    const singleFileRes = await invokeWithMode({
      rootDir,
      mode: "Plan",
      tool: CODE_INTELLIGENCE_DEFINITION,
      callRef: "000000000002",
      args: {
        action: "symbols",
        path: "src/engine.ts",
        kind: "function",
      },
    });
    expect(singleFileRes._tag).toBe("Success");
    if (singleFileRes._tag === "Success") {
      const payload = JSON.parse(singleFileRes.observation.text) as {
        symbols: Array<{ name: string }>;
      };
      expect(payload.symbols.map((s) => s.name)).toEqual([
        "startEngine",
        "internalHelper",
      ]);
    }

    const escaped = await invokeWithMode({
      rootDir,
      mode: "Plan",
      tool: CODE_INTELLIGENCE_DEFINITION,
      callRef: "000000000003",
      args: { path: "../etc/passwd" },
    });
    expect(escaped._tag).toBe("ExpectedFailure");
  });

  it("memory_write persists and removes entries while memory_read queries them cleanly across Plan/Bypass", async () => {
    const rootDir = makeTempDir("arbor-w3b-memory-");
    const outsideDir = makeTempDir("arbor-w3b-outside-");

    // memory_write must be denied in Plan mode
    const planWriteDenied = await invokeWithMode({
      rootDir,
      mode: "Plan",
      tool: MEMORY_WRITE_DEFINITION,
      callRef: "000000000004",
      args: {
        action: "upsert",
        category: "command",
        title: "Verify release",
        content: "pnpm check:release",
      },
    });
    expect(planWriteDenied._tag).toBe("Denied");

    // memory_write succeeds in Bypass mode and keeps .arbor/memory.json + MEMORY.md synced
    const created = await invokeWithMode({
      rootDir,
      mode: "Bypass",
      tool: MEMORY_WRITE_DEFINITION,
      callRef: "000000000005",
      args: {
        action: "upsert",
        id: "cmd-release",
        category: "command",
        title: "Release verification gate",
        content: "Run pnpm test before opening a PR.",
      },
    });
    expect(created._tag).toBe("Success");
    expect(
      readFileSync(join(rootDir, ".arbor", "MEMORY.md"), "utf8"),
    ).toContain("Release verification gate");

    await invokeWithMode({
      rootDir,
      mode: "Bypass",
      tool: MEMORY_WRITE_DEFINITION,
      callRef: "000000000006",
      args: {
        action: "upsert",
        id: "arch-dag",
        category: "architecture",
        title: "Package DAG",
        content: "Runtime packages only depend on ports.",
      },
    });

    // memory_read works in Plan mode with category & query filters
    const filteredRead = await invokeWithMode({
      rootDir,
      mode: "Plan",
      tool: MEMORY_READ_DEFINITION,
      callRef: "000000000007",
      args: { category: "architecture", query: "DAG" },
    });
    expect(filteredRead._tag).toBe("Success");
    if (filteredRead._tag === "Success") {
      const payload = JSON.parse(filteredRead.observation.text) as {
        totalCount: number;
        returnedCount: number;
        entries: Array<{ id: string }>;
        hasMemoryMarkdown: boolean;
      };
      expect(payload.totalCount).toBe(2);
      expect(payload.returnedCount).toBe(1);
      expect(payload.entries[0]?.id).toBe("arch-dag");
      expect(payload.hasMemoryMarkdown).toBe(true);
    }

    const removed = await invokeWithMode({
      rootDir,
      mode: "Bypass",
      tool: MEMORY_WRITE_DEFINITION,
      callRef: "000000000008",
      args: { action: "remove", id: "cmd-release" },
    });
    expect(removed._tag).toBe("Success");
    if (removed._tag === "Success") {
      const payload = JSON.parse(removed.observation.text) as {
        removed: boolean;
        remainingCount: number;
      };
      expect(payload.removed).toBe(true);
      expect(payload.remainingCount).toBe(1);
    }

    // Symlink safety: reject .arbor symlink pointing outside workspace
    const symRoot = makeTempDir("arbor-w3b-sym-");
    symlinkSync(outsideDir, join(symRoot, ".arbor"));
    const symWrite = await invokeWithMode({
      rootDir: symRoot,
      mode: "Bypass",
      tool: MEMORY_WRITE_DEFINITION,
      callRef: "000000000009",
      args: {
        action: "upsert",
        category: "pitfall",
        title: "Unsafe",
        content: "Should not escape",
      },
    });
    expect(symWrite._tag).toBe("ExpectedFailure");
  });
});
