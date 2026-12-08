import { ExecutionId, ProjectId, parse, WorkspaceId } from "@arbor/domain";
import type {
  ConversationCheckpointStore,
  HumanMessageStore,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  ConversationCheckpointStoreLive,
  HumanMessageStoreLive,
  layer,
  TransactionPortLive,
} from "../src/index.js";

export const projectId = parse(ProjectId)(
  "prj_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const primarySessionId = "ses_ah19_owner_primary";
export const executionSessionId = "ses_ah19_owner_execution";
export const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const workerId = "worker:ah19-owner";
export const workerIncarnationId = "incarnation:ah19-owner";
export const providerTurnId = "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1";
export const manifestId = "mfest_ah19_owner_store";
export const answeredMessageId = "msg_ah19_answered_1";
export const pendingMessageId = "msg_ah19_pending_gap";
export const laterAnsweredMessageId = "msg_ah19_answered_after_gap";
export const claimedMessageId = "msg_ah19_claimed_current";
export const answeredAt = "2026-10-17T00:01:00.000Z";
export const pendingAt = "2026-10-17T00:02:00.000Z";
export const laterAnsweredAt = "2026-10-17T00:03:00.000Z";
export const claimedAt = "2026-10-17T00:04:00.000Z";
export const updateAt = "2026-10-17T00:05:00.000Z";

export const childWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789c2",
);
export const childExecutionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789c2",
);
export const childAnsweredExecutionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789c3",
);
export const childProviderTurnId = "ptn_018f2b3c-4d5e-7abc-8def-0123456789c2";
export const childManifestId = "mfest_ah19_child_store";
export const childAnsweredMessageId = "msg_ah19_child_answered_1";
export const childClaimedMessageId = "msg_ah19_child_claimed_current";

const makeApp = (filename: string) => {
  const sqlite = layer({ filename });
  return Layer.mergeAll(
    sqlite,
    Layer.provide(ConversationCheckpointStoreLive, sqlite),
    Layer.provide(HumanMessageStoreLive, sqlite),
    Layer.provide(TransactionPortLive, sqlite),
  );
};

export const runStore = <A>(
  filename: string,
  program: Effect.Effect<
    A,
    unknown,
    | ConversationCheckpointStore
    | HumanMessageStore
    | TransactionPort
    | SqlClient
  >,
) =>
  Effect.runPromise(Effect.scoped(Effect.provide(program, makeApp(filename))));

export const seed = (filename: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql.unsafe(
                `INSERT INTO sessions (
                   session_id, binding_kind, workspace_id, execution_id,
                   context_epoch, created_at
                 ) VALUES (?, 'WorkspacePrimary', ?, NULL, 0, 't0'),
                        (?, 'ExecutionScoped', NULL, ?, 0, 't0')`,
                [
                  primarySessionId,
                  workspaceId,
                  executionSessionId,
                  executionId,
                ],
              );
              yield* sql.unsafe(
                `INSERT INTO projects (
                   project_id, name, root_workspace_id, project_policy,
                   project_policy_revision, default_configuration, environment_ref,
                   lifecycle, revision, created_at, updated_at
                 ) VALUES (?, 'AH19 owner fixture', ?, '{}', 0, '{}', 'local',
                           'Open', 0, 't0', 't0')`,
                [projectId, workspaceId],
              );
              yield* sql.unsafe(
                `INSERT INTO workspaces (
                   workspace_id, project_id, parent_workspace_id, name,
                   responsibility_definition, responsibility_revision,
                   resource_boundary, resource_boundary_revision, agent_binding,
                   primary_session_id, current_work_id, workspace_policy,
                   workspace_policy_revision, revision, lifecycle, created_at, updated_at
                 ) VALUES (?, ?, NULL, 'Root', '{}', 0, '{}', 0, '{}', ?, NULL,
                           '{}', 0, 0, 'Active', 't0', 't0')`,
                [workspaceId, projectId, primarySessionId],
              );
              const fixtureRows = [
                [
                  answeredMessageId,
                  "Declined",
                  "Answered",
                  answeredAt,
                  `exe:${answeredMessageId}`,
                  2,
                ],
                [pendingMessageId, "Answered", "Queued", pendingAt, null, 0],
                [
                  laterAnsweredMessageId,
                  "Pending",
                  "Answered",
                  laterAnsweredAt,
                  `exe:${laterAnsweredMessageId}`,
                  2,
                ],
                [
                  claimedMessageId,
                  "Claimed",
                  "Running",
                  claimedAt,
                  executionId,
                  1,
                ],
              ] as const;
              for (const [
                messageId,
                legacyState,
                jobState,
                createdAt,
                responseExecutionId,
                revision,
              ] of fixtureRows) {
                yield* sql.unsafe(
                  `INSERT INTO human_messages (
                     message_id, project_id, root_workspace_id, human_principal,
                     body_ref, command_id, fingerprint, state,
                     claimed_by_execution_id, created_at, settled_at,
                     response_body, attempt_no, provider_reasoning_json
                   ) VALUES (?, ?, ?, 'user:test', ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
                  [
                    messageId,
                    projectId,
                    workspaceId,
                    `body:${messageId}`,
                    `cmd:${messageId}`,
                    `fp:${messageId}`,
                    legacyState,
                    legacyState === "Claimed" ? "exe:legacy-stale-claim" : null,
                    createdAt,
                    legacyState === "Answered" ? `${createdAt}:answered` : null,
                    legacyState === "Answered" ? "legacy wrong response" : null,
                  ],
                );
                yield* sql.unsafe(
                  `INSERT INTO conversation_response_jobs (
                     message_id, project_id, root_workspace_id, state,
                     active_execution_id, next_attempt_no, next_eligible_at,
                     attention_reason, last_failure_class, last_failure_fingerprint,
                     policy_version, response_body, response_execution_id,
                     provider_reasoning_json, revision, created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL,
                     'conversation-retry-v1', ?, ?, NULL, ?, ?, ?)`,
                  [
                    messageId,
                    projectId,
                    workspaceId,
                    jobState,
                    jobState === "Running" ? executionId : null,
                    jobState === "Queued" ? 0 : 1,
                    jobState === "Answered" ? `Job answer:${messageId}` : null,
                    jobState === "Answered" ? responseExecutionId : null,
                    revision,
                    createdAt,
                    createdAt,
                  ],
                );
              }
              for (const [
                messageId,
                ,
                jobState,
                createdAt,
                responseExecutionId,
              ] of fixtureRows) {
                if (jobState === "Queued") continue;
                const itemExecutionId = responseExecutionId ?? executionId;
                const answered = jobState === "Answered";
                const settlement = answered
                  ? JSON.stringify({
                      _tag: "Completed",
                      result: {
                        _tag: "ConversationResponseProduced",
                        messageId,
                      },
                    })
                  : null;
                yield* sql.unsafe(
                  `INSERT INTO executions (
                     execution_id, project_id, binding_kind, workspace_id,
                     episode_kind, episode_ref, episode_revision, parent_execution_id,
                     mission, session_id, admitted_at, stop_requested_at,
                     settlement_kind, settlement_json, settled_at
                   ) VALUES (?, ?, 'workspace', ?, 'ConversationResponseEpisode', ?,
                             0, NULL, NULL, ?, ?, NULL, ?, ?, ?)`,
                  [
                    itemExecutionId,
                    projectId,
                    workspaceId,
                    messageId,
                    executionSessionId,
                    createdAt,
                    answered ? "Completed" : null,
                    settlement,
                    answered ? `${createdAt}:settled` : null,
                  ],
                );
                yield* sql.unsafe(
                  `INSERT INTO conversation_attempts (
                     message_id, attempt_no, execution_id, admitted_at, settled_at,
                     settlement_kind, failure_class, failure_fingerprint,
                     retry_decision_json, policy_version
                   ) VALUES (?, 0, ?, ?, ?, ?, NULL, NULL, ?,
                             'conversation-retry-v1')`,
                  [
                    messageId,
                    itemExecutionId,
                    createdAt,
                    answered ? `${createdAt}:settled` : null,
                    answered ? "Completed" : null,
                    answered ? JSON.stringify({ _tag: "Answer" }) : null,
                  ],
                );
              }
              yield* sql.unsafe(
                `INSERT INTO execution_leases (
                   execution_id, worker_id, worker_incarnation_id, generation,
                   expires_at, updated_at
                 ) VALUES (?, ?, ?, 3, '2099-01-01T00:00:00.000Z', 't4')`,
                [executionId, workerId, workerIncarnationId],
              );
              yield* sql.unsafe(
                `INSERT INTO provider_turns (
                   provider_turn_id, execution_id, session_id, context_epoch,
                   model_ref, output_contract_ref, manifest_id, started_at,
                   settled_at, finish_reason, usage_json, created_at
                 ) VALUES (?, ?, ?, 0, 'model', 'contract', ?, 't4', NULL,
                           NULL, NULL, 't4')`,
                [providerTurnId, executionId, executionSessionId, manifestId],
              );
              yield* sql.unsafe(
                `INSERT INTO model_context_manifests (
                   manifest_id, provider_turn_id, execution_id, session_id,
                   context_epoch, model_ref, compiled_request_hash, manifest_json,
                   created_at, portable_request_json
                 ) VALUES (?, ?, ?, ?, 0, 'model', 'hash', '{}', 't4', '{}')`,
                [manifestId, providerTurnId, executionId, executionSessionId],
              );
            }),
          );
        }),
        layer({ filename }),
      ),
    ),
  );

export const seedChildWorkspaceConversation = (filename: string) =>
  runStore(
    filename,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const childPrimarySessionId = "ses_ah19_child_primary";
      const childExecutionSessionId = "ses_ah19_child_execution";
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql.unsafe(
            `INSERT INTO sessions (
               session_id, binding_kind, workspace_id, execution_id,
               context_epoch, created_at
             ) VALUES (?, 'WorkspacePrimary', ?, NULL, 0, 't0'),
                    (?, 'ExecutionScoped', NULL, ?, 0, 't0')`,
            [
              childPrimarySessionId,
              childWorkspaceId,
              childExecutionSessionId,
              childExecutionId,
            ],
          );
          yield* sql.unsafe(
            `INSERT INTO workspaces (
               workspace_id, project_id, parent_workspace_id, name,
               responsibility_definition, responsibility_revision,
               resource_boundary, resource_boundary_revision, agent_binding,
               primary_session_id, current_work_id, workspace_policy,
               workspace_policy_revision, revision, lifecycle, created_at, updated_at
             ) VALUES (?, ?, ?, 'backend-dev', '{}', 0, '{}', 0, '{}', ?, NULL,
                       '{}', 0, 0, 'Active', 't0', 't0')`,
            [childWorkspaceId, projectId, workspaceId, childPrimarySessionId],
          );
          for (const [messageId, jobState, createdAt, execId, rev] of [
            [
              childAnsweredMessageId,
              "Answered",
              answeredAt,
              childAnsweredExecutionId,
              2,
            ],
            [childClaimedMessageId, "Running", claimedAt, childExecutionId, 1],
          ] as const) {
            const answered = jobState === "Answered";
            yield* sql.unsafe(
              `INSERT INTO human_messages (
                 message_id, project_id, root_workspace_id, human_principal,
                 body_ref, command_id, fingerprint, state,
                 claimed_by_execution_id, created_at, settled_at,
                 response_body, attempt_no, provider_reasoning_json
               ) VALUES (?, ?, ?, 'user:test', ?, ?, ?, 'Pending', NULL, ?, NULL, NULL, 0, NULL)`,
              [
                messageId,
                projectId,
                childWorkspaceId,
                `body:${messageId}`,
                `cmd:${messageId}`,
                `fp:${messageId}`,
                createdAt,
              ],
            );
            yield* sql.unsafe(
              `INSERT INTO conversation_response_jobs (
                 message_id, project_id, root_workspace_id, state,
                 active_execution_id, next_attempt_no, next_eligible_at,
                 attention_reason, last_failure_class, last_failure_fingerprint,
                 policy_version, response_body, response_execution_id,
                 provider_reasoning_json, revision, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, 1, NULL, NULL, NULL, NULL,
                 'conversation-retry-v1', ?, ?, NULL, ?, ?, ?)`,
              [
                messageId,
                projectId,
                childWorkspaceId,
                jobState,
                answered ? null : execId,
                answered ? `Job answer:${messageId}` : null,
                answered ? execId : null,
                rev,
                createdAt,
                createdAt,
              ],
            );
            yield* sql.unsafe(
              `INSERT INTO executions (
                 execution_id, project_id, binding_kind, workspace_id,
                 episode_kind, episode_ref, episode_revision, parent_execution_id,
                 mission, session_id, admitted_at, stop_requested_at,
                 settlement_kind, settlement_json, settled_at
               ) VALUES (?, ?, 'workspace', ?, 'ConversationResponseEpisode', ?,
                         0, NULL, NULL, ?, ?, NULL, ?, ?, ?)`,
              [
                execId,
                projectId,
                childWorkspaceId,
                messageId,
                childExecutionSessionId,
                createdAt,
                answered ? "Completed" : null,
                answered
                  ? JSON.stringify({
                      _tag: "Completed",
                      result: {
                        _tag: "ConversationResponseProduced",
                        messageId,
                      },
                    })
                  : null,
                answered ? `${createdAt}:settled` : null,
              ],
            );
            yield* sql.unsafe(
              `INSERT INTO conversation_attempts (
                 message_id, attempt_no, execution_id, admitted_at, settled_at,
                 settlement_kind, failure_class, failure_fingerprint,
                 retry_decision_json, policy_version
               ) VALUES (?, 0, ?, ?, ?, ?, NULL, NULL, ?, 'conversation-retry-v1')`,
              [
                messageId,
                execId,
                createdAt,
                answered ? `${createdAt}:settled` : null,
                answered ? "Completed" : null,
                answered ? JSON.stringify({ _tag: "Answer" }) : null,
              ],
            );
          }
          yield* sql.unsafe(
            `INSERT INTO execution_leases (
               execution_id, worker_id, worker_incarnation_id, generation,
               expires_at, updated_at
             ) VALUES (?, ?, ?, 1, '2099-01-01T00:00:00.000Z', 't4')`,
            [childExecutionId, workerId, workerIncarnationId],
          );
          yield* sql.unsafe(
            `INSERT INTO provider_turns (
               provider_turn_id, execution_id, session_id, context_epoch,
               model_ref, output_contract_ref, manifest_id, started_at,
               settled_at, finish_reason, usage_json, created_at
             ) VALUES (?, ?, ?, 0, 'model', 'contract', ?, 't4', NULL,
                       NULL, NULL, 't4')`,
            [
              childProviderTurnId,
              childExecutionId,
              childExecutionSessionId,
              childManifestId,
            ],
          );
          yield* sql.unsafe(
            `INSERT INTO model_context_manifests (
               manifest_id, provider_turn_id, execution_id, session_id,
               context_epoch, model_ref, compiled_request_hash, manifest_json,
               created_at, portable_request_json
             ) VALUES (?, ?, ?, ?, 0, 'model', 'hash', '{}', 't4', '{}')`,
            [
              childManifestId,
              childProviderTurnId,
              childExecutionId,
              childExecutionSessionId,
            ],
          );
        }),
      );
    }),
  );
