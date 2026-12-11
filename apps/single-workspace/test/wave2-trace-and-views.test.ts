import type { TranscriptRes, WorkspaceDetailRes } from "@arbor/api-contracts";
import { ProjectId, parse, WorkspaceId } from "@arbor/domain";
import { layer as sqliteLayer } from "@arbor/persistence-sqlite";
import { ProjectionQueryPort } from "@arbor/ports";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { loadConversationTurnTraces } from "../src/runtime/projection-query/conversation-turn-trace.js";
import { buildTestSingleWorkspaceLayer } from "./support/test-composition.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000a201");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000a202");
const CHILD_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000a203");
const SESSION_ID = "ses_01950000-0000-7000-8000-00000000a204";
const CHILD_SESSION_ID = "ses_01950000-0000-7000-8000-00000000a205";
const EXEC_ID = "exe_01950000-0000-7000-8000-00000000a206";
const TURN_1 = "ptn_01950000-0000-7000-8000-00000000a207";
const TURN_2 = "ptn_01950000-0000-7000-8000-00000000a208";
const PROPOSAL_ID = "fpr_01950000-0000-7000-8000-00000000a209";

let dbFactory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;
const activeFixtures: Array<{ readonly cleanup: () => void }> = [];

beforeAll(async () => {
  dbFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".arbor-wave2-trace-",
  });
}, 120_000);

const makeTempDb = (): string => {
  if (dbFactory === undefined) {
    throw new Error("Schema factory is not initialized");
  }
  const fixture = dbFactory.create();
  activeFixtures.push(fixture);
  return fixture.databaseFilename;
};

afterEach(() => {
  for (const fixture of activeFixtures.splice(0)) {
    fixture.cleanup();
  }
});

afterAll(() => {
  dbFactory?.cleanup();
  dbFactory = undefined;
});

const seedBaseProject = (sql: SqlClient) =>
  Effect.gen(function* () {
    const now = "2026-12-11T12:00:00.000Z";
    yield* sql.unsafe("PRAGMA foreign_keys = OFF");
    yield* sql.unsafe(
      `INSERT INTO projects (
         project_id, name, root_workspace_id, project_policy,
         project_policy_revision, default_configuration, environment_ref,
         lifecycle, revision, created_at, updated_at
       ) VALUES (?, ?, ?, '{}', 0, '{}', 'env:local', 'Open', 1, ?, ?)`,
      [PROJECT_ID, "Wave2 Project", ROOT_WS, now, now],
    );
    yield* sql.unsafe(
      `INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at)
       VALUES (?, 'WorkspacePrimary', ?, NULL, 0, ?),
              (?, 'WorkspacePrimary', ?, NULL, 0, ?)`,
      [SESSION_ID, ROOT_WS, now, CHILD_SESSION_ID, CHILD_WS, now],
    );
    yield* sql.unsafe(
      `INSERT INTO workspaces (
         workspace_id, project_id, parent_workspace_id, name,
         responsibility_definition, responsibility_revision,
         resource_boundary, resource_boundary_revision,
         agent_binding, primary_session_id, current_work_id,
         workspace_policy, workspace_policy_revision, revision, lifecycle,
         created_at, updated_at
       ) VALUES (?, ?, NULL, 'Root', ?, 1, ?, 1, '{"_tag":"Default"}', ?, NULL, '{}', 0, 1, 'Active', ?, ?),
                (?, ?, ?, 'Backend Worker', ?, 1, ?, 1, '{"_tag":"Default"}', ?, NULL, '{}', 0, 1, 'Active', ?, ?)`,
      [
        ROOT_WS,
        PROJECT_ID,
        JSON.stringify({
          purpose: "Coordinate the project",
          ownedResponsibilities: ["lead"],
          obligations: [],
          includes: ["**"],
          excludes: [],
          interfaces: [],
        }),
        JSON.stringify({
          basisResponsibilityRevision: 1,
          addresses: [{ _tag: "FileTree", path: "/tmp/repo" }],
          isolationRoot: {
            _tag: "ProjectRootDirect",
            hostRealPath: "/tmp/repo",
          },
        }),
        SESSION_ID,
        now,
        now,
        CHILD_WS,
        PROJECT_ID,
        ROOT_WS,
        JSON.stringify({
          purpose: "Build backend APIs",
          ownedResponsibilities: ["api"],
          obligations: [],
          includes: ["src/api/**"],
          excludes: ["docs/**"],
          interfaces: [],
        }),
        JSON.stringify({
          basisResponsibilityRevision: 1,
          addresses: [{ _tag: "FileTree", path: "/tmp/repo-wt" }],
          isolationRoot: {
            _tag: "IsolatedGitWorktree",
            worktreePath: "/tmp/repo-wt",
            branchName: "arbor/child",
            baseCommitSha: "c".repeat(40),
          },
          responsibilityScope: { allowedWriteGlobs: ["src/api/**"] },
        }),
        CHILD_SESSION_ID,
        now,
        now,
      ],
    );
    yield* sql.unsafe("PRAGMA foreign_keys = ON");
  });

describe("Wave 2 SQLite conversation trace, child report provenance, and workspace-detail projection", () => {
  it("projects tool durationMs (executable + control), resultPreview, shell exitCode, filePath, full proposalDetails, and chronological steps[]", async () => {
    const dbPath = makeTempDb();
    const program = Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* seedBaseProject(sql);
      yield* sql.unsafe("PRAGMA foreign_keys = OFF");

      yield* sql.unsafe(
        `INSERT INTO executions (
           execution_id, project_id, binding_kind, workspace_id,
           episode_kind, episode_ref, episode_revision,
           parent_execution_id, mission, session_id, admitted_at,
           stop_requested_at, settlement_kind, settlement_json, settled_at
         ) VALUES (?, ?, 'workspace', ?, 'ConversationResponseEpisode', 'msg_1', 0, NULL, NULL, ?, '2026-12-11T12:00:00.000Z', NULL, 'Completed', '{"_tag":"Completed"}', '2026-12-11T12:00:10.000Z')`,
        [EXEC_ID, PROJECT_ID, ROOT_WS, SESSION_ID],
      );

      const writeArgs = JSON.stringify({
        target: { mount: "workspace", path: "src/server.ts" },
        content: "export const verySecretContent = 'do not show as summary';\n",
      });
      const shellArgs = JSON.stringify({
        command: "pnpm vitest run",
        cwd: { mount: "workspace", path: "." },
      });
      const longInitialPrompt = `Start working on the backend module. ${"Details ".repeat(200)}END_OF_PROMPT`;
      const proposeArgs = JSON.stringify({
        name: "Backend Worker",
        rationale: "Isolate backend changes",
        responsibilityDraft: {
          purpose: "Build backend APIs",
          ownedResponsibilities: ["HTTP handlers", "SQLite queries"],
          includes: ["src/api/**"],
          excludes: ["docs/**"],
        },
        resourceBoundaryDraft: {
          addresses: [{ _tag: "FileTree", path: "src/api" }],
        },
        initialPrompt: longInitialPrompt,
      });
      expect(proposeArgs.length).toBeGreaterThan(1_200);

      // Provider turn 1: reasoning -> write -> shell -> reasoning
      yield* sql.unsafe(
        `INSERT INTO provider_turns (
           provider_turn_id, execution_id, session_id, context_epoch,
           model_ref, output_contract_ref, manifest_id, created_at,
           started_at, settled_at, finish_reason
         ) VALUES (?, ?, ?, 0, 'test-model', 'agent-directive-v1', 'man_1',
                   '2026-12-11T12:00:00.000Z', '2026-12-11T12:00:00.000Z',
                   '2026-12-11T12:00:01.000Z', 'ToolCalls')`,
        [TURN_1, EXEC_ID, SESSION_ID],
      );
      yield* sql.unsafe(
        `INSERT INTO provider_attempts (
           provider_turn_id, attempt_no, started_at, settled_at, outcome,
           canonical_event_prefix_json
         ) VALUES (?, 0, '2026-12-11T12:00:00.000Z', '2026-12-11T12:00:01.000Z', 'Success', ?)`,
        [
          TURN_1,
          JSON.stringify([
            { _tag: "ReasoningDelta", text: "First write the server file." },
            {
              _tag: "ToolCallProposed",
              callRef: "call_write",
              toolName: "write",
              argumentsJson: writeArgs,
            },
            { _tag: "ReasoningDelta", text: "Now run the test command." },
            {
              _tag: "ToolCallProposed",
              callRef: "call_shell",
              toolName: "shell",
              argumentsJson: shellArgs,
            },
          ]),
        ],
      );

      // Provider turn 2: reasoning -> propose_workspace (Control tool) -> reasoning
      yield* sql.unsafe(
        `INSERT INTO provider_turns (
           provider_turn_id, execution_id, session_id, context_epoch,
           model_ref, output_contract_ref, manifest_id, created_at,
           started_at, settled_at, finish_reason
         ) VALUES (?, ?, ?, 0, 'test-model', 'agent-directive-v1', 'man_2',
                   '2026-12-11T12:00:03.000Z', '2026-12-11T12:00:03.000Z',
                   '2026-12-11T12:00:04.000Z', 'ToolCalls')`,
        [TURN_2, EXEC_ID, SESSION_ID],
      );
      yield* sql.unsafe(
        `INSERT INTO provider_attempts (
           provider_turn_id, attempt_no, started_at, settled_at, outcome,
           canonical_event_prefix_json
         ) VALUES (?, 0, '2026-12-11T12:00:03.000Z', '2026-12-11T12:00:04.000Z', 'Success', ?)`,
        [
          TURN_2,
          JSON.stringify([
            { _tag: "ReasoningDelta", text: "Propose a child workspace." },
            {
              _tag: "ToolCallProposed",
              callRef: "call_propose",
              toolName: "propose_workspace",
              argumentsJson: proposeArgs,
            },
            { _tag: "ReasoningDelta", text: "Proposal submitted." },
          ]),
        ],
      );

      // Agent loop steps & actions
      yield* sql.unsafe(
        `INSERT INTO agent_loop_steps (
           execution_id, logical_step_no, repair_attempt, provider_turn_id,
           manifest_id, state, next_action_index, revision, updated_at
         ) VALUES (?, 0, 0, ?, 'man_1', 'NextStepReady', 2, 1, '2026-12-11T12:00:02.500Z'),
                  (?, 1, 0, ?, 'man_2', 'NextStepReady', 1, 1, '2026-12-11T12:00:04.750Z')`,
        [EXEC_ID, TURN_1, EXEC_ID, TURN_2],
      );
      yield* sql.unsafe(
        `INSERT INTO agent_loop_step_actions (
           execution_id, logical_step_no, repair_attempt, action_index,
           logical_action_id, call_ref, route_kind, action_kind, input_hash,
           state, observation_source_ref, revision, updated_at
         ) VALUES
           (?, 0, 0, 0, 'la_1', 'call_write', 'Executable', 'write', 'h1', 'Applied', 'obs_write', 1, '2026-12-11T12:00:01.200Z'),
           (?, 0, 0, 1, 'la_2', 'call_shell', 'Executable', 'shell', 'h2', 'Applied', 'obs_shell', 1, '2026-12-11T12:00:02.400Z'),
           (?, 1, 0, 0, 'la_3', 'call_propose', 'Control', 'propose_workspace', 'h3', 'Applied', 'obs_propose', 1, '2026-12-11T12:00:04.650Z')`,
        [EXEC_ID, EXEC_ID, EXEC_ID],
      );

      // Executable tool invocations (notice control tool has NO tool_invocations row!)
      const writeObs = Buffer.from(
        JSON.stringify({
          _tag: "Success",
          resultRef: null,
          observation: {
            text: '{"written":true,"created":true,"byteSize":58}',
            truncated: false,
          },
        }),
        "utf8",
      );
      const shellObs = Buffer.from(
        JSON.stringify({
          _tag: "ExpectedFailure",
          observation: {
            text: JSON.stringify({
              exitCode: 2,
              stdout: "Running suite...",
              stderr: "AssertionError: expected 1 to be 2",
              truncated: false,
            }),
            truncated: false,
          },
        }),
        "utf8",
      );
      yield* sql.unsafe(
        `INSERT INTO tool_invocations (
           invocation_id, execution_id, workspace_id, tool_name, tool_version,
           side_effect_semantics, arguments_json, resolved_regions_json,
           effect_admission_state, recovery_binding_state, recovery_binding_sha256,
           settlement_provenance,
           intent_at, settled_at, settlement_kind, settlement_json,
           observation_format_version, observation_json, observation_sha256
         ) VALUES
           ('inv_1', ?, ?, 'write', '1', 'Idempotent', ?, '[]', 'MayHaveStarted', 'Bound', ?, 'Ordinary',
            '2026-12-11T12:00:01.050Z', '2026-12-11T12:00:01.180Z', 'Success', '{"_tag":"Success"}',
            'p4-canonical-tool-observation-v1', ?, ?),
           ('inv_2', ?, ?, 'shell', '1', 'NonIdempotent', ?, '[]', 'MayHaveStarted', 'Bound', ?, 'Ordinary',
            '2026-12-11T12:00:01.250Z', '2026-12-11T12:00:02.350Z', 'ExpectedFailure', '{"_tag":"ExpectedFailure"}',
            'p4-canonical-tool-observation-v1', ?, ?)`,
        [
          EXEC_ID,
          ROOT_WS,
          writeArgs,
          "c".repeat(64),
          writeObs,
          "a".repeat(64),
          EXEC_ID,
          ROOT_WS,
          shellArgs,
          "d".repeat(64),
          shellObs,
          "b".repeat(64),
        ],
      );

      // Formation proposal + fulfillment linked to CHILD_WS
      yield* sql.unsafe(
        `INSERT INTO formation_proposals (
           proposal_id, parent_workspace_id, proposal_json, revision, state, created_at, updated_at
         ) VALUES (?, ?, '{}', 1, 'Approved', '2026-12-11T12:00:04.500Z', '2026-12-11T12:00:05.000Z')`,
        [PROPOSAL_ID, ROOT_WS],
      );
      yield* sql.unsafe(
        `INSERT INTO formation_fulfillments (
           proposal_id, proposal_revision, expected_child_workspace_id,
           expected_initial_work_id, state, typed_block, last_attempt_at, revision
         ) VALUES (?, 1, ?, NULL, 'Applied', NULL, '2026-12-11T12:00:05.000Z', 1)`,
        [PROPOSAL_ID, CHILD_WS],
      );

      // Session entries for ToolResult and ControlResult
      yield* sql.unsafe(
        `INSERT INTO session_entries (
           session_id, sequence, entry_kind, item_type, schema_version,
           context_epoch, payload_json, created_at, source_kind, source_ref, content_hash
         ) VALUES
           (?, 0, 'Observation', 'ToolResult', 2, 0, ?, '2026-12-11T12:00:01.190Z', 'AgentLoopAction', 'obs_write', 'ch1'),
           (?, 1, 'Observation', 'ToolResult', 2, 0, ?, '2026-12-11T12:00:02.360Z', 'AgentLoopAction', 'obs_shell', 'ch2'),
           (?, 2, 'Observation', 'ControlResult', 2, 0, ?, '2026-12-11T12:00:04.650Z', 'AgentLoopAction', 'obs_propose', 'ch3')`,
        [
          SESSION_ID,
          JSON.stringify({
            _tag: "ToolResult",
            callRef: "call_write",
            toolName: "write",
            status: "Succeeded",
            outputText: '{"written":true,"created":true,"byteSize":58}',
          }),
          SESSION_ID,
          JSON.stringify({
            _tag: "ToolResult",
            callRef: "call_shell",
            toolName: "shell",
            status: "Failed",
            outputText: JSON.stringify({
              exitCode: 2,
              stdout: "Running suite...",
              stderr: "AssertionError: expected 1 to be 2",
              truncated: false,
            }),
          }),
          SESSION_ID,
          JSON.stringify({
            _tag: "ControlResult",
            callRef: "call_propose",
            actionKind: "propose_workspace",
            status: "Succeeded",
            disposition: "Applied",
            outputText: `ProposalRecorded(${PROPOSAL_ID}); awaiting a human RecordDecision (Approve/Reject/Modify)`,
            canonicalRefs: [PROPOSAL_ID],
          }),
        ],
      );
      yield* sql.unsafe("PRAGMA foreign_keys = ON");

      const traces = yield* loadConversationTurnTraces(sql, [EXEC_ID]);
      return traces.get(EXEC_ID);
    });

    const trace = await Effect.runPromise(
      program.pipe(Effect.provide(sqliteLayer({ filename: dbPath }))),
    );

    expect(trace).toBeDefined();
    expect(trace?.hasReasoning).toBe(true);
    expect(trace?.toolCalls).toHaveLength(3);

    const writeCall = trace?.toolCalls[0];
    expect(writeCall?.toolName).toBe("write");
    expect(writeCall?.filePath).toBe("src/server.ts");
    expect(writeCall?.summary).toBe("src/server.ts");
    expect(writeCall?.summary).not.toContain("verySecretContent");
    expect(writeCall?.durationMs).toBe(130);
    expect(writeCall?.resultPreview).toContain('"written":true');

    const shellCall = trace?.toolCalls[1];
    expect(shellCall?.toolName).toBe("shell");
    expect(shellCall?.status).toBe("error");
    expect(shellCall?.exitCode).toBe(2);
    expect(shellCall?.durationMs).toBe(1100);
    expect(shellCall?.resultPreview).toContain("Running suite...");
    expect(shellCall?.resultPreview).toContain("AssertionError");

    const proposeCall = trace?.toolCalls[2];
    expect(proposeCall?.toolName).toBe("propose_workspace");
    expect(proposeCall?.status).toBe("done");
    expect(proposeCall?.durationMs).toBe(650);
    expect(proposeCall?.resultPreview).toContain(
      `ProposalRecorded(${PROPOSAL_ID})`,
    );
    expect(proposeCall?.proposalDetails).toEqual({
      proposalId: PROPOSAL_ID,
      proposalState: "Approved",
      childWorkspaceId: CHILD_WS,
      workspaceName: "Backend Worker",
      purpose: "Build backend APIs",
      ownedResponsibilities: ["HTTP handlers", "SQLite queries"],
      includes: ["src/api/**"],
      excludes: ["docs/**"],
      rationale: "Isolate backend changes",
      initialPrompt: expect.stringContaining("END_OF_PROMPT"),
    });

    // Chronological interleaving across thinking and tool calls
    expect(trace?.steps).toEqual([
      { kind: "thinking", text: "First write the server file." },
      { kind: "tool", toolIndex: 0 },
      { kind: "thinking", text: "Now run the test command." },
      { kind: "tool", toolIndex: 1 },
      { kind: "thinking", text: "Propose a child workspace." },
      { kind: "tool", toolIndex: 2 },
      { kind: "thinking", text: "Proposal submitted." },
    ]);
  });

  it("projects child_report senderKind/senderLabel in transcript views and permissionMode/permissionCeiling/isolationRoot in workspace-detail", async () => {
    const dbPath = makeTempDb();
    const layer = buildTestSingleWorkspaceLayer({ databaseFile: dbPath });
    const program = Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* seedBaseProject(sql);

      // Configure root permission mode = Ask, child configured = Bypass (clamped by parent ceiling = Ask!)
      yield* sql.unsafe(
        `INSERT INTO workspace_permission_modes (
           workspace_id, project_id, mode, human_locked, revision, updated_at, updated_by, reason
         ) VALUES (?, ?, 'Ask', 0, 1, '2026-12-11T12:00:00.000Z', 'user:local', 'root ceiling'),
                  (?, ?, 'Bypass', 0, 1, '2026-12-11T12:00:00.000Z', 'user:local', 'child requested')`,
        [ROOT_WS, PROJECT_ID, CHILD_WS, PROJECT_ID],
      );

      // Seed human messages on ROOT_WS:
      // 1) Normal human message
      // 2) Child report from CHILD_WS via workspace:<childId>
      // 3) Child report detected via [Child Report] body prefix
      yield* sql.unsafe(
        `INSERT INTO human_messages (
           message_id, project_id, root_workspace_id, human_principal,
           body_ref, command_id, fingerprint, state, created_at
         ) VALUES
           ('msg_human', ?, ?, 'user:local', 'Hello root', 'cmd_1', 'fp_1', 'Pending', '2026-12-11T12:00:01.000Z'),
           ('msg_child_ws', ?, ?, ?, 'Finished API work', 'cmd_2', 'fp_2', 'Pending', '2026-12-11T12:00:02.000Z'),
           ('msg_child_prefix', ?, ?, 'system:reporter', '[Child Report] All checks passed', 'cmd_3', 'fp_3', 'Pending', '2026-12-11T12:00:03.000Z')`,
        [
          PROJECT_ID,
          ROOT_WS,
          PROJECT_ID,
          ROOT_WS,
          `workspace:${CHILD_WS}`,
          PROJECT_ID,
          ROOT_WS,
        ],
      );
      // Seed parent directive on CHILD_WS (should remain ParentWorkspace!)
      yield* sql.unsafe(
        `INSERT INTO human_messages (
           message_id, project_id, root_workspace_id, human_principal,
           body_ref, command_id, fingerprint, state, created_at
         ) VALUES ('msg_parent', ?, ?, ?, 'Implement route', 'cmd_4', 'fp_4', 'Pending', '2026-12-11T12:00:04.000Z')`,
        [PROJECT_ID, CHILD_WS, `workspace:${ROOT_WS}`],
      );

      const query = yield* ProjectionQueryPort;
      const rootPage = yield* query.query<
        { workspaceId: WorkspaceId; limit: number; conversationOnly: boolean },
        TranscriptRes
      >("transcript", {
        workspaceId: ROOT_WS,
        limit: 20,
        conversationOnly: true,
      });
      const rootLegacy = yield* query.query<
        { workspaceId: WorkspaceId; limit: number },
        TranscriptRes
      >("transcript", { workspaceId: ROOT_WS, limit: 20 });
      const childPage = yield* query.query<
        { workspaceId: WorkspaceId; limit: number; conversationOnly: boolean },
        TranscriptRes
      >("transcript", {
        workspaceId: CHILD_WS,
        limit: 20,
        conversationOnly: true,
      });
      const childDetail = yield* query.query<
        { workspaceId: WorkspaceId },
        WorkspaceDetailRes
      >("workspace-detail", { workspaceId: CHILD_WS });

      return {
        rootPage: rootPage.value,
        rootLegacy: rootLegacy.value,
        childPage: childPage.value,
        childDetail: childDetail.value,
      };
    });

    const out = await Effect.runPromise(program.pipe(Effect.provide(layer)));

    for (const transcript of [out.rootPage, out.rootLegacy]) {
      const turns = transcript.entries.filter(
        (
          e,
        ): e is Extract<
          TranscriptRes["entries"][number],
          { kind: "HumanConversationTurn" }
        > => e.kind === "HumanConversationTurn",
      );
      const byId = new Map(turns.map((t) => [t.messageId, t]));
      expect(byId.get("msg_human")?.senderKind).toBe("Human");
      expect(byId.get("msg_child_ws")?.senderKind).toBe("child_report");
      expect(byId.get("msg_child_ws")?.senderLabel).toBe("Backend Worker");
      expect(byId.get("msg_child_prefix")?.senderKind).toBe("child_report");
    }

    const childTurn = out.childPage.entries[0];
    expect(childTurn?.kind).toBe("HumanConversationTurn");
    if (
      childTurn?.kind === "HumanConversationTurn" &&
      "senderKind" in childTurn
    ) {
      expect(childTurn.senderKind).toBe("ParentWorkspace");
      expect(childTurn.senderLabel).toBe("Root");
    }

    expect(out.childDetail.isolationRoot).toEqual({
      _tag: "IsolatedGitWorktree",
      worktreePath: "/tmp/repo-wt",
      branchName: "arbor/child",
      baseCommitSha: "c".repeat(40),
    });
    expect(out.childDetail.responsibilityScope).toEqual({
      allowedWriteGlobs: ["src/api/**"],
    });
    expect(out.childDetail.permissionMode).toBe("Ask");
    expect(out.childDetail.permissionCeiling).toBe("Ask");
  });
});
