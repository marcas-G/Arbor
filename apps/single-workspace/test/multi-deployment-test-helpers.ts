import type { ProjectId, SessionId, WorkspaceId } from "@arbor/domain";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { ensureLegacyProjectResourceSourceFixture } from "../../../tests/support/legacy-project-resource-source.js";

export const openAiTextSse = (text: string): string =>
  [
    `event: response.output_text.delta\ndata: ${JSON.stringify({
      type: "response.output_text.delta",
      delta: text,
    })}`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_multi_dep",
        status: "completed",
        usage: { input_tokens: 12, output_tokens: 6 },
      },
    })}`,
    "",
  ].join("\n\n");

export const anthropicTextSse = (text: string): string =>
  [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_multi_dep",
        usage: { input_tokens: 15, output_tokens: 0 },
      },
    })}`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    })}`,
    `event: content_block_stop\ndata: ${JSON.stringify({
      type: "content_block_stop",
      index: 0,
    })}`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 8 },
    })}`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
    "",
  ].join("\n\n");

export const seedBaseWorkspaceSql = (params: {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(
          "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [
            params.projectId,
            "Multi-Deployment Routing Project",
            params.workspaceId,
            "{}",
            0,
            "{}",
            "local",
            "Open",
            0,
            "2026-12-01T00:00:00.000Z",
            "2026-12-01T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
          [
            params.sessionId,
            "WorkspacePrimary",
            params.workspaceId,
            0,
            "2026-12-01T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
          [
            params.workspaceId,
            params.projectId,
            "root",
            JSON.stringify({
              purpose: "Verify multi-deployment role routing.",
              ownedResponsibilities: [],
              obligations: [],
              includes: [],
              excludes: [],
              interfaces: [],
            }),
            0,
            JSON.stringify({ addresses: [] }),
            0,
            "{}",
            params.sessionId,
            "{}",
            0,
            0,
            "Active",
            "2026-12-01T00:00:00.000Z",
            "2026-12-01T00:00:00.000Z",
          ],
        );
      }),
    );
    yield* ensureLegacyProjectResourceSourceFixture();
  });
