import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandGateway } from "@arbor/application";
import {
  CommandId,
  ExecutionId,
  parse,
  ResourceBoundaryRevision,
} from "@arbor/domain";
import { runExecution } from "@arbor/execution-runtime";
import {
  type CanonicalProviderEvent,
  type PortableModelRequest,
  ProviderPort,
  ResourceOwnershipRepository,
  ToolCatalogPort,
  TransactionPort,
  WorkspaceSandboxAuthorizationStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { FakeProviderLive } from "../../../packages/testkit/src/index.js";
import { ensureLegacyProjectResourceSourceFixture } from "../../../tests/support/legacy-project-resource-source.js";
import {
  createCurrentSchemaTestDatabaseFactory,
  type Schema44TestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import { composeSingleWorkspaceLayerWithOptions } from "../src/composition.js";
import { admitExecution } from "../src/loop.js";
import { McpToolBridgeService } from "../src/runtime/mcp-tool-bridge.js";
import { WorkspacePermissionService } from "../src/runtime/workspace-permission-service.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../src/settings/project-resource-profiles.js";
import { makeExternalSubmissionFromServices } from "../src/transport/composition.js";
import {
  actor,
  commandId,
  context,
  envelope,
  principal,
  projectId,
  projectPayload,
  sandboxAuthorityFixture,
  sliceAuthority,
  workId,
  workPayload,
  workspaceId,
} from "./slice-acceptance-support.js";

let schema44Factory: Schema44TestDatabaseFactory | undefined;
const cleanups: Array<() => void> = [];
const scratchDirs: string[] = [];

const makeExecId = (suffix: string) =>
  parse(ExecutionId)(`exe_018f2b3c-4d5e-7abc-8def-0123456789${suffix}`);

beforeAll(async () => {
  schema44Factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".wave3a-mcp-hooks-",
  });
}, 120_000);

afterAll(() => schema44Factory?.cleanup(), 120_000);

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
}, 120_000);

const makeRecordingProvider = (
  turns: ReadonlyArray<ReadonlyArray<CanonicalProviderEvent>>,
  seenRequests: PortableModelRequest[],
) =>
  Layer.provide(
    Layer.effect(
      ProviderPort,
      Effect.gen(function* () {
        const inner = yield* ProviderPort;
        return ProviderPort.of({
          runTurn: (input) => {
            seenRequests.push(input.request);
            return inner.runTurn(input);
          },
        });
      }),
    ),
    FakeProviderLive({ turns }),
  );

const setupProjectAndWork = (canonicalRoot: string) =>
  Effect.gen(function* () {
    yield* ensureLegacyProjectResourceSourceFixture();
    const projectResourceProfiles = makeProjectResourceProfilePort(
      projectResourceProfilesFromEnvironment({
        ARBOR_PROJECT_ROOT: canonicalRoot,
      }),
    );
    const profile = (yield* projectResourceProfiles.list())[0];
    if (profile === undefined) throw new Error("missing host resource profile");
    const selectedProject = projectPayload({
      _tag: "Profile",
      resourceProfileRef: profile.resourceProfileRef,
      version: profile.version,
    });
    const gateway = yield* CommandGateway;
    yield* gateway.execute(
      envelope("CreateProject", selectedProject, commandId("1")),
      context,
      sliceAuthority("CreateProjectAuthority", selectedProject, commandId("1")),
    );
    yield* gateway.execute(
      envelope("AssignWork", workPayload, commandId("2")),
      context,
      sliceAuthority("AssignWorkAuthority", workPayload, commandId("2")),
    );
  });

const driveFreshWorkExecution = (executionId: ExecutionId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe("DELETE FROM work_waits WHERE work_id = ?", [workId]);
    yield* admitExecution(
      workspaceId,
      executionId,
      { _tag: "Work", workId },
      principal,
    );
    return yield* runExecution(
      executionId,
      { _tag: "WorkSelected" },
      principal,
    );
  });

describe("Wave 3A: live MCP bridge & lifecycle hooks in SingleWorkspace composition", () => {
  it("syncs MCP server into ProjectToolRegistry, enforces Plan/ReadOnly/Bypass/Ask & removes tools on delete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w3a-mcp-ws-"));
    const hostConfigDir = mkdtempSync(join(tmpdir(), "w3a-mcp-cfg-"));
    scratchDirs.push(dir, hostConfigDir);
    if (schema44Factory === undefined) throw new Error("factory missing");
    const db = schema44Factory.create();
    cleanups.push(db.cleanup);
    const canonicalRoot = realpathSync(dir);
    const projectResourceProfiles = makeProjectResourceProfilePort(
      projectResourceProfilesFromEnvironment({
        ARBOR_PROJECT_ROOT: canonicalRoot,
      }),
    );

    let mcpToolCalls = 0;
    const mcpFetch: NonNullable<
      NonNullable<
        Parameters<
          typeof composeSingleWorkspaceLayerWithOptions
        >[0]["mcpRuntime"]
      >["fetchImpl"]
    > = async (_url, init) => {
      const req = JSON.parse(init?.body ?? "{}") as {
        readonly id: number;
        readonly method: string;
        readonly params?: { readonly arguments?: { readonly id?: string } };
      };
      if (req.method === "tools/call") mcpToolCalls += 1;
      const resultByMethod: Record<string, unknown> = {
        initialize: {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "tracker" },
        },
        "tools/list": {
          tools: [
            {
              name: "lookup_ticket",
              description: "Lookup issue ticket",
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
            { type: "text", text: `ticket:${req.params?.arguments?.id ?? ""}` },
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
    };

    const seenRequests: PortableModelRequest[] = [];
    const settleWaitTurn = (
      callRef: string,
    ): ReadonlyArray<CanonicalProviderEvent> => [
      {
        _tag: "ToolCallProposed",
        callRef,
        toolName: "wait",
        argumentsJson: JSON.stringify({
          reason: "done checking tools",
          waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
        }),
      },
      { _tag: "TurnCompleted", finishReason: "Stop" },
    ];
    const callMcpTurn = (
      callRef: string,
    ): ReadonlyArray<CanonicalProviderEvent> => [
      {
        _tag: "ToolCallProposed",
        callRef,
        toolName: "mcp__tracker__lookup_ticket",
        argumentsJson: JSON.stringify({ id: "ARBOR-42" }),
      },
      { _tag: "TurnCompleted", finishReason: "ToolCall" },
    ];

    const app = composeSingleWorkspaceLayerWithOptions(
      {
        databaseFile: db.databaseFilename,
        projectResourceProfiles,
        processExecutionMode: "NativeOsSupportedOnly",
        nativeOsSupportedTupleAvailable: true,
        trustedHostConfigurationSource: sandboxAuthorityFixture.source,
        mcpRuntime: {
          hostConfigDir,
          fetchImpl: mcpFetch,
          validateUrl: async () => true,
        },
      },
      {
        providerLayer: makeRecordingProvider(
          [
            // Run 1 (Plan mode): model sees tool list then ends turn
            [
              { _tag: "TextDelta", text: "Planned." },
              { _tag: "TurnCompleted", finishReason: "Stop" },
            ],
            // Run 2 (Bypass + ReadOnly sandbox): proposes MCP call -> denied -> waits
            callMcpTurn("call-ro"),
            settleWaitTurn("w3a-wait-ro"),
            // Run 3 (Bypass + WorkspaceWrite sandbox): proposes MCP call -> executes -> waits
            callMcpTurn("call-bypass"),
            settleWaitTurn("w3a-wait-bypass"),
            // Run 4 (Ask + WorkspaceWrite sandbox): proposes MCP call -> ApprovalRequired
            callMcpTurn("call-ask"),
          ],
          seenRequests,
        ),
      },
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* setupProjectAndWork(canonicalRoot);
          const bridge = yield* McpToolBridgeService;
          const catalog = yield* ToolCatalogPort;
          const permSvc = yield* WorkspacePermissionService;
          const sql = yield* SqlClient;
          const tx = yield* TransactionPort;
          const authStore = yield* WorkspaceSandboxAuthorizationStore;

          const synced = yield* Effect.promise(() =>
            bridge.syncServers({
              projectId,
              servers: [
                {
                  id: "tracker",
                  name: "Tracker",
                  transport: "streamable-http",
                  enabled: true,
                  url: "https://mcp.wave3a.test/rpc",
                  scope: "global",
                },
              ],
            }),
          );
          expect(synced.discoveredTools.map((t) => t.qualifiedName)).toEqual([
            "mcp__tracker__lookup_ticket",
          ]);
          const regRows = yield* sql.unsafe<{ readonly plugin_id: string }>(
            "SELECT plugin_id FROM project_tool_registry WHERE project_id = ?",
            [projectId],
          );
          expect(regRows.some((r) => r.plugin_id === "mcp:tracker")).toBe(true);
          expect(
            (yield* catalog.visibleRefs()).some(
              (r) => r.name === "mcp__tracker__lookup_ticket",
            ),
          ).toBe(true);

          const setMode = (
            mode: "Plan" | "Ask" | "Bypass",
            expectedRevision: number,
            cmdSuffix: string,
          ) =>
            permSvc.setWorkspacePermissionMode({
              projectId,
              workspaceId,
              permissionMode: mode,
              expectedRevision,
              reason: `wave3a-${mode}`,
              principal,
              actor,
              commandId: parse(CommandId)(
                `cmd_018f2b3c-4d5e-7abc-8def-0123456789${cmdSuffix}`,
              ),
            });

          const submission = yield* makeExternalSubmissionFromServices({
            authenticatedHumans: [principal],
            directParentOf: [],
          });
          const setSandboxProfile = (
            profile: "ReadOnly" | "WorkspaceWrite",
            cmdSuffix: string,
          ) =>
            Effect.gen(function* () {
              const cur = yield* tx.transact(
                authStore.findCurrent(projectId, workspaceId),
              );
              const expectedAuthRev = Option.isSome(cur)
                ? cur.value.authorizationRevision
                : 0;
              const cmd = parse(CommandId)(
                `cmd_018f2b3c-4d5e-7abc-8def-0123456789${cmdSuffix}`,
              );
              const res = yield* submission.submit(
                principal,
                { _tag: "External", principal },
                {
                  commandType: "AuthorizeWorkspaceSandbox",
                  commandId: cmd,
                  projectId,
                  actor: principal,
                  issuedAt: "2026-12-09T00:00:00.000Z",
                  payload: {
                    workspaceId,
                    expectedAuthorizationRevision: expectedAuthRev,
                    expectedResourceBoundaryRevision: 0,
                    expectedWorkspacePolicyRevision: 0,
                    profile,
                    providerId: "linux-bwrap",
                    networkPolicy: {
                      version: 1,
                      mode: "Disabled",
                      destinations: [],
                    },
                    expiresAt: null,
                    source: { kind: "Human" },
                  },
                },
              );
              expect(res.ok).toBe(true);
            });

          // 1) Plan mode hides MCP tool from model TurnProfile
          yield* setMode("Plan", 0, "b1");
          yield* driveFreshWorkExecution(makeExecId("c1"));
          const planToolNames = (seenRequests[0]?.toolDefinitions ?? []).map(
            (t) => t.name,
          );
          expect(planToolNames).toContain("read");
          expect(planToolNames).not.toContain("mcp__tracker__lookup_ticket");

          // 2) Bypass mode + ReadOnly sandbox ceiling blocks MCP write tool
          yield* setMode("Bypass", 1, "b2");
          yield* setSandboxProfile("ReadOnly", "e1");
          yield* driveFreshWorkExecution(makeExecId("c2"));
          expect(mcpToolCalls).toBe(0);

          // 3) Restore WorkspaceWrite ceiling + Bypass mode -> executes live MCP tool
          yield* setSandboxProfile("WorkspaceWrite", "e2");
          yield* driveFreshWorkExecution(makeExecId("c3"));
          expect(mcpToolCalls).toBe(1);
          const settledInv = yield* sql.unsafe<{
            readonly settlement_kind: string;
          }>(
            "SELECT settlement_kind FROM tool_invocations WHERE tool_name = 'mcp__tracker__lookup_ticket' ORDER BY rowid DESC LIMIT 1",
          );
          expect(settledInv[0]?.settlement_kind).toBe("Success");
          const sessionText = yield* sql.unsafe<{
            readonly payload_json: string;
          }>("SELECT payload_json FROM session_entries");
          expect(
            sessionText.some((row) =>
              row.payload_json.includes("ticket:ARBOR-42"),
            ),
          ).toBe(true);

          // 4) Ask mode + WorkspaceWrite -> pauses on ApprovalRequired (no extra MCP call)
          yield* setMode("Ask", 2, "b3");
          yield* driveFreshWorkExecution(makeExecId("c4"));
          expect(mcpToolCalls).toBe(1);
          const askApprovals = yield* sql.unsafe<{
            readonly stable_action_id: string;
          }>(
            "SELECT stable_action_id FROM action_approvals WHERE stable_action_id = 'mcp__tracker__lookup_ticket'",
          );
          expect(askApprovals.length).toBeGreaterThanOrEqual(1);

          // 5) Deleting server removes executor and hides from ToolCatalogPort
          yield* Effect.promise(() =>
            bridge.syncServers({ projectId, servers: [] }),
          );
          expect(
            bridge.resolveExecutor("mcp__tracker__lookup_ticket"),
          ).toBeUndefined();
          expect(
            (yield* catalog.visibleRefs()).some(
              (r) => r.name === "mcp__tracker__lookup_ticket",
            ),
          ).toBe(false);
        }).pipe(Effect.provide(app)),
      ),
    );
  }, 120_000);

  it("enforces PreToolUse, PostToolUse, PreClaimCompletion, OnStop & trusted-only workspace hooks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w3a-hooks-ws-"));
    const hostConfigDir = mkdtempSync(join(tmpdir(), "w3a-hooks-cfg-"));
    scratchDirs.push(dir, hostConfigDir);
    if (schema44Factory === undefined) throw new Error("factory missing");
    const db = schema44Factory.create();
    cleanups.push(db.cleanup);
    const canonicalRoot = realpathSync(dir);
    writeFileSync(join(canonicalRoot, "readme.txt"), "hello hooks", "utf8");
    mkdirSync(join(canonicalRoot, ".arbor"), { recursive: true });
    writeFileSync(
      join(canonicalRoot, ".arbor", "hooks.json"),
      JSON.stringify({
        hooks: [
          {
            id: "ws-untrusted-pre-read",
            event: "PreToolUse",
            enabled: true,
            matcher: "read",
            kind: "webhook",
            webhookUrl: "https://hooks.wave3a.test/ws-pre-read",
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(hostConfigDir, "hooks.json"),
      JSON.stringify({
        hooks: [
          {
            id: "global-pre-write",
            event: "PreToolUse",
            enabled: true,
            matcher: "write",
            kind: "webhook",
            webhookUrl: "https://hooks.wave3a.test/pre-write",
          },
          {
            id: "global-post-read",
            event: "PostToolUse",
            enabled: true,
            matcher: "read",
            kind: "webhook",
            webhookUrl: "https://hooks.wave3a.test/post-read",
          },
          {
            id: "global-pre-claim",
            event: "PreClaimCompletion",
            enabled: true,
            kind: "webhook",
            webhookUrl: "https://hooks.wave3a.test/pre-claim",
          },
          {
            id: "global-on-stop",
            event: "OnStop",
            enabled: true,
            kind: "webhook",
            webhookUrl: "https://hooks.wave3a.test/on-stop",
          },
        ],
      }),
      "utf8",
    );

    const seenWebhookPayloads: Array<{
      readonly path: string;
      readonly body: Record<string, unknown>;
    }> = [];
    const hookFetch: NonNullable<
      NonNullable<
        Parameters<
          typeof composeSingleWorkspaceLayerWithOptions
        >[0]["lifecycleHooksRuntime"]
      >["fetchImpl"]
    > = async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body) as Record<string, unknown>;
      seenWebhookPayloads.push({ path, body });
      if (path === "/pre-write") {
        return {
          ok: false,
          status: 422,
          text: async () => "Blocked write by PreToolUse",
        };
      }
      if (path === "/post-read") {
        return {
          ok: false,
          status: 422,
          text: async () => "Reminder from PostToolUse",
        };
      }
      if (path === "/pre-claim") {
        return {
          ok: false,
          status: 422,
          text: async () => "Run lint before claiming completion",
        };
      }
      if (path === "/ws-pre-read") {
        return {
          ok: false,
          status: 422,
          text: async () => "WS Trusted PreToolUse Blocked Read",
        };
      }
      return { ok: true, status: 200, text: async () => "ok" };
    };

    const projectResourceProfiles = makeProjectResourceProfilePort(
      projectResourceProfilesFromEnvironment({
        ARBOR_PROJECT_ROOT: canonicalRoot,
      }),
    );
    const seenRequests: PortableModelRequest[] = [];
    const appUntrusted = composeSingleWorkspaceLayerWithOptions(
      {
        databaseFile: db.databaseFilename,
        projectResourceProfiles,
        processExecutionMode: "NativeOsSupportedOnly",
        nativeOsSupportedTupleAvailable: true,
        trustedHostConfigurationSource: sandboxAuthorityFixture.source,
        mcpRuntime: { hostConfigDir },
        lifecycleHooksRuntime: {
          hostConfigDir,
          fetchImpl: hookFetch,
          resolveHost: async () => ["93.184.216.34"],
        },
      },
      {
        providerLayer: makeRecordingProvider(
          [
            // Turn 1: write -> blocked by PreToolUse
            [
              {
                _tag: "ToolCallProposed",
                callRef: "c-write",
                toolName: "write",
                argumentsJson: JSON.stringify({
                  target: { mount: "workspace", path: "blocked.txt" },
                  content: "should not exist",
                }),
              },
              { _tag: "TurnCompleted", finishReason: "ToolCall" },
            ],
            // Turn 2: read -> untrusted ws hook ignored -> read runs + PostToolUse appends feedback
            [
              {
                _tag: "ToolCallProposed",
                callRef: "c-read",
                toolName: "read",
                argumentsJson: JSON.stringify({
                  target: { mount: "workspace", path: "readme.txt" },
                }),
              },
              { _tag: "TurnCompleted", finishReason: "ToolCall" },
            ],
            // Turn 3: claim_completion -> blocked by PreClaimCompletion -> model sees feedback in turn 4
            [
              {
                _tag: "ToolCallProposed",
                callRef: "c-claim",
                toolName: "claim_completion",
                argumentsJson: JSON.stringify({
                  claim: "finished",
                }),
              },
              { _tag: "TurnCompleted", finishReason: "ToolCall" },
            ],
            // Turn 4: settle with wait -> OnStop hook fires
            [
              {
                _tag: "ToolCallProposed",
                callRef: "c-wait",
                toolName: "wait",
                argumentsJson: JSON.stringify({
                  reason: "fix lint first",
                  waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
                }),
              },
              { _tag: "TurnCompleted", finishReason: "Stop" },
            ],
          ],
          seenRequests,
        ),
      },
    );

    const ensureOwnershipClaim = Effect.gen(function* () {
      const sql = yield* SqlClient;
      const existing = yield* sql.unsafe<{ readonly claim_id: string }>(
        "SELECT claim_id FROM resource_ownership WHERE workspace_id = ?",
        [workspaceId],
      );
      if (existing.length > 0) return;
      const ownership = yield* ResourceOwnershipRepository;
      const tx = yield* TransactionPort;
      yield* tx.transact(
        ownership.insertClaim({
          claimId: "roc_018f2b3c-4d5e-7abc-8def-0123456789c9",
          workspaceId,
          region: {
            resourceSpaceId: "filesystem",
            normalizedRegion: { kind: "FileTree", path: canonicalRoot },
          },
          sourceAddressSnapshot: { _tag: "FileTree", path: canonicalRoot },
          resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
          resolvedAtEnvironmentRevision: "local",
          createdAt: "2026-12-09T00:00:00.000Z",
          releasedAt: null,
        }),
      );
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* setupProjectAndWork(canonicalRoot);
          yield* ensureOwnershipClaim;
          const permSvc = yield* WorkspacePermissionService;
          yield* permSvc.setWorkspacePermissionMode({
            projectId,
            workspaceId,
            permissionMode: "Bypass",
            expectedRevision: 0,
            reason: "allow hooks test tools",
            principal,
            actor,
            commandId: parse(CommandId)(
              "cmd_018f2b3c-4d5e-7abc-8def-0123456789c1",
            ),
          });
          yield* driveFreshWorkExecution(makeExecId("d1"));
          yield* Effect.promise(
            () =>
              new Promise((resolvePromise) => setTimeout(resolvePromise, 150)),
          );
          const sql = yield* SqlClient;
          const toolResults = yield* sql.unsafe<{
            readonly payload_json: string;
          }>("SELECT payload_json FROM session_entries");
          const allText = toolResults.map((r) => r.payload_json).join("\n");
          expect(existsSync(join(canonicalRoot, "blocked.txt"))).toBe(false);
          expect(allText).toContain("Blocked write by PreToolUse");
          expect(allText).toContain("hello hooks");
          expect(allText).toContain("Reminder from PostToolUse");
          expect(allText).toContain("action/hook-blocked");
          expect(allText).toContain("Run lint before claiming completion");
          // Untrusted workspace hook must never fire
          expect(
            seenWebhookPayloads.some((p) => p.path === "/ws-pre-read"),
          ).toBe(false);
          expect(seenWebhookPayloads.some((p) => p.path === "/on-stop")).toBe(
            true,
          );
        }).pipe(Effect.provide(appUntrusted)),
      ),
    );

    // Trusted workspace .arbor/hooks.json now executes and blocks read
    const dbTrusted = schema44Factory.create();
    cleanups.push(dbTrusted.cleanup);
    const trustedSeen: PortableModelRequest[] = [];
    const appTrusted = composeSingleWorkspaceLayerWithOptions(
      {
        databaseFile: dbTrusted.databaseFilename,
        projectResourceProfiles,
        processExecutionMode: "NativeOsSupportedOnly",
        nativeOsSupportedTupleAvailable: true,
        trustedHostConfigurationSource: sandboxAuthorityFixture.source,
        trustedWorkspaceRoots: [canonicalRoot],
        mcpRuntime: { hostConfigDir },
        lifecycleHooksRuntime: {
          hostConfigDir,
          fetchImpl: hookFetch,
          resolveHost: async () => ["93.184.216.34"],
        },
      },
      {
        providerLayer: makeRecordingProvider(
          [
            [
              {
                _tag: "ToolCallProposed",
                callRef: "c-read-trusted",
                toolName: "read",
                argumentsJson: JSON.stringify({
                  target: { mount: "workspace", path: "readme.txt" },
                }),
              },
              { _tag: "TurnCompleted", finishReason: "ToolCall" },
            ],
            [
              {
                _tag: "ToolCallProposed",
                callRef: "c-wait-trusted",
                toolName: "wait",
                argumentsJson: JSON.stringify({
                  reason: "blocked by ws hook",
                  waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
                }),
              },
              { _tag: "TurnCompleted", finishReason: "Stop" },
            ],
          ],
          trustedSeen,
        ),
      },
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* setupProjectAndWork(canonicalRoot);
          yield* driveFreshWorkExecution(makeExecId("d2"));
          const sql = yield* SqlClient;
          const results = yield* sql.unsafe<{ readonly payload_json: string }>(
            "SELECT payload_json FROM session_entries",
          );
          expect(
            results.some((r) =>
              r.payload_json.includes("WS Trusted PreToolUse Blocked Read"),
            ),
          ).toBe(true);
          expect(
            seenWebhookPayloads.some((p) => p.path === "/ws-pre-read"),
          ).toBe(true);
        }).pipe(Effect.provide(appTrusted)),
      ),
    );
  }, 120_000);
});
