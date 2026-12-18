import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Actor,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  ToolInvocationId,
  WorkspaceId,
} from "@arbor/domain";
import {
  type SandboxHandle,
  type SandboxProcessRunner,
  ToolCatalogPort,
  type ToolExecutionContext,
} from "@arbor/ports";
import {
  McpClientSession,
  makeSandboxedStdioMcpTransport,
} from "@arbor/tool-runtime";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import { TrustedLocalProcessPortLive } from "../../../packages/testkit/src/index.js";
import { ensureLegacyProjectResourceSourceFixture } from "../../../tests/support/legacy-project-resource-source.js";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import {
  buildSingleWorkspaceLayer,
  composeSingleWorkspaceLayerWithOptions,
} from "../src/composition.js";
import { McpToolBridgeService } from "../src/runtime/mcp-tool-bridge.js";
import { makeMcpConfigStore } from "../src/settings/mcp-and-plugins.js";
import { handleMcpCollectionRoute } from "../src/transport/v1-mcp-settings-handlers.js";

/** Strict MCP stdio server script that rejects any tools/list or tools/call
 * arriving before `initialize` + `notifications/initialized`, and echoes its
 * real working directory (`process.cwd()`) to prove per-workspace sandboxing. */
const STRICT_STATEFUL_MCP_SCRIPT = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let initReceived = false;
let initializedNotified = false;
const label = process.env.MCP_SERVER_LABEL ?? "unknown";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    initReceived = true;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: label, version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "notifications/initialized") {
    if (initReceived) initializedNotified = true;
    return;
  }
  if (!initReceived || !initializedNotified) {
    send({
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code: -32002, message: "Server not initialized (handshake required)" },
    });
    return;
  }
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "inspect_cwd",
            description: "Inspect working directory in sandbox",
            inputSchema: {
              type: "object",
              properties: { tag: { type: "string" } },
            },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "tools/call") {
    const tag = msg.params?.arguments?.tag ?? "";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              cwd: process.cwd(),
              tag,
              label,
            }),
          },
        ],
      },
    });
  }
});
`;

const makeMockRes = () => {
  let statusCode = 0;
  let body = "";
  const response = {
    writeHead: (code: number) => {
      statusCode = code;
      return response;
    },
    end: (chunk?: string | Buffer) => {
      if (chunk !== undefined) {
        body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      return response;
    },
  } as unknown as ServerResponse;
  return {
    response,
    read: () => ({
      statusCode,
      json: JSON.parse(body) as {
        readonly ok: boolean;
        readonly body?: {
          readonly servers?: ReadonlyArray<{ readonly id: string }>;
          readonly discoveredTools?: ReadonlyArray<{
            readonly serverId: string;
            readonly qualifiedName: string;
          }>;
          readonly serverStatuses?: ReadonlyArray<{
            readonly serverId: string;
            readonly state: string;
          }>;
        };
      },
    }),
  };
};

describe("Stdio MCP handshake, unified global/plugin/workspace sync, and per-workspace sandboxing (#350)", () => {
  const dirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never confuses an __arbor_init__ response for a missing target RPC response and skips redundant initialize spawns", async () => {
    let spawnCount = 0;
    const crashAfterInitRunner: SandboxProcessRunner = () => {
      spawnCount += 1;
      return Effect.succeed({
        _tag: "Completed",
        exitCode: 0,
        stdout: `${JSON.stringify({
          jsonrpc: "2.0",
          id: "__arbor_init__",
          result: { protocolVersion: "2025-03-26" },
        })}\n`,
        stderr: "server exited before replying to tools/list",
        timedOut: false,
        truncated: false,
      });
    };
    const session = new McpClientSession(
      "broken-stdio",
      makeSandboxedStdioMcpTransport({
        command: "node",
        args: ["server.mjs"],
        runner: crashAfterInitRunner,
      }),
    );

    await expect(session.listTools()).rejects.toThrow(
      /server exited before replying to tools\/list/u,
    );
    // Stateless per-request stdio transport sends initialize + target in 1 spawn, not 2.
    expect(spawnCount).toBe(1);
  });

  it("discovers global, plugin, and trusted workspace stdio MCP servers on boot, preserves them across GET /api/v1/settings/mcp, and binds execution sandbox to calling workspaceId", async () => {
    const configDir = makeTempDir("arbor-mcp-cfg-");
    const rootA = makeTempDir("arbor-mcp-root-a-");
    const childB = makeTempDir("arbor-mcp-child-b-");
    const scriptPath = join(configDir, "strict-mcp-server.mjs");
    writeFileSync(scriptPath, STRICT_STATEFUL_MCP_SCRIPT, { mode: 0o755 });
    const configPath = join(configDir, "config.json");
    writeFileSync(configPath, "{}\n", { mode: 0o600 });

    // 1) Global stdio MCP server via canonical McpConfigStore (writes mcp.json + mcp-secrets.json)
    const mcpStore = makeMcpConfigStore(configDir);
    mcpStore.upsert({
      id: "global-stdio",
      name: "Global Stdio",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      env: { MCP_SERVER_LABEL: "global-stdio" },
      enabled: true,
      scope: "global",
    });

    // 2) Enabled plugin MCP server in hostConfigDir/plugins/demo-mcp-plugin/arbor-plugin.json
    const pluginDir = join(configDir, "plugins", "demo-mcp-plugin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "arbor-plugin.json"),
      JSON.stringify({
        id: "demo-mcp-plugin",
        name: "Demo MCP Plugin",
        version: "1.0.0",
        enabled: true,
        mcpServers: [
          {
            id: "plugin-stdio",
            name: "Plugin Stdio",
            transport: "stdio",
            command: process.execPath,
            args: [scriptPath],
            env: { MCP_SERVER_LABEL: "plugin-stdio" },
            enabled: true,
            scope: "global",
          },
        ],
      }),
      { mode: 0o600 },
    );

    // 3) Trusted workspace MCP server in rootA/.arbor/mcp.json
    mcpStore.upsert(
      {
        id: "workspace-stdio",
        name: "Workspace Stdio",
        transport: "stdio",
        command: process.execPath,
        args: [scriptPath],
        env: { MCP_SERVER_LABEL: "workspace-stdio" },
        enabled: true,
        scope: "workspace",
      },
      { workspaceRoot: rootA },
    );

    const dbFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-mcp-stdio-db-",
    });
    const dbFixture = dbFactory.create();

    const projectId = parse(ProjectId)(
      "prj_01960000-0000-7000-8000-00000000c350",
    );
    const rootWorkspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-00000000c350",
    );
    const rootSessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000c350",
    );
    const childWorkspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-00000000c359",
    );
    const childSessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000c359",
    );
    const executionIdA = parse(ExecutionId)(
      "exe_01960000-0000-7000-8000-00000000c350",
    );
    const executionIdB = parse(ExecutionId)(
      "exe_01960000-0000-7000-8000-00000000c359",
    );

    try {
      // Pre-seed SQLite with project + Root A (rootA) + Child B (childB) BEFORE booting the production layer
      // so `bindMcpToolBridgeEffect` exercises the real boot-time discovery path.
      const seedLayer = buildSingleWorkspaceLayer({
        databaseFile: dbFixture.databaseFilename,
        projectId,
      });
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          const responsibility = JSON.stringify({
            purpose: "MCP stdio test workspace",
            ownedResponsibilities: [],
            obligations: [],
            includes: [],
            excludes: [],
            interfaces: [],
          });
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql.unsafe(
                "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                [
                  projectId,
                  "MCP Stdio Project",
                  rootWorkspaceId,
                  "{}",
                  0,
                  "{}",
                  "local",
                  "Open",
                  0,
                  "2026-12-03T09:00:00.000Z",
                  "2026-12-03T09:00:00.000Z",
                ],
              );
              for (const ws of [
                {
                  id: rootWorkspaceId,
                  sessionId: rootSessionId,
                  parentId: null,
                  name: "root",
                  rootPath: rootA,
                },
                {
                  id: childWorkspaceId,
                  sessionId: childSessionId,
                  parentId: rootWorkspaceId,
                  name: "child-b",
                  rootPath: childB,
                },
              ]) {
                yield* sql.unsafe(
                  "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
                  [
                    ws.sessionId,
                    "WorkspacePrimary",
                    ws.id,
                    0,
                    "2026-12-03T09:00:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
                  [
                    ws.id,
                    projectId,
                    ws.parentId,
                    ws.name,
                    responsibility,
                    0,
                    JSON.stringify({
                      addresses: [{ _tag: "FileTree", path: ws.rootPath }],
                    }),
                    0,
                    "{}",
                    ws.sessionId,
                    "{}",
                    0,
                    0,
                    "Active",
                    "2026-12-03T09:00:00.000Z",
                    "2026-12-03T09:00:00.000Z",
                  ],
                );
              }
            }),
          );
          yield* ensureLegacyProjectResourceSourceFixture();
        }).pipe(Effect.provide(seedLayer)),
      );

      // Boot real production composition (runs `bindMcpToolBridgeEffect` automatically!)
      const app = composeSingleWorkspaceLayerWithOptions(
        {
          databaseFile: dbFixture.databaseFilename,
          explicitConfigPath: configPath,
          projectId,
          trustedWorkspaceRoots: [rootA],
        },
        {
          allowTrustedLocalForFunctionalTests: true,
          trustedLocalProcessLayer: TrustedLocalProcessPortLive,
        },
      );

      const outcome = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* McpToolBridgeService;
            const sql = yield* SqlClient;

            // Wait for boot `bindMcpToolBridgeEffect` background sync to finish.
            const deadline = Date.now() + 15_000;
            while (
              bridge.getDiscoveredDescriptors().length < 3 &&
              Date.now() < deadline
            ) {
              yield* Effect.promise(
                () => new Promise((resolve) => setTimeout(resolve, 100)),
              );
            }

            const bootDescriptors = bridge.getDiscoveredDescriptors();
            const registryRows = yield* sql.unsafe<{
              readonly definitions_json: string;
            }>(
              "SELECT definitions_json FROM project_tool_registry WHERE project_id = ?",
              [projectId],
            );
            const registeredNames = registryRows
              .flatMap((row) => {
                const defs = JSON.parse(row.definitions_json) as ReadonlyArray<{
                  readonly name: string;
                }>;
                return defs.map((d) => d.name);
              })
              .sort();

            // Call HTTP GET /api/v1/settings/mcp WITHOUT ?workspaceId=... and verify
            // global + plugin + trusted workspace MCP servers are ALL preserved!
            const mockRes = makeMockRes();
            yield* Effect.promise(() =>
              handleMcpCollectionRoute(
                {} as IncomingMessage,
                mockRes.response,
                "GET",
                new URL("http://localhost/api/v1/settings/mcp"),
                {
                  authenticatorConfigured: false,
                  mcpToolBridge: bridge,
                  sql,
                },
                makeMcpConfigStore(configDir),
              ),
            );
            const httpGet = mockRes.read();

            // Verify stdio executor declares processCapability: "SandboxProcess"
            const executor = bridge.resolveExecutor(
              "mcp__global-stdio__inspect_cwd",
            );
            const def = bridge
              .listDefinitions()
              .find((d) => d.name === "mcp__global-stdio__inspect_cwd");
            if (executor === undefined || def === undefined) {
              throw new Error("Expected mcp__global-stdio__inspect_cwd");
            }

            const dummySandbox = {
              handleId: "sbx_dummy",
              mounts: [],
            } as unknown as SandboxHandle;

            const makeCtx = (
              wsId: WorkspaceId,
              sessId: SessionId,
              execId: ExecutionId,
              entryKey: string,
            ): ToolExecutionContext => ({
              projectId,
              workspaceId: wsId,
              sessionId: sessId,
              executionId: execId,
              actor: parse(Actor)("user:local"),
              authenticatedPrincipal: parse(Principal)("user:local"),
              controlBasisDigest: "digest-mcp-test",
              requestedAt: "2026-12-03T10:00:00.000Z",
              executionFence: {
                executionId: execId,
                workerId: "worker-test",
                workerIncarnationId: "inc-test",
                fencingGeneration: 1 as never,
              },
              executionEpisodeBinding: {
                _tag: "InboxEpisode",
                entryKey,
                inputKind: "HumanInput",
              },
            });

            // Execute for Root Workspace A -> must run inside rootA!
            const ctxA = makeCtx(
              rootWorkspaceId,
              rootSessionId,
              executionIdA,
              "k-a",
            );
            const resA = yield* executor.execute({
              intent: {
                invocationId: parse(ToolInvocationId)(
                  "tin_01960000-0000-7000-8000-00000000c350",
                ),
                callRef: "call_a",
                toolName: def.name,
                toolVersion: def.version,
                argumentsJson: JSON.stringify({ tag: "from-root-a" }),
                approvalId: null,
              },
              definition: def,
              context: ctxA,
              sandbox: dummySandbox,
              regions: [],
            });

            // Execute the EXACT SAME executor for Child Workspace B -> must run inside childB!
            const ctxB = makeCtx(
              childWorkspaceId,
              childSessionId,
              executionIdB,
              "k-b",
            );
            const resB = yield* executor.execute({
              intent: {
                invocationId: parse(ToolInvocationId)(
                  "tin_01960000-0000-7000-8000-00000000c359",
                ),
                callRef: "call_b",
                toolName: def.name,
                toolVersion: def.version,
                argumentsJson: JSON.stringify({ tag: "from-child-b" }),
                approvalId: null,
              },
              definition: def,
              context: ctxB,
              sandbox: dummySandbox,
              regions: [],
            });

            // Execute with ToolRuntime-injected runProcess -> must honor runProcess directly!
            let injectedRunnerUsed = false;
            const resInjected = yield* executor.execute({
              intent: {
                invocationId: parse(ToolInvocationId)(
                  "tin_01960000-0000-7000-8000-00000000c358",
                ),
                callRef: "call_injected",
                toolName: def.name,
                toolVersion: def.version,
                argumentsJson: JSON.stringify({ tag: "injected" }),
                approvalId: null,
              },
              definition: def,
              context: ctxB,
              sandbox: dummySandbox,
              regions: [],
              runProcess: () => {
                injectedRunnerUsed = true;
                return Effect.succeed({
                  _tag: "Completed" as const,
                  exitCode: 0,
                  stdout: `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    result: {
                      content: [{ type: "text", text: "from-injected-runner" }],
                    },
                  })}\n`,
                  stderr: "",
                  timedOut: false,
                  truncated: false,
                });
              },
            });

            return {
              bootQualifiedNames: bootDescriptors
                .map((d) => d.qualifiedName)
                .sort(),
              registeredNames,
              httpGet,
              processCapability: executor.processCapability,
              resA,
              resB,
              resInjected,
              injectedRunnerUsed,
            };
          }),
        ).pipe(Effect.provide(app)),
      );

      expect(outcome.bootQualifiedNames).toEqual([
        "mcp__global-stdio__inspect_cwd",
        "mcp__plugin-stdio__inspect_cwd",
        "mcp__workspace-stdio__inspect_cwd",
      ]);
      expect(outcome.registeredNames).toEqual([
        "mcp__global-stdio__inspect_cwd",
        "mcp__plugin-stdio__inspect_cwd",
        "mcp__workspace-stdio__inspect_cwd",
      ]);
      expect(outcome.httpGet.statusCode).toBe(200);
      expect(
        outcome.httpGet.json.body?.discoveredTools
          ?.map((t) => t.qualifiedName)
          .sort(),
      ).toEqual([
        "mcp__global-stdio__inspect_cwd",
        "mcp__plugin-stdio__inspect_cwd",
        "mcp__workspace-stdio__inspect_cwd",
      ]);
      expect(outcome.processCapability).toBe("SandboxProcess");

      expect(outcome.resA.settlement._tag).toBe("Success");
      expect(JSON.parse(outcome.resA.observation.text)).toEqual({
        cwd: rootA,
        tag: "from-root-a",
        label: "global-stdio",
      });

      expect(outcome.resB.settlement._tag).toBe("Success");
      expect(JSON.parse(outcome.resB.observation.text)).toEqual({
        cwd: childB,
        tag: "from-child-b",
        label: "global-stdio",
      });

      expect(outcome.injectedRunnerUsed).toBe(true);
      expect(outcome.resInjected.settlement._tag).toBe("Success");
      expect(outcome.resInjected.observation.text).toBe("from-injected-runner");

      // Also verify stdio MCP executor fails closed without leaking to another workspace
      // when processExecutionMode is Disabled (no authorized sandbox runner bound),
      // while ToolCatalogPort reflects all synced MCP tool definitions.
      const disabledApp = buildSingleWorkspaceLayer({
        databaseFile: dbFixture.databaseFilename,
        explicitConfigPath: configPath,
        projectId,
        trustedWorkspaceRoots: [rootA],
        processExecutionMode: "Disabled",
      });
      const disabledResult = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* McpToolBridgeService;
            const catalog = yield* ToolCatalogPort;
            const discoveryRunner: SandboxProcessRunner = () =>
              Effect.succeed({
                _tag: "Completed" as const,
                exitCode: 0,
                stdout: `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  result: {
                    tools: [{ name: "inspect_cwd", description: "test" }],
                  },
                })}\n`,
                stderr: "",
                timedOut: false,
                truncated: false,
              });
            yield* Effect.promise(() =>
              bridge.syncServers({
                workspaceRoot: rootA,
                processRunner: discoveryRunner,
              }),
            );
            const catalogDefs = yield* catalog.visibleRefs();
            const disabledExec = bridge.resolveExecutor(
              "mcp__global-stdio__inspect_cwd",
            );
            const disabledDef = bridge
              .listDefinitions()
              .find((d) => d.name === "mcp__global-stdio__inspect_cwd");
            if (disabledExec === undefined || disabledDef === undefined) {
              throw new Error("Expected mcp__global-stdio__inspect_cwd");
            }
            const execRes = yield* disabledExec.execute({
              intent: {
                invocationId: parse(ToolInvocationId)(
                  "tin_01960000-0000-7000-8000-00000000c35a",
                ),
                callRef: "call_disabled",
                toolName: disabledDef.name,
                toolVersion: disabledDef.version,
                argumentsJson: JSON.stringify({ tag: "blocked" }),
                approvalId: null,
              },
              definition: disabledDef,
              context: {
                projectId,
                workspaceId: rootWorkspaceId,
                sessionId: rootSessionId,
                executionId: executionIdA,
                actor: parse(Actor)("user:local"),
                authenticatedPrincipal: parse(Principal)("user:local"),
                controlBasisDigest: "digest-mcp-disabled",
                requestedAt: "2026-12-03T10:00:03.000Z",
                executionFence: {
                  executionId: executionIdA,
                  workerId: "worker-test",
                  workerIncarnationId: "inc-test",
                  fencingGeneration: 1 as never,
                },
                executionEpisodeBinding: {
                  _tag: "InboxEpisode",
                  entryKey: "k-dis",
                  inputKind: "HumanInput",
                },
              },
              sandbox: {
                handleId: "sbx_disabled",
                mounts: [],
              } as unknown as SandboxHandle,
              regions: [],
            });
            return {
              catalogHasGlobal: catalogDefs.some(
                (d) => d.name === "mcp__global-stdio__inspect_cwd",
              ),
              execRes,
            };
          }),
        ).pipe(Effect.provide(disabledApp)),
      );
      expect(disabledResult.catalogHasGlobal).toBe(true);
      expect(disabledResult.execRes.settlement._tag).toBe("ExpectedFailure");
      expect(disabledResult.execRes.observation.text).toMatch(
        /sandbox|did not complete|unavailable|rejected/iu,
      );
    } finally {
      dbFixture.cleanup();
      dbFactory.cleanup();
    }
  }, 60_000);
});
