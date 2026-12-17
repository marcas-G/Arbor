import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EvidenceId,
  Principal,
  ProjectId,
  parse,
  VerificationId,
  WorkspaceId,
} from "@arbor/domain";
import {
  type CanonicalProviderEvent,
  type SandboxProcessRequest,
  TransactionPort,
  VerificationRepository,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
} from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import {
  ProductionDaemonService,
  TransportBoundary,
} from "../src/production.js";
import {
  makeResponseBodyOf,
  RESPONSE_BODY_LIMIT,
} from "../src/runtime/response-body.js";
import { makeWorkspaceTerminalRunnerFactory } from "../src/runtime/workspace-terminal-runner.js";
import { buildTestSingleWorkspaceLayer } from "./support/test-composition.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000d001");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000d002");
const HUMAN = parse(Principal)("user:local");

describe("Unified workspace conversation direct execution", () => {
  let fixtureFactory:
    | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
    | undefined;
  let fixture:
    | ReturnType<NonNullable<typeof fixtureFactory>["create"]>
    | undefined;

  beforeAll(async () => {
    fixtureFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-conv-direct-exec-",
    });
  }, 120_000);

  beforeEach(() => {
    if (fixtureFactory === undefined) {
      throw new Error("Schema factory is missing");
    }
    fixture = fixtureFactory.create();
  });

  afterEach(() => {
    fixture?.cleanup();
    fixture = undefined;
  }, 120_000);

  afterAll(() => {
    fixtureFactory?.cleanup();
    fixtureFactory = undefined;
  }, 120_000);
  it.effect(
    "executes write directly inside ConversationResponseEpisode (with inline approval if required) without creating a Work",
    () =>
      Effect.gen(function* () {
        if (fixture === undefined) {
          throw new Error("Schema fixture is missing");
        }
        const targetFile = join(fixture.directory, "unified-hello.txt");
        const providerTurns: ReadonlyArray<
          ReadonlyArray<CanonicalProviderEvent>
        > = [
          [
            {
              _tag: "ToolCallProposed",
              callRef: "call_disp_1",
              toolName: "dispatch_executor",
              argumentsJson: JSON.stringify({
                mode: "WarmMain",
                goal: "Create unified-hello.txt directly inside this workspace",
              }),
            },
            {
              _tag: "TurnCompleted",
              finishReason: "ToolCall",
            },
          ],
          [
            {
              _tag: "ToolCallProposed",
              callRef: "call_write_1",
              toolName: "write",
              argumentsJson: JSON.stringify({
                target: { mount: "workspace", path: "unified-hello.txt" },
                content: "written directly from conversation\n",
              }),
            },
            {
              _tag: "TurnCompleted",
              finishReason: "ToolCall",
            },
          ],
          [
            {
              _tag: "TextDelta",
              text: "Wrote unified-hello.txt.",
            },
            {
              _tag: "TurnCompleted",
              finishReason: "Stop",
            },
          ],
          [
            {
              _tag: "TextDelta",
              text: "Created unified-hello.txt directly in this conversation.",
            },
            {
              _tag: "TurnCompleted",
              finishReason: "Stop",
            },
          ],
        ];

        const app = buildTestSingleWorkspaceLayer({
          databaseFile: fixture.databaseFilename,
          projectId: PROJECT_ID,
          providerTurns,
        });

        const result = yield* Effect.provide(
          Effect.gen(function* () {
            const boundary = yield* TransportBoundary;
            const createRes = yield* boundary.submission.submit(
              HUMAN,
              { _tag: "External", principal: HUMAN },
              {
                commandType: "CreateProject",
                commandId: "cmd_01950000-0000-7000-8000-00000000d001",
                projectId: PROJECT_ID,
                actor: "user:local",
                issuedAt: "2026-12-10T00:00:00.000Z",
                payload: {
                  name: "unified-conv-project",
                  revision: 0,
                  projectPolicy: {},
                  projectPolicyRevision: 0,
                  defaultConfiguration: {},
                  environmentRef: "env:local",
                  rootWorkspaceId: ROOT_WS,
                  primarySession: {
                    sessionId: "ses_01950000-0000-7000-8000-00000000d002",
                    contextEpoch: 0,
                  },
                  rootWorkspace: {
                    name: "root",
                    responsibilityDefinition: {
                      purpose: "Unified conversation execution test",
                      ownedResponsibilities: [],
                      obligations: [],
                      includes: [],
                      excludes: [],
                      interfaces: [],
                    },
                    responsibilityRevision: 0,
                    resourceSelection: {
                      _tag: "Profile",
                      resourceProfileRef: "project-root",
                      version: "1",
                    },
                    agentBinding: {
                      _tag: "ResponsibilityBoundAgentBinding",
                      workspaceId: ROOT_WS,
                    },
                    workspacePolicy: {},
                    workspacePolicyRevision: 0,
                    revision: 0,
                  },
                },
              },
            );
            expect(createRes).toMatchObject({
              ok: true,
              body: { resolution: "Committed" },
            });

            // Grant fs:write on the Root Workspace (test fixture runs without
            // host linux-bwrap qualification, so WorkspaceWrite is not
            // auto-initialized at CreateProject time).
            const grantRes = yield* boundary.submission.submit(
              HUMAN,
              { _tag: "External", principal: HUMAN },
              {
                commandType: "GrantPermission",
                commandId: "cmd_01950000-0000-7000-8000-00000000d005",
                projectId: PROJECT_ID,
                actor: "user:local",
                issuedAt: "2026-12-10T00:00:00.500Z",
                payload: {
                  permissionGrantId: "pgr_01950000-0000-7000-8000-00000000d005",
                  issuer: "user:local",
                  subject: { _tag: "WorkspaceAgent", workspaceId: ROOT_WS },
                  capability: "fs:write",
                  target: ROOT_WS,
                  expiresAt: "2099-01-01T00:00:00.000Z",
                },
              },
            );
            expect(grantRes).toMatchObject({
              ok: true,
              body: { resolution: "Committed" },
            });

            const messageId = "msg_01950000-0000-7000-8000-00000000d010";
            const submitRes = yield* boundary.submission.submit(
              HUMAN,
              { _tag: "External", principal: HUMAN },
              {
                commandType: "SubmitHumanMessage",
                commandId: "cmd_01950000-0000-7000-8000-00000000d010",
                projectId: PROJECT_ID,
                actor: "user:local",
                issuedAt: "2026-12-10T00:00:01.000Z",
                payload: {
                  messageId,
                  targetWorkspaceId: ROOT_WS,
                  bodyRef: "Please create unified-hello.txt",
                },
              },
            );
            expect(submitRes).toMatchObject({
              ok: true,
              body: { resolution: "Committed" },
            });

            const daemon = yield* ProductionDaemonService;
            yield* daemon.daemon.conversationTick;

            const sql = yield* SqlClient;
            // Ask mode pauses for inline ExecutableApproval on write, then approves and resumes the same episode.
            const pendingApprovals = yield* sql.unsafe<{
              approval_id: string;
              revision: number;
            }>(
              "SELECT approval_id, revision FROM action_approvals WHERE workspace_id = ? AND route_kind = 'Executable' AND state = 'Pending'",
              [ROOT_WS],
            );
            expect(pendingApprovals).toHaveLength(1);
            for (const [idx, pending] of pendingApprovals.entries()) {
              const suffix = String(idx + 1).padStart(4, "0");
              const approveRes = yield* boundary.submission.submit(
                HUMAN,
                { _tag: "External", principal: HUMAN },
                {
                  commandType: "ResolveExecutableApproval",
                  commandId: `cmd_01950000-0000-7000-8000-00000000d2${suffix.slice(-2)}`,
                  projectId: PROJECT_ID,
                  actor: "user:local",
                  issuedAt: "2026-12-10T00:00:02.000Z",
                  payload: {
                    approvalId: pending.approval_id,
                    expectedRevision: pending.revision,
                    decision: "Approve",
                    reason: "Approved inline in conversation",
                  },
                },
              );
              expect(approveRes).toMatchObject({
                ok: true,
                body: { resolution: "Committed" },
              });
            }

            // Resume execution: Root writes unified-hello.txt, then OS Delivery
            // Gate intercepts the mutated delivery and opens an independent
            // workspace verification before releasing the final reply.
            yield* daemon.daemon.conversationTick;
            yield* daemon.daemon.conversationTick;

            const gateVerifications = yield* sql.unsafe<{
              verification_id: string;
              trigger_kind: string;
              state: string;
            }>(
              "SELECT verification_id, trigger_kind, state FROM verifications WHERE owner_workspace_id = ? AND work_id IS NULL",
              [ROOT_WS],
            );
            expect(gateVerifications).toHaveLength(1);
            expect(gateVerifications[0]).toMatchObject({
              trigger_kind: "DeliveryGate",
              state: "Open",
            });
            const gateVerId = gateVerifications[0]?.verification_id;
            expect(gateVerId).toBeTruthy();

            // Conclude the external DeliveryGate verification as Pass via
            // canonical VerificationRepository, then let the next
            // conversationTick release the verified response.
            const verRepo = yield* VerificationRepository;
            const tx = yield* TransactionPort;
            const gateId = parse(VerificationId)(String(gateVerId));
            const gateOpt = yield* tx.transact(verRepo.findById(gateId));
            if (gateOpt._tag !== "Some") {
              throw new Error("Expected DeliveryGate verification to exist");
            }
            yield* tx.transact(
              verRepo.concludeIfOpen(
                gateId,
                "Pass",
                "blob:sha256:pass",
                undefined,
                gateOpt.value.missionSnapshot.criteria.map((c, idx) => ({
                  criterionId: c.criterionId,
                  requirement: c.requirement,
                  required: c.required,
                  verdict: "Pass" as const,
                  evidenceRefs: [
                    parse(EvidenceId)(
                      `evd_01950000-0000-7000-8000-00000000d09${idx}`,
                    ),
                  ],
                })),
              ),
            );
            yield* daemon.daemon.conversationTick;

            const workRows = yield* sql.unsafe<{ count: number }>(
              "SELECT COUNT(*) AS count FROM works WHERE project_id = ?",
              [PROJECT_ID],
            );
            const jobRows = yield* sql.unsafe<{
              state: string;
              response_body: string | null;
              verification_verdict: string | null;
            }>(
              "SELECT state, response_body, verification_verdict FROM conversation_response_jobs WHERE message_id = ?",
              [messageId],
            );
            const invocationRows = yield* sql.unsafe<{
              tool_name: string;
              settlement_json: string | null;
            }>(
              "SELECT tool_name, settlement_json FROM tool_invocations WHERE workspace_id = ?",
              [ROOT_WS],
            );
            return {
              workCount: workRows[0]?.count ?? -1,
              job: jobRows[0],
              pendingApprovalCountBeforeApprove: pendingApprovals.length,
              invocationRows,
            };
          }),
          app,
        );

        expect(result.invocationRows).toMatchObject([
          {
            tool_name: "write",
            settlement_json: '{"_tag":"Success"}',
          },
        ]);
        expect(result.workCount).toBe(0);
        expect(result.job).toEqual({
          state: "Answered",
          response_body:
            "Created unified-hello.txt directly in this conversation.",
          verification_verdict: "Pass",
        });
        expect(readFileSync(targetFile, "utf8")).toBe(
          "written directly from conversation\n",
        );
      }),
    30_000,
  );
});

describe("makeResponseBodyOf (P0-3)", () => {
  const mockSql = (
    rows: ReadonlyArray<{
      readonly payload_json: string;
      readonly entry_kind: string;
    }>,
  ): SqlClient =>
    ({
      unsafe: () => Effect.succeed(rows),
    }) as unknown as SqlClient;

  it("raises RESPONSE_BODY_LIMIT to 32000", () => {
    expect(RESPONSE_BODY_LIMIT).toBe(32000);
  });

  it("preserves Markdown headings, tables, lists, indentation, and normalizes CRLF only", async () => {
    const markdown = [
      "  ",
      "# Summary",
      "",
      "| File | Status |",
      "| --- | --- |",
      "| src/a.ts | OK |",
      "",
      "- First item",
      "  - Nested item",
      "",
      "```ts",
      "export function add(a: number, b: number) {",
      "  return a + b;",
      "}",
      "```",
      "  ",
    ].join("\r\n");

    const body = await Effect.runPromise(
      makeResponseBodyOf(
        mockSql([
          {
            entry_kind: "ModelOutput",
            payload_json: JSON.stringify({ text: markdown }),
          },
        ]),
      )("msg_1"),
    );

    expect(body).toBe(
      [
        "# Summary",
        "",
        "| File | Status |",
        "| --- | --- |",
        "| src/a.ts | OK |",
        "",
        "- First item",
        "  - Nested item",
        "",
        "```ts",
        "export function add(a: number, b: number) {",
        "  return a + b;",
        "}",
        "```",
      ].join("\n"),
    );
  });

  it("preserves bodies up to 32000 characters and truncates longer bodies cleanly", async () => {
    const medium = "a".repeat(12_000);
    const mediumResult = await Effect.runPromise(
      makeResponseBodyOf(
        mockSql([
          {
            entry_kind: "ModelOutput",
            payload_json: JSON.stringify({ text: medium }),
          },
        ]),
      )("msg_medium"),
    );
    expect(mediumResult).toBe(medium);

    const oversized = "b".repeat(RESPONSE_BODY_LIMIT + 500);
    const truncatedResult = await Effect.runPromise(
      makeResponseBodyOf(
        mockSql([
          {
            entry_kind: "ModelOutput",
            payload_json: JSON.stringify({ text: oversized }),
          },
        ]),
      )("msg_large"),
    );
    expect(truncatedResult?.length).toBe(RESPONSE_BODY_LIMIT);
    expect(truncatedResult?.endsWith("…")).toBe(true);
  });
});

describe("Workspace Terminal Runner Overlays & Dynamic Policy Expiry (P0-2)", () => {
  const terminalTempDirs: string[] = [];

  const makeTempDir = (): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbor-term-runner-")));
    terminalTempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of terminalTempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mounts ancestor read-only dependency overlays and derives expiresAt from timeoutMs", async () => {
    const tempDir = makeTempDir();
    const rootDir = join(tempDir, "root-repo");
    const childDir = join(tempDir, "child-worktree");
    mkdirSync(join(rootDir, "node_modules", "vitest"), { recursive: true });
    mkdirSync(childDir, { recursive: true });

    const rootBoundary = JSON.stringify({
      addresses: [{ _tag: "FileTree", path: rootDir }],
      isolationRoot: { _tag: "ProjectRootDirect", hostRealPath: rootDir },
    });
    const childBoundary = JSON.stringify({
      addresses: [{ _tag: "FileTree", path: childDir }],
      isolationRoot: {
        _tag: "IsolatedGitWorktree",
        worktreePath: childDir,
        branchName: "arbor/child",
        baseCommitSha: "abc123",
      },
    });

    const capturedRequests: SandboxProcessRequest[] = [];

    const sql = {
      unsafe: (query: string) => {
        if (query.includes("FROM workspaces w")) {
          return Effect.succeed([
            {
              project_id: "prj_01950000-0000-7000-8000-00000000d001",
              lifecycle: "Active",
              parent_workspace_id: "ws_01950000-0000-7000-8000-00000000d001",
              resource_boundary: childBoundary,
              root_resource_boundary: rootBoundary,
            },
          ]);
        }
        if (
          query.includes(
            "SELECT workspace_id, parent_workspace_id, resource_boundary FROM workspaces",
          )
        ) {
          return Effect.succeed([
            {
              workspace_id: "ws_01950000-0000-7000-8000-00000000d001",
              parent_workspace_id: null,
              resource_boundary: rootBoundary,
            },
            {
              workspace_id: "ws_01950000-0000-7000-8000-00000000d002",
              parent_workspace_id: "ws_01950000-0000-7000-8000-00000000d001",
              resource_boundary: childBoundary,
            },
          ]);
        }
        if (query.includes("FROM workspace_sandbox_authorizations")) {
          return Effect.succeed([
            {
              workspace_id: "ws_01950000-0000-7000-8000-00000000d002",
              state: "Granted",
              record_json: JSON.stringify({
                profile: "WorkspaceWrite",
                networkPolicy: { mode: "Enabled", destinations: [] },
              }),
            },
          ]);
        }
        return Effect.succeed([]);
      },
    } as never;

    const sandboxProcessPort = {
      capabilities: () =>
        Effect.succeed([
          {
            providerId: "linux-bwrap",
            providerVersion: "0.9.0",
            capabilityRevision: "rev-1",
            status: "Supported",
            boundary: "OsEnforced",
            failureCode: null,
            qualificationEvidenceRef: "qual://test",
            qualificationTuples: [
              {
                profile: "WorkspaceWrite",
                networkMode: "Enabled",
                qualificationEvidenceRef: "qual://test",
                validatedLimits: {
                  wallTimeMs: 600_000,
                  memoryBytes: 512 * 1024 * 1024,
                  stdoutBytes: 1_048_576,
                  stderrBytes: 1_048_576,
                  maxProcesses: 64,
                },
              },
            ],
          },
        ]),
      run: (request: SandboxProcessRequest) => {
        capturedRequests.push(request);
        return Effect.succeed({
          _tag: "Completed" as const,
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          truncatedStdout: false,
          truncatedStderr: false,
          durationMs: 5,
        });
      },
    } as never;

    const factory = makeWorkspaceTerminalRunnerFactory({
      sql,
      sandboxProcessPort,
      environmentService: {
        recheckEnvironment: async () => ({
          processExecutionMode: "NativeOsSupportedOnly",
          sandboxStatus: "Available",
        }),
      } as never,
    });

    const runner = factory("ws_01950000-0000-7000-8000-00000000d002");
    const startedAt = Date.now();
    const outcome = await Effect.runPromise(
      runner({
        executable: "/bin/sh",
        args: ["-c", "node -v"],
        cwd: { mount: "workspace", path: "." },
        requestedTimeoutMs: 180_000,
        ambientEnvironment: {},
      }),
    );

    expect(outcome._tag).toBe("Completed");
    expect(capturedRequests).toHaveLength(1);
    const req = capturedRequests[0];
    expect(req).toBeDefined();
    if (req === undefined) return;
    expect(req.policy.readOnlyDependencyOverlays).toEqual([
      {
        mountRef: "workspace",
        relativePath: "node_modules",
        hostPath: join(rootDir, "node_modules"),
      },
    ]);
    expect(req.policy.expiresAt).toBeDefined();
    const expiresAtMs = Date.parse(req.policy.expiresAt ?? "");
    expect(expiresAtMs - startedAt).toBeGreaterThanOrEqual(205_000);
  });
});
