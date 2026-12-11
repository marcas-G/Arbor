import {
  type CommandGatewayService,
  newUuid7,
  sendMessagePlan,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  MessageId,
  type Principal,
  type ProjectId,
  parse,
  type WorkspaceId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import type { ClockService } from "@arbor/ports";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

const PARENT_WORKSPACE_PRINCIPAL_PREFIX = "workspace:";
const MAX_REPORT_BODY_CHARS = 3800;

interface SettledChildConversationRow {
  readonly message_id: string;
  readonly project_id: string;
  readonly child_workspace_id: string;
  readonly human_principal: string;
  readonly body_ref: string;
  readonly child_name: string;
  readonly parent_workspace_id: string | null;
  readonly job_state: string | null;
  readonly response_body: string | null;
  readonly attention_reason: string | null;
}

const settledMessageIdsFromSweep = (
  sweepRecords: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const record of sweepRecords) {
    let messageId: string | null = null;
    if (record.startsWith("answered:")) {
      messageId = record.slice("answered:".length);
    } else if (record.startsWith("needsattention:")) {
      messageId = record.slice("needsattention:".length);
    } else if (record.startsWith("attention:")) {
      messageId = record.slice("attention:".length);
    }
    if (messageId !== null && messageId.length > 0 && !seen.has(messageId)) {
      seen.add(messageId);
      result.push(messageId);
    }
  }
  return result;
};

const formatReportBody = (row: SettledChildConversationRow): string => {
  const outcome = row.job_state === "Answered" ? "Answered" : "NeedsAttention";
  const detail =
    row.job_state === "Answered"
      ? (row.response_body ?? "(empty response)")
      : `Attention required: ${row.attention_reason ?? "UnknownFailure"}`;
  const raw = `[Child Conversation ${outcome}] ${row.child_name} (${row.child_workspace_id}) finished directive ${row.message_id}:\n${detail}`;
  return raw.length <= MAX_REPORT_BODY_CHARS
    ? raw
    : `${raw.slice(0, MAX_REPORT_BODY_CHARS - 1)}…`;
};

/**
 * After a child Workspace's ConversationResponseEpisode settles to `Answered`
 * or `NeedsAttention`, if the initiating message came from its direct Parent
 * (`human_principal = "workspace:<parentWorkspaceId>"`), deliver an idempotent
 * `SendMessage(kind: "Report")` back to the Parent Workspace.
 *
 * Uses deterministic `messageId` and `commandId` derived from `job.messageId`
 * so retries/replays converge with zero duplicate messages, and `kind: "Report"`
 * does not trigger unsolicited re-evaluation ping-pong loops.
 */
export const deliverChildConversationReports = (
  sweepRecords: ReadonlyArray<string>,
  deps: {
    readonly sql: SqlClient;
    readonly gateway: CommandGatewayService;
    readonly clock: Pick<ClockService, "now">;
    readonly principal: Principal;
  },
): Effect.Effect<ReadonlyArray<string>, never, never> =>
  Effect.gen(function* () {
    const messageIds = settledMessageIdsFromSweep(sweepRecords);
    if (messageIds.length === 0) return [];
    const delivered: string[] = [];
    for (const messageId of messageIds) {
      const rowsResult = yield* withSerializedSqliteRead(
        deps.sql,
        deps.sql.unsafe<SettledChildConversationRow>(
          `SELECT hm.message_id,
                  hm.project_id,
                  hm.root_workspace_id AS child_workspace_id,
                  hm.human_principal,
                  hm.body_ref,
                  w.name AS child_name,
                  w.parent_workspace_id,
                  j.state AS job_state,
                  j.response_body,
                  j.attention_reason
             FROM human_messages hm
             JOIN workspaces w
               ON w.workspace_id = hm.root_workspace_id
             LEFT JOIN conversation_response_jobs j
               ON j.message_id = hm.message_id
            WHERE hm.message_id = ?
            LIMIT 1`,
          [messageId],
        ),
      ).pipe(Effect.result);
      if (rowsResult._tag === "Failure") continue;
      const row = rowsResult.success[0];
      if (row === undefined) continue;
      if (!row.human_principal.startsWith(PARENT_WORKSPACE_PRINCIPAL_PREFIX)) {
        continue;
      }
      const parentWorkspaceId = row.human_principal.slice(
        PARENT_WORKSPACE_PRINCIPAL_PREFIX.length,
      ) as WorkspaceId;
      if (
        row.parent_workspace_id === null ||
        row.parent_workspace_id !== parentWorkspaceId
      ) {
        continue;
      }
      if (row.job_state !== "Answered" && row.job_state !== "NeedsAttention") {
        continue;
      }
      const childWorkspaceId = row.child_workspace_id as WorkspaceId;
      const projectId = row.project_id as ProjectId;
      const reportMessageId = parse(MessageId)(
        `msg_${newUuid7("child-conversation-report-msg", row.message_id)}`,
      );
      const reportCommandId = parse(CommandId)(
        `cmd_${newUuid7("child-conversation-report-cmd", row.message_id)}`,
      );
      const actor = parse(Actor)(String(deps.principal));
      const plan = sendMessagePlan({
        messageId: reportMessageId,
        commandId: reportCommandId,
        projectId,
        senderWorkspaceId: childWorkspaceId,
        principal: deps.principal,
        actor,
        message: {
          kind: "Report",
          recipientWorkspaceId: parentWorkspaceId,
          bodyRef: formatReportBody(row),
          correlationId: row.message_id,
          causationId: row.message_id,
          urgency: "Normal",
        },
      });
      const nowResult = yield* deps.clock.now().pipe(Effect.result);
      const issuedAt =
        nowResult._tag === "Success"
          ? nowResult.success
          : new Date().toISOString();
      const outcome = yield* deps.gateway
        .execute(
          {
            commandType: "SendMessage",
            commandId: reportCommandId,
            projectId,
            actor,
            issuedAt,
            causationRef: row.message_id,
            correlationRef: row.message_id,
            payload: plan.payload,
          },
          {
            _tag: "System",
            principal: deps.principal,
            causationRef: `child-conversation-report:${row.message_id}`,
          },
          plan.authority,
        )
        .pipe(Effect.result);
      if (
        outcome._tag === "Success" &&
        outcome.success.resolution._tag === "Committed"
      ) {
        delivered.push(`reported:${row.message_id}->${parentWorkspaceId}`);
      }
    }
    return delivered;
  });
