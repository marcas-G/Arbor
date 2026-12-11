import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Principal, ProjectId, parse, WorkspaceId } from "@arbor/domain";
import type { CanonicalProviderEvent } from "@arbor/ports";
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
import { buildTestSingleWorkspaceLayer } from "./support/test-composition.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000d001");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000d002");
const HUMAN = parse(Principal)("user:local");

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

describe("Unified workspace conversation direct execution", () => {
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

            // Resume execution and settle conversation response.
            yield* daemon.daemon.conversationTick;
            yield* daemon.daemon.conversationTick;

            const workRows = yield* sql.unsafe<{ count: number }>(
              "SELECT COUNT(*) AS count FROM works WHERE project_id = ?",
              [PROJECT_ID],
            );
            const jobRows = yield* sql.unsafe<{
              state: string;
              response_body: string | null;
            }>(
              "SELECT state, response_body FROM conversation_response_jobs WHERE message_id = ?",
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
        });
        expect(readFileSync(targetFile, "utf8")).toBe(
          "written directly from conversation\n",
        );
      }),
    30_000,
  );
});
