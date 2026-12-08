import { createHash } from "node:crypto";
import {
  CommandGateway,
  newUuid7,
  semanticRequestFingerprint,
  type VerifiedRuntimeCommandAuthority,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  type CommandSubmissionContext,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  type AdmitExecutionPayload,
  runExecution,
} from "@arbor/execution-runtime";
import type { CanonicalProviderEvent } from "@arbor/ports";
import { BlobStorePort } from "@arbor/ports";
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
import { ensureLegacyProjectResourceSourceFixture } from "../../../tests/support/legacy-project-resource-source.js";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { buildTestSingleWorkspaceLayer } from "./support/test-composition.js";

const admitInboxExecution = (
  workspaceId: WorkspaceId,
  executionId: ExecutionId,
  entryKey: string,
  commandId: CommandId,
) =>
  Effect.gen(function* () {
    const gateway = yield* CommandGateway;
    const actor = parse(Actor)("user:i0");
    const cmdContext: CommandSubmissionContext = {
      _tag: "System",
      principal,
      causationRef: "i0-durable",
    };
    const payload: AdmitExecutionPayload = {
      _tag: "WorkspaceMain",
      executionId,
      workspaceId,
      episode: {
        _tag: "InboxEpisode",
        entryKey,
        inputKind: "Message",
      },
    };
    const authority: VerifiedRuntimeCommandAuthority = {
      _tag: "AdmitExecutionAuthority",
      submissionOrigin: "System",
      principal,
      commandId,
      semanticRequestFingerprint: semanticRequestFingerprint({
        commandType: "AdmitExecution",
        projectId,
        actor,
        schemaVersion: "1",
        payload,
      }),
      projectId,
      commandKind: "AdmitExecution",
      workspaceId,
      bindingKind: "WorkspaceMain",
    };
    return yield* gateway.execute(
      {
        commandType: "AdmitExecution",
        commandId,
        projectId,
        actor,
        issuedAt: "t",
        payload,
      },
      cmdContext,
      authority,
    );
  });

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789c1");
const parentWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const childWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789c2",
);
const parentSessionId = parse(SessionId)(
  "ses_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const childSessionId = parse(SessionId)(
  "ses_018f2b3c-4d5e-7abc-8def-0123456789c2",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789c1");
const parentWorkId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789c2");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const parentExecutionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789c2",
);
const principal = parse(Principal)("worker:i0");
const body = "The requested analysis is complete.";
const invalidRootReportBody = "root-report-must-fail-closed-i0-20260927";
let fixtureFactory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;
let fixture:
  | ReturnType<NonNullable<typeof fixtureFactory>["create"]>
  | undefined;

beforeAll(async () => {
  fixtureFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".i0-send-message-current-schema-",
  });
}, 120_000);

beforeEach(() => {
  if (fixtureFactory === undefined)
    throw new Error("Current schema factory is missing");
  fixture = fixtureFactory.create();
});

afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
});

afterAll(() => {
  fixtureFactory?.cleanup();
  fixtureFactory = undefined;
});

interface DurableIntegrationResult {
  readonly settlement: {
    readonly _tag: string;
    readonly result?: { readonly _tag: string };
  };
  readonly invalidSettlement: { readonly _tag: string };
  readonly invalidControlResult: string;
  readonly message:
    | {
        readonly message_id: string;
        readonly sender_workspace_id: string;
        readonly recipient_workspace_id: string;
        readonly kind: string;
        readonly body_ref: string;
        readonly correlation_id: string | null;
      }
    | undefined;
  readonly messageCount: number;
  readonly inbox: ReadonlyArray<{
    readonly workspace_id: string;
    readonly entry_key: string;
    readonly kind: string;
  }>;
  readonly sentEvents: ReadonlyArray<{
    readonly event_type: string;
    readonly caused_by_command_id: string | null;
  }>;
  readonly toolInvocations: ReadonlyArray<{ readonly invocation_id: string }>;
  readonly providerTurnId: string | undefined;
  readonly content: string;
  readonly invalidBodyLookup: string;
}

const reportTurn: ReadonlyArray<CanonicalProviderEvent> = [
  {
    _tag: "ToolCallProposed",
    callRef: "report-call",
    toolName: "escalate",
    argumentsJson: JSON.stringify({
      category: "NeedDecision",
      summary: body,
      triedSummary: "Completed initial analysis.",
    }),
  },
  { _tag: "TurnCompleted", finishReason: "ToolCall" },
];

const waitTurn: ReadonlyArray<CanonicalProviderEvent> = [
  { _tag: "TextDelta", text: "Escalation submitted." },
  { _tag: "TurnCompleted", finishReason: "Stop" },
];

const invalidRootReportTurn: ReadonlyArray<CanonicalProviderEvent> = [
  {
    _tag: "ToolCallProposed",
    callRef: "root-report-call",
    toolName: "escalate",
    argumentsJson: JSON.stringify({
      category: "NeedDecision",
      summary: invalidRootReportBody,
      triedSummary: "Root escalation validation.",
    }),
  },
  { _tag: "TurnCompleted", finishReason: "ToolCall" },
];

const rootRecoveryWaitTurn: ReadonlyArray<CanonicalProviderEvent> = [
  { _tag: "TextDelta", text: "No parent workspace; handled locally." },
  { _tag: "TurnCompleted", finishReason: "Stop" },
];

describe("I0 SendMessage durable integration", () => {
  it.effect(
    "persists valid SendMessage and returns an invalid root Report to the agent as useful feedback",
    () =>
      Effect.gen(function* () {
        if (fixture === undefined)
          throw new Error("Current schema fixture is missing");
        const app = buildTestSingleWorkspaceLayer({
          databaseFile: fixture.databaseFilename,
          providerTurns: [
            reportTurn,
            waitTurn,
            invalidRootReportTurn,
            rootRecoveryWaitTurn,
          ],
        });

        const result = yield* Effect.provide(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                  [
                    projectId,
                    "I0 communication",
                    parentWorkspaceId,
                    "{}",
                    0,
                    "{}",
                    "local",
                    "Open",
                    0,
                    "t",
                    "t",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
                  [
                    parentSessionId,
                    "WorkspacePrimary",
                    parentWorkspaceId,
                    0,
                    "t",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
                  [
                    childSessionId,
                    "WorkspacePrimary",
                    childWorkspaceId,
                    0,
                    "t",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
                  [
                    parentWorkspaceId,
                    projectId,
                    "parent",
                    "{}",
                    0,
                    "{}",
                    0,
                    "{}",
                    parentSessionId,
                    "{}",
                    0,
                    0,
                    "Active",
                    "t",
                    "t",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                  [
                    childWorkspaceId,
                    projectId,
                    parentWorkspaceId,
                    "child",
                    "{}",
                    0,
                    "{}",
                    0,
                    "{}",
                    childSessionId,
                    workId,
                    "{}",
                    0,
                    0,
                    "Active",
                    "t",
                    "t",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO works (work_id, project_id, workspace_id, objective, why, constraints, completion_expectation, verification_mission, provenance, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                  [
                    workId,
                    projectId,
                    childWorkspaceId,
                    "Report a finding",
                    "I0 durable communication",
                    "[]",
                    "Report sent",
                    "{}",
                    "{}",
                    "Open",
                    0,
                    "t",
                    "t",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO works (work_id, project_id, workspace_id, objective, why, constraints, completion_expectation, verification_mission, provenance, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                  [
                    parentWorkId,
                    projectId,
                    parentWorkspaceId,
                    "Handle child reports",
                    "I0 fail-closed integration",
                    "[]",
                    "Report received",
                    "{}",
                    "{}",
                    "Open",
                    0,
                    "t",
                    "t",
                  ],
                );
                yield* sql.unsafe(
                  "UPDATE workspaces SET current_work_id = ? WHERE workspace_id = ?",
                  [parentWorkId, parentWorkspaceId],
                );
              }),
            );
            yield* ensureLegacyProjectResourceSourceFixture();

            yield* admitInboxExecution(
              childWorkspaceId,
              executionId,
              "child-escalation:1",
              parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789d1"),
            );
            const settlement = yield* runExecution(
              executionId,
              { _tag: "InputArrived" },
              principal,
            );
            yield* admitInboxExecution(
              parentWorkspaceId,
              parentExecutionId,
              "parent-escalation:1",
              parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789d2"),
            );
            const invalidSettlement = yield* runExecution(
              parentExecutionId,
              { _tag: "InputArrived" },
              principal,
            );

            const messages = yield* sql.unsafe<{
              message_id: string;
              sender_workspace_id: string;
              recipient_workspace_id: string;
              kind: string;
              body_ref: string;
              correlation_id: string | null;
            }>("SELECT * FROM messages");
            const inbox = yield* sql.unsafe<{
              workspace_id: string;
              entry_key: string;
              kind: string;
            }>("SELECT workspace_id, entry_key, kind FROM inbox_entries");
            const sentEvents = yield* sql.unsafe<{
              event_type: string;
              caused_by_command_id: string | null;
            }>(
              "SELECT event_type, caused_by_command_id FROM domain_events WHERE event_type = 'MessageSent'",
            );
            const toolInvocations = yield* sql.unsafe<{
              invocation_id: string;
            }>("SELECT invocation_id FROM tool_invocations");
            const turns = yield* sql.unsafe<{ provider_turn_id: string }>(
              "SELECT provider_turn_id FROM provider_turns ORDER BY started_at",
            );
            const invalidControlResults = yield* sql.unsafe<{
              payload_json: string;
            }>(
              "SELECT payload_json FROM session_entries WHERE session_id = ? AND item_type = 'ControlResult' ORDER BY sequence",
              [parentSessionId],
            );
            const message = messages[0];
            const content = yield* (yield* BlobStorePort).get(
              message?.body_ref ?? "",
            );
            const invalidBodyLookup = yield* Effect.exit(
              (yield* BlobStorePort).get(
                createHash("sha256")
                  .update(invalidRootReportBody)
                  .digest("hex"),
              ),
            );
            return {
              settlement,
              invalidSettlement,
              invalidControlResult:
                invalidControlResults[0]?.payload_json ?? "{}",
              message,
              messageCount: messages.length,
              inbox,
              sentEvents,
              toolInvocations,
              providerTurnId: turns[0]?.provider_turn_id,
              content: new TextDecoder().decode(content),
              invalidBodyLookup: invalidBodyLookup._tag,
            };
          }),
          app,
        ) as unknown as Effect.Effect<DurableIntegrationResult, unknown, never>;

        expect(result.settlement).toMatchObject({
          _tag: "Completed",
        });
        expect(result.invalidSettlement).toMatchObject({
          _tag: "Completed",
        });
        expect(JSON.parse(result.invalidControlResult)).toMatchObject({
          _tag: "ControlResult",
          callRef: "root-report-call",
          status: "Failed",
          disposition: "ModelUsable:action/not-applicable",
          outputText: expect.stringContaining("W2W:NotDirectParentChildEdge"),
        });
        expect(result.invalidBodyLookup).toBe("Failure");
        expect(result.messageCount).toBe(1);
        expect(result.message).toMatchObject({
          sender_workspace_id: childWorkspaceId,
          recipient_workspace_id: parentWorkspaceId,
          kind: "DecisionRequest",
          correlation_id: null,
        });
        expect(JSON.parse(result.content)).toMatchObject({
          category: "NeedDecision",
          summary: body,
          triedSummary: "Completed initial analysis.",
        });
        expect(result.message?.body_ref).toMatch(/^[a-f0-9]{64}$/);
        expect(result.inbox).toEqual([
          {
            workspace_id: parentWorkspaceId,
            entry_key: `msg:${result.message?.message_id}`,
            kind: "Message",
          },
        ]);
        expect(result.sentEvents).toHaveLength(1);
        const occurrence = `${result.providerTurnId}:0`;
        expect(result.message?.message_id).toBe(
          `msg_${newUuid7("escalate-message", occurrence)}`,
        );
        expect(result.sentEvents[0]?.caused_by_command_id).toBe(
          `cmd_${newUuid7("escalate-message-command", occurrence)}`,
        );
        expect(result.toolInvocations).toEqual([]);
      }),
    120_000,
  );
});
