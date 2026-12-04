import type { AttentionReq, AttentionRes } from "@arbor/api-contracts";
import { ProjectId, parse, SessionId, WorkspaceId } from "@arbor/domain";
import { ProjectionQueryPort } from "@arbor/ports";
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
import { buildSingleWorkspaceLayer } from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789c1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789c1");

let fixtureFactory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;
let fixture:
  | ReturnType<NonNullable<typeof fixtureFactory>["create"]>
  | undefined;

beforeAll(async () => {
  fixtureFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".v2-phase2-conversation-attention-",
  });
}, 120_000);

beforeEach(() => {
  if (fixtureFactory === undefined)
    throw new Error("Schema factory is missing");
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

describe("Unified Attention projection for Conversation NeedsAttention jobs", () => {
  it.effect(
    "projects NeedsAttention conversation jobs with safeDiagnostic and removes them once resumed, answered, or cancelled",
    () =>
      Effect.gen(function* () {
        if (fixture === undefined) throw new Error("Schema fixture is missing");
        const app = buildSingleWorkspaceLayer({
          databaseFile: fixture.databaseFilename,
          projectId,
        });
        yield* Effect.provide(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            const queries = yield* ProjectionQueryPort;

            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                  [
                    projectId,
                    "Unified attention test",
                    workspaceId,
                    "{}",
                    0,
                    "{}",
                    "local",
                    "Open",
                    0,
                    "2026-12-04T00:00:00.000Z",
                    "2026-12-04T00:00:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
                  [
                    sessionId,
                    "WorkspacePrimary",
                    workspaceId,
                    0,
                    "2026-12-04T00:00:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
                  [
                    workspaceId,
                    projectId,
                    "Root",
                    "{}",
                    0,
                    "{}",
                    0,
                    "{}",
                    sessionId,
                    "{}",
                    0,
                    0,
                    "Active",
                    "2026-12-04T00:00:00.000Z",
                    "2026-12-04T00:00:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO human_messages (message_id, project_id, root_workspace_id, human_principal, body_ref, command_id, fingerprint, state, claimed_by_execution_id, created_at, settled_at, response_body, attempt_no) VALUES (?,?,?,?,?,?,?,'Pending',NULL,?,NULL,NULL,1)",
                  [
                    "msg_018f2b3c-4d5e-7abc-8def-0123456789c1",
                    projectId,
                    workspaceId,
                    "user:test",
                    "Please check the upstream API.",
                    "cmd_018f2b3c-4d5e-7abc-8def-0123456789c1",
                    "fp_conv_attention_1",
                    "2026-12-04T00:01:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO conversation_response_jobs (message_id, project_id, root_workspace_id, state, active_execution_id, next_attempt_no, next_eligible_at, attention_reason, last_failure_class, last_failure_fingerprint, policy_version, response_body, response_execution_id, provider_reasoning_json, revision, created_at, updated_at) VALUES (?,?,?,'NeedsAttention',NULL,3,NULL,'RetryBudgetExhausted','TransientProviderUnavailable','cff_test','conversation-retry-v1',NULL,NULL,NULL,4,?,?)",
                  [
                    "msg_018f2b3c-4d5e-7abc-8def-0123456789c1",
                    projectId,
                    workspaceId,
                    "2026-12-04T00:01:00.000Z",
                    "2026-12-04T00:02:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id, episode_kind, episode_ref, episode_revision, parent_execution_id, mission, session_id, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at) VALUES (?,?,?,?,?,?,?,NULL,NULL,?,?,NULL,?,?,?)",
                  [
                    "exe_018f2b3c-4d5e-7abc-8def-0123456789c1",
                    projectId,
                    "workspace",
                    workspaceId,
                    "ConversationResponseEpisode",
                    "msg_018f2b3c-4d5e-7abc-8def-0123456789c1",
                    4,
                    sessionId,
                    "2026-12-04T00:01:05.000Z",
                    "Failed",
                    JSON.stringify({
                      _tag: "Failed",
                      failure: {
                        _tag: "ExecutionFailure",
                        reason: "ProviderFailure:ProviderUnavailable",
                      },
                    }),
                    "2026-12-04T00:02:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO conversation_attempts (message_id, attempt_no, execution_id, admitted_at, settled_at, settlement_kind, failure_class, failure_fingerprint, retry_decision_json, policy_version) VALUES (?,?,?,?,?,?,?,?,NULL,?)",
                  [
                    "msg_018f2b3c-4d5e-7abc-8def-0123456789c1",
                    1,
                    "exe_018f2b3c-4d5e-7abc-8def-0123456789c1",
                    "2026-12-04T00:01:05.000Z",
                    "2026-12-04T00:02:00.000Z",
                    "Failed",
                    "TransientProviderUnavailable",
                    "cff_test",
                    "conversation-retry-v1",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO provider_turns (provider_turn_id, execution_id, session_id, context_epoch, model_ref, output_contract_ref, manifest_id, started_at, settled_at, finish_reason, usage_json, created_at) VALUES (?,?,?,?,?,?,?,?,NULL,NULL,NULL,?)",
                  [
                    "pt_018f2b3c-4d5e-7abc-8def-0123456789c1",
                    "exe_018f2b3c-4d5e-7abc-8def-0123456789c1",
                    sessionId,
                    0,
                    "openai:gpt-5",
                    "arbor.conversation.v1",
                    "man_1",
                    "2026-12-04T00:01:06.000Z",
                    "2026-12-04T00:01:06.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO provider_attempts (provider_turn_id, attempt_no, started_at, settled_at, outcome, provider_error_kind, failure_taxonomy_version, observation_json, canonical_event_prefix_json, delivered_position, transport_metadata_json) VALUES (?,?,?,?,?,?,?,?,?,0,?)",
                  [
                    "pt_018f2b3c-4d5e-7abc-8def-0123456789c1",
                    0,
                    "2026-12-04T00:01:06.000Z",
                    "2026-12-04T00:02:00.000Z",
                    "TerminalFailure",
                    "ProviderUnavailable",
                    "phase1-v2",
                    "{}",
                    "[]",
                    JSON.stringify({
                      safeDiagnostic:
                        "HTTP 503 · ProviderUnavailable · upstream_overloaded Bearer sk_secret_123",
                    }),
                  ],
                );
              }),
            );

            const readAttention = () =>
              queries
                .query("attention", {
                  projectId,
                } as AttentionReq)
                .pipe(Effect.map((result) => result.value as AttentionRes));

            const initial = yield* readAttention();
            const convRows = initial.rows.filter(
              (row) => row.source === "ConversationNeedsAttention",
            );
            expect(convRows).toHaveLength(1);
            expect(convRows[0]).toMatchObject({
              source: "ConversationNeedsAttention",
              severity: "ActionRequired",
              targetWorkspaceId: workspaceId,
              dedupKey:
                "conversation-needs-attention:msg_018f2b3c-4d5e-7abc-8def-0123456789c1",
              occurredAt: "2026-12-04T00:02:00.000Z",
              failureCode: "RetryBudgetExhausted",
              safeDiagnostic:
                "HTTP 503 · ProviderUnavailable · upstream_overloaded Bearer [REDACTED]",
              conversationAttention: {
                messageId: "msg_018f2b3c-4d5e-7abc-8def-0123456789c1",
                jobRevision: 4,
                attentionReason: "RetryBudgetExhausted",
                canResume: true,
                canCancel: true,
                safeDiagnostic:
                  "HTTP 503 · ProviderUnavailable · upstream_overloaded Bearer [REDACTED]",
              },
              availableActions: [
                "ResumeConversationResponse",
                "CancelConversationResponse",
              ],
            });

            // Transitioning to Queued (resumed), Answered, or Cancelled clears it automatically.
            for (const nextState of ["Queued", "Answered", "Cancelled"]) {
              yield* sql.unsafe(
                "UPDATE conversation_response_jobs SET state = ?, revision = revision + 1 WHERE message_id = ?",
                [nextState, "msg_018f2b3c-4d5e-7abc-8def-0123456789c1"],
              );
              const after = yield* readAttention();
              expect(
                after.rows.filter(
                  (row) => row.source === "ConversationNeedsAttention",
                ),
              ).toHaveLength(0);
            }
          }),
          app,
        );
      }),
    120_000,
  );
});
