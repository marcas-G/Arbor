import {
  CommandGateway,
  runConversationResponseTrigger,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  executionEpisode,
  MessageId,
  Principal,
  ProjectId,
  parse,
  WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  ConversationAttemptStore,
  ConversationResponseJobStore,
  ExecutionRepository,
  ProjectionQueryPort,
  ProjectRepository,
  ProviderDeploymentBreaker,
  TransactionPort,
  WorkspacePlacementPort,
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
import { deliverChildConversationReports } from "../src/production/child-conversation-report.js";
import { TransportBoundary } from "../src/production.js";
import { buildTestSingleWorkspaceLayer } from "./support/test-composition.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000c001");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000c002");
const CHILD_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000c003");
const HUMAN = parse(Principal)("user:local");

let fixtureFactory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;
let fixture:
  | ReturnType<NonNullable<typeof fixtureFactory>["create"]>
  | undefined;

beforeAll(async () => {
  fixtureFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".arbor-child-conv-routing-",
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

describe("Backend child workspace conversation routing", () => {
  it.effect(
    "stores, triggers, admits, places, and projects child workspace SubmitHumanMessage under childWorkspaceId without leaking to Root",
    () =>
      Effect.gen(function* () {
        if (fixture === undefined) {
          throw new Error("Schema fixture is missing");
        }
        const app = buildTestSingleWorkspaceLayer({
          databaseFile: fixture.databaseFilename,
          projectId: PROJECT_ID,
          providerTurns: [],
        });

        const result = yield* Effect.provide(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,'{}',0,'{}','local','Open',0,'2026-12-06T00:00:00.000Z','2026-12-06T00:00:00.000Z')",
                  [PROJECT_ID, "lgao", ROOT_WS],
                );
                yield* sql.unsafe(
                  "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES ('ses_01950000-0000-7000-8000-00000000c002','WorkspacePrimary',?,NULL,0,'2026-12-06T00:00:00.000Z'), ('ses_01950000-0000-7000-8000-00000000c003','WorkspacePrimary',?,NULL,0,'2026-12-06T00:00:00.000Z')",
                  [ROOT_WS, CHILD_WS],
                );
                yield* sql.unsafe(
                  "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,'lgao',?,0,'{}',0,'{}','ses_01950000-0000-7000-8000-00000000c002',NULL,'{}',0,0,'Active','2026-12-06T00:00:00.000Z','2026-12-06T00:00:00.000Z'), (?,?,?,'backend-dev',?,0,'{}',0,'{}','ses_01950000-0000-7000-8000-00000000c003',NULL,'{}',0,0,'Active','2026-12-06T00:00:00.000Z','2026-12-06T00:00:00.000Z')",
                  [
                    ROOT_WS,
                    PROJECT_ID,
                    JSON.stringify({ purpose: "Root coordination" }),
                    CHILD_WS,
                    PROJECT_ID,
                    ROOT_WS,
                    JSON.stringify({
                      purpose: "Backend service implementation",
                    }),
                  ],
                );
              }),
            );

            const boundary = yield* TransportBoundary;
            const messageId = "msg_01950000-0000-7000-8000-00000000c010";
            const submitOutcome = yield* boundary.submission.submit(
              HUMAN,
              { _tag: "External", principal: HUMAN },
              {
                commandType: "SubmitHumanMessage",
                commandId: "cmd_01950000-0000-7000-8000-00000000c010",
                projectId: PROJECT_ID,
                actor: "user:local",
                issuedAt: "2026-12-06T00:00:01.000Z",
                payload: {
                  messageId,
                  targetWorkspaceId: CHILD_WS,
                  bodyRef: "你好",
                },
              },
            );

            const hmRows = yield* sql.unsafe<{ root_workspace_id: string }>(
              "SELECT root_workspace_id FROM human_messages WHERE message_id = ?",
              [messageId],
            );
            const jobRows = yield* sql.unsafe<{ root_workspace_id: string }>(
              "SELECT root_workspace_id FROM conversation_response_jobs WHERE message_id = ?",
              [messageId],
            );

            const jobs = yield* ConversationResponseJobStore;
            const attempts = yield* ConversationAttemptStore;
            const breaker = yield* ProviderDeploymentBreaker;
            const projects = yield* ProjectRepository;
            const executions = yield* ExecutionRepository;
            const gateway = yield* CommandGateway;
            const clock = yield* Clock;
            const tx = yield* TransactionPort;

            const triggerResult = yield* runConversationResponseTrigger(
              {
                gateway,
                jobs,
                attempts,
                breaker,
                bindingFingerprint: "test-fp",
                configurationRevision: "test-fp",
                projects,
                executions,
                clock,
                tx,
                principal: HUMAN,
              },
              PROJECT_ID,
            );

            const childActive = yield* tx.transact(
              executions.findActiveMainByWorkspace(CHILD_WS),
            );
            const rootActive = yield* tx.transact(
              executions.findActiveMainByWorkspace(ROOT_WS),
            );

            const placement = yield* WorkspacePlacementPort;
            const childPlacement = yield* placement.list({
              rootWorkspaceId: CHILD_WS,
            });

            const queries = yield* ProjectionQueryPort;
            const rootTranscript = yield* queries.query("transcript", {
              workspaceId: ROOT_WS,
              conversationOnly: true,
              limit: 50,
            });
            const childTranscript = yield* queries.query("transcript", {
              workspaceId: CHILD_WS,
              conversationOnly: true,
              limit: 50,
            });

            return {
              submitOutcome,
              hmRows,
              jobRows,
              triggerResult,
              childActive,
              rootActive,
              childPlacement,
              rootTranscript,
              childTranscript,
            };
          }),
          app,
        );

        expect(result.submitOutcome).toMatchObject({ ok: true });
        if (result.submitOutcome.ok) {
          expect(result.submitOutcome.body.resolution).toBe("Committed");
        }
        expect(result.hmRows).toEqual([{ root_workspace_id: CHILD_WS }]);
        expect(result.jobRows).toEqual([{ root_workspace_id: CHILD_WS }]);
        expect(result.triggerResult).toHaveLength(1);
        expect(result.triggerResult[0]).toMatch(/^admitted:exe_/);

        expect(result.rootActive._tag).toBe("None");
        expect(result.childActive._tag).toBe("Some");
        if (result.childActive._tag === "Some") {
          expect(result.childActive.value.workspaceId).toBe(CHILD_WS);
          expect(executionEpisode(result.childActive.value)).toEqual({
            _tag: "ConversationResponseEpisode",
            messageId: "msg_01950000-0000-7000-8000-00000000c010",
            responseJobRevision: 0,
          });
        }

        expect(result.childPlacement.current.name).toBe("backend-dev");
        expect(result.childPlacement.directChildren).toEqual([]);

        const rootEntries = (
          result.rootTranscript.value as {
            readonly entries: ReadonlyArray<Record<string, unknown>>;
          }
        ).entries;
        const childEntries = (
          result.childTranscript.value as {
            readonly entries: ReadonlyArray<Record<string, unknown>>;
          }
        ).entries;
        expect(rootEntries).toHaveLength(0);
        expect(childEntries).toHaveLength(1);
        expect(childEntries[0]).toMatchObject({
          kind: "HumanConversationTurn",
          body: "你好",
          senderKind: "Human",
          humanPrincipal: "user:local",
        });
      }),
    120_000,
  );

  it.effect(
    "projects ParentWorkspace senderKind/senderLabel, admits Root + Child in parallel in one tick, and delivers idempotent Report back to Parent on settlement",
    () =>
      Effect.gen(function* () {
        if (fixture === undefined) {
          throw new Error("Schema fixture is missing");
        }
        const app = buildTestSingleWorkspaceLayer({
          databaseFile: fixture.databaseFilename,
          projectId: PROJECT_ID,
          providerTurns: [],
        });

        const result = yield* Effect.provide(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,'{}',0,'{}','local','Open',0,'2026-12-06T00:00:00.000Z','2026-12-06T00:00:00.000Z')",
                  [PROJECT_ID, "lgao", ROOT_WS],
                );
                yield* sql.unsafe(
                  "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES ('ses_01950000-0000-7000-8000-00000000c002','WorkspacePrimary',?,NULL,0,'2026-12-06T00:00:00.000Z'), ('ses_01950000-0000-7000-8000-00000000c003','WorkspacePrimary',?,NULL,0,'2026-12-06T00:00:00.000Z')",
                  [ROOT_WS, CHILD_WS],
                );
                yield* sql.unsafe(
                  "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,'lgao',?,0,'{}',0,'{}','ses_01950000-0000-7000-8000-00000000c002',NULL,'{}',0,0,'Active','2026-12-06T00:00:00.000Z','2026-12-06T00:00:00.000Z'), (?,?,?,'backend-dev',?,0,'{}',0,'{}','ses_01950000-0000-7000-8000-00000000c003',NULL,'{}',0,0,'Active','2026-12-06T00:00:00.000Z','2026-12-06T00:00:00.000Z')",
                  [
                    ROOT_WS,
                    PROJECT_ID,
                    JSON.stringify({ purpose: "Root coordination" }),
                    CHILD_WS,
                    PROJECT_ID,
                    ROOT_WS,
                    JSON.stringify({
                      purpose: "Backend service implementation",
                    }),
                  ],
                );
              }),
            );

            const boundary = yield* TransportBoundary;
            const gateway = yield* CommandGateway;
            const clock = yield* Clock;
            const tx = yield* TransactionPort;
            const jobs = yield* ConversationResponseJobStore;
            const attempts = yield* ConversationAttemptStore;
            const breaker = yield* ProviderDeploymentBreaker;
            const projects = yield* ProjectRepository;
            const executions = yield* ExecutionRepository;
            const queries = yield* ProjectionQueryPort;

            // 1. Human submits message to Root
            const rootMsgId = "msg_01950000-0000-7000-8000-00000000c101";
            const rootSubmit = yield* boundary.submission.submit(
              HUMAN,
              { _tag: "External", principal: HUMAN },
              {
                commandType: "SubmitHumanMessage",
                commandId: "cmd_01950000-0000-7000-8000-00000000c101",
                projectId: PROJECT_ID,
                actor: "user:local",
                issuedAt: "2026-12-06T00:00:01.000Z",
                payload: {
                  messageId: rootMsgId,
                  targetWorkspaceId: ROOT_WS,
                  bodyRef: "coordinate release",
                },
              },
            );
            expect(rootSubmit.ok).toBe(true);

            // 2. Parent (Root) delegates into Child's unified conversation via System authority
            const childMsgId = parse(MessageId)(
              "msg_01950000-0000-7000-8000-00000000c102",
            );
            const childCmdId = parse(CommandId)(
              "cmd_01950000-0000-7000-8000-00000000c102",
            );
            const parentPrincipal = parse(Principal)(`workspace:${ROOT_WS}`);
            const parentActor = parse(Actor)(`workspace:${ROOT_WS}`);
            const childPayload = {
              messageId: childMsgId,
              targetWorkspaceId: CHILD_WS,
              bodyRef: "implement health endpoint",
            };
            const parentReceipt = yield* gateway.execute(
              {
                commandType: "SubmitHumanMessage",
                commandId: childCmdId,
                projectId: PROJECT_ID,
                actor: parentActor,
                issuedAt: "2026-12-06T00:00:02.000Z",
                payload: childPayload,
              },
              {
                _tag: "System",
                principal: parentPrincipal,
                causationRef: "test-delegation",
              },
              {
                _tag: "SubmitHumanMessageAuthority",
                submissionOrigin: "System",
                senderWorkspaceId: ROOT_WS,
                principal: parentPrincipal,
                commandId: childCmdId,
                semanticRequestFingerprint: semanticRequestFingerprint({
                  commandType: "SubmitHumanMessage",
                  projectId: PROJECT_ID,
                  actor: parentActor,
                  schemaVersion: "1",
                  payload: childPayload,
                }),
                projectId: PROJECT_ID,
                targetWorkspaceId: CHILD_WS,
                messageId: childMsgId,
              },
            );
            expect(parentReceipt.resolution._tag).toBe("Committed");

            // 3. Single trigger tick admits BOTH Root and Child in parallel
            const triggerResult = yield* runConversationResponseTrigger(
              {
                gateway,
                jobs,
                attempts,
                breaker,
                bindingFingerprint: "test-fp",
                configurationRevision: "test-fp",
                projects,
                executions,
                clock,
                tx,
                principal: HUMAN,
              },
              PROJECT_ID,
            );
            const rootActive = yield* tx.transact(
              executions.findActiveMainByWorkspace(ROOT_WS),
            );
            const childActive = yield* tx.transact(
              executions.findActiveMainByWorkspace(CHILD_WS),
            );

            // 4. Both conversationOnly=true (conversationHistoryPage) and conversationOnly=false (conversationTurns) expose senderKind/senderLabel
            const childHistory = yield* queries.query("transcript", {
              workspaceId: CHILD_WS,
              conversationOnly: true,
              limit: 20,
            });
            const childFull = yield* queries.query("transcript", {
              workspaceId: CHILD_WS,
              conversationOnly: false,
              limit: 20,
            });

            // 5. Mark child job Answered and verify deliverChildConversationReports delivers
            //    an idempotent [Child Report] conversation turn to Parent (Step 15 Q1-A)
            //    with strict loop guard preventing re-reporting when parent settles it.
            yield* sql.unsafe(
              "UPDATE conversation_response_jobs SET state = 'Answered', response_body = 'Health endpoint implemented and tested.', updated_at = '2026-12-06T00:00:10.000Z' WHERE message_id = ?",
              [childMsgId],
            );
            const firstReports = yield* deliverChildConversationReports(
              [`answered:${childMsgId}`, `answered:${rootMsgId}`],
              { sql, gateway, clock, principal: HUMAN },
            );
            const secondReports = yield* deliverChildConversationReports(
              [`answered:${childMsgId}`],
              { sql, gateway, clock, principal: HUMAN },
            );
            const parentReportRows = yield* sql.unsafe<{
              readonly message_id: string;
              readonly root_workspace_id: string;
              readonly human_principal: string;
              readonly body_ref: string;
              readonly job_state: string | null;
            }>(
              `SELECT hm.message_id, hm.root_workspace_id, hm.human_principal, hm.body_ref, j.state AS job_state
                 FROM human_messages hm
                 LEFT JOIN conversation_response_jobs j ON j.message_id = hm.message_id
                WHERE hm.root_workspace_id = ? AND hm.human_principal = ?`,
              [ROOT_WS, `workspace:${CHILD_WS}`],
            );

            // Loop guard: settling the parent's [Child Report] turn must NEVER re-report.
            const reportMessageId = parentReportRows[0]?.message_id ?? "";
            if (reportMessageId.length > 0) {
              yield* sql.unsafe(
                "UPDATE conversation_response_jobs SET state = 'Answered', response_body = 'Parent acknowledged report.', updated_at = '2026-12-06T00:00:11.000Z' WHERE message_id = ?",
                [reportMessageId],
              );
            }
            const loopGuardReports = yield* deliverChildConversationReports(
              [`answered:${reportMessageId}`],
              { sql, gateway, clock, principal: HUMAN },
            );

            return {
              triggerResult,
              rootActive,
              childActive,
              childHistory,
              childFull,
              firstReports,
              secondReports,
              parentReportRows,
              loopGuardReports,
            };
          }),
          app,
        );

        expect(result.triggerResult).toHaveLength(2);
        expect(result.rootActive._tag).toBe("Some");
        expect(result.childActive._tag).toBe("Some");

        const historyEntries = (
          result.childHistory.value as {
            readonly entries: ReadonlyArray<Record<string, unknown>>;
          }
        ).entries;
        const fullEntries = (
          result.childFull.value as {
            readonly entries: ReadonlyArray<Record<string, unknown>>;
          }
        ).entries;
        const expectedTurn = {
          kind: "HumanConversationTurn",
          body: "implement health endpoint",
          senderKind: "ParentWorkspace",
          senderLabel: "lgao",
          humanPrincipal: `workspace:${ROOT_WS}`,
        };
        expect(historyEntries[0]).toMatchObject(expectedTurn);
        expect(
          fullEntries.find((e) => e.kind === "HumanConversationTurn"),
        ).toMatchObject(expectedTurn);

        // Report delivered once as a visible Parent conversation turn (idempotent on replay,
        // human root message skipped, and loop-guarded when parent settles the report turn)
        expect(result.firstReports).toEqual([
          `reported:msg_01950000-0000-7000-8000-00000000c102->${ROOT_WS}`,
        ]);
        expect(result.secondReports).toEqual(result.firstReports);
        expect(result.parentReportRows).toHaveLength(1);
        expect(result.parentReportRows[0]).toMatchObject({
          root_workspace_id: ROOT_WS,
          human_principal: `workspace:${CHILD_WS}`,
          job_state: "Queued",
        });
        expect(result.parentReportRows[0]?.body_ref).toMatch(
          /^\[Child Report\]/,
        );
        expect(result.parentReportRows[0]?.body_ref).toContain(
          "Health endpoint implemented and tested.",
        );
        expect(result.loopGuardReports).toEqual([]);
      }),
    120_000,
  );
});
