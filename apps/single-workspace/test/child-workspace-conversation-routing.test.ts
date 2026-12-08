import {
  CommandGateway,
  runConversationResponseTrigger,
} from "@arbor/application";
import {
  executionEpisode,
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
        });
      }),
    120_000,
  );
});
