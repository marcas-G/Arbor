import { evaluateExternalWakeGuard } from "@arbor/agent-runtime";
import {
  type CommandGatewayService,
  newUuid7,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  MessageId,
  Principal,
  type ProjectId,
  parse,
  type WorkspaceId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  type ClockService,
  type CpuIrqStoreService,
  type CpuRunStoreService,
  sha256Hex,
  type TransactionPortService,
} from "@arbor/ports";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

const WORKSPACE_PRINCIPAL_PREFIX = "workspace:";
const CHILD_REPORT_PREFIX = "[Child Report]";
const LEGACY_CHILD_REPORT_PREFIX = "[Child Conversation ";
const MAX_REPORT_BODY_CHARS = 7800;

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

const isChildReportBody = (bodyRef: string): boolean => {
  const trimmed = bodyRef.trimStart();
  return (
    trimmed.startsWith(CHILD_REPORT_PREFIX) ||
    trimmed.startsWith(LEGACY_CHILD_REPORT_PREFIX)
  );
};

const formatReportBody = (row: SettledChildConversationRow): string => {
  const outcome = row.job_state === "Answered" ? "Answered" : "NeedsAttention";
  const detail =
    row.job_state === "Answered"
      ? (row.response_body ?? "(empty response)")
      : `Attention required: ${row.attention_reason ?? "UnknownFailure"}`;
  const raw = [
    `${CHILD_REPORT_PREFIX} ${row.child_name} (${row.child_workspace_id}) — ${outcome}`,
    `Directive: ${row.message_id}`,
    "",
    detail,
  ].join("\n");
  return raw.length <= MAX_REPORT_BODY_CHARS
    ? raw
    : `${raw.slice(0, MAX_REPORT_BODY_CHARS - 1)}…`;
};

/**
 * After a child Workspace's ConversationResponseEpisode settles to `Answered`
 * or `NeedsAttention`, if the initiating message came from its direct Parent
 * (`human_principal = "workspace:<parentWorkspaceId>"`), deliver its completion
 * report as a visible parent conversation turn via `SubmitHumanMessage`
 * (`humanPrincipal = "workspace:<childWorkspaceId>"`) with a structured
 * `[Child Report]` body so the parent workspace wakes once to summarize or
 * proceed.
 *
 * Uses deterministic `messageId` and `commandId` derived from `job.messageId`
 * for idempotency across retries/replays, and enforces a strict loop guard:
 * NEVER re-reports if the settled turn itself was a child report or did not
 * originate from the child's direct parent.
 */
export const deliverChildConversationReports = (
  sweepRecords: ReadonlyArray<string>,
  deps: {
    readonly sql: SqlClient;
    readonly gateway: CommandGatewayService;
    readonly clock: Pick<ClockService, "now">;
    readonly principal?: Principal;
    readonly tx?: TransactionPortService;
    readonly cpuIrqs?: CpuIrqStoreService;
    readonly cpuRuns?: CpuRunStoreService;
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
      // Strict loop guard: never re-report a turn that is itself a child report.
      if (isChildReportBody(row.body_ref)) {
        continue;
      }
      if (!row.human_principal.startsWith(WORKSPACE_PRINCIPAL_PREFIX)) {
        continue;
      }
      const parentWorkspaceId = row.human_principal.slice(
        WORKSPACE_PRINCIPAL_PREFIX.length,
      ) as WorkspaceId;
      const childWorkspaceId = row.child_workspace_id as WorkspaceId;
      if (
        row.parent_workspace_id === null ||
        row.parent_workspace_id !== parentWorkspaceId ||
        parentWorkspaceId === childWorkspaceId
      ) {
        continue;
      }
      if (row.job_state !== "Answered" && row.job_state !== "NeedsAttention") {
        continue;
      }
      const projectId = row.project_id as ProjectId;
      const reportMessageId = parse(MessageId)(
        `msg_${newUuid7("child-conversation-report-msg", row.message_id)}`,
      );
      const reportCommandId = parse(CommandId)(
        `cmd_${newUuid7("child-conversation-report-cmd", row.message_id)}`,
      );
      const childPrincipal = parse(Principal)(
        `${WORKSPACE_PRINCIPAL_PREFIX}${childWorkspaceId}`,
      );
      const childActor = parse(Actor)(String(childPrincipal));
      const nowResult = yield* deps.clock.now().pipe(Effect.result);
      const issuedAt =
        nowResult._tag === "Success"
          ? nowResult.success
          : new Date().toISOString();
      const reportBody = formatReportBody(row);
      const dedupKey = sha256Hex(
        `settlement-report:${childWorkspaceId}:${row.message_id}`,
      );
      if (deps.tx !== undefined && deps.cpuIrqs !== undefined) {
        const tx = deps.tx;
        const cpuIrqs = deps.cpuIrqs;
        const cpuRuns = deps.cpuRuns;
        const guardOutcome = yield* tx
          .transact(
            Effect.gen(function* () {
              const currentFrontierEpoch =
                cpuRuns !== undefined
                  ? yield* cpuRuns.getWorkspaceFrontierEpoch(parentWorkspaceId)
                  : 0;
              const existingIrqs = yield* cpuIrqs.listPending(
                parentWorkspaceId,
                currentFrontierEpoch,
              );
              const decision = evaluateExternalWakeGuard(
                {
                  eventId: dedupKey,
                  kind: "SettlementReport",
                  sourceWorkspaceId: String(childWorkspaceId),
                  correlationId: row.message_id,
                  occurredAtMs: Date.parse(issuedAt) || Date.now(),
                  summary: reportBody.slice(0, 300),
                },
                {
                  currentFrontierEpoch,
                  waitCorrelationId: null,
                  watchedWorkspaceRefs: [],
                  existingIrqs,
                  consecutiveEmptyWakes: 0,
                  lastWakeAtMs: null,
                },
              );
              if (decision.action === "WAKE_NOW") {
                yield* cpuIrqs.enqueueIdempotent({
                  irqId: `irq_rep_${newUuid7("child-report-irq", row.message_id)}`,
                  workspaceId: parentWorkspaceId,
                  executionId: null,
                  originFrontierEpoch: currentFrontierEpoch,
                  priority: decision.priority,
                  sourceKind: "CHILD_DELIVER",
                  trust: {
                    trustLevel: "UNTRUSTED_DATA",
                    externalTainted: false,
                  },
                  dedupKey,
                  payloadMode: "INLINE",
                  inlineJson: JSON.stringify({
                    kind: "settlement_report",
                    childWorkspaceId,
                    childName: row.child_name,
                    directiveMessageId: row.message_id,
                    outcome: row.job_state,
                  }),
                  blobId: null,
                  previewText: reportBody.slice(0, 300),
                  payloadRegRef: null,
                  status: "PENDING",
                  createdAt: issuedAt,
                  consumedAt: null,
                });
              }
              return decision;
            }),
          )
          .pipe(Effect.result);
        if (
          guardOutcome._tag === "Success" &&
          (guardOutcome.success.action === "DROP_STALE_EPOCH" ||
            guardOutcome.success.action === "DROP_DUPLICATE" ||
            guardOutcome.success.action === "ESCALATE_PING_PONG_LIMIT")
        ) {
          continue;
        }
      }
      const payload = {
        messageId: reportMessageId,
        targetWorkspaceId: parentWorkspaceId,
        bodyRef: reportBody,
      };
      const outcome = yield* deps.gateway
        .execute(
          {
            commandType: "SubmitHumanMessage",
            commandId: reportCommandId,
            projectId,
            actor: childActor,
            issuedAt,
            causationRef: row.message_id,
            correlationRef: row.message_id,
            payload,
          },
          {
            _tag: "System",
            principal: childPrincipal,
            causationRef: `child-conversation-report:${row.message_id}`,
          },
          {
            _tag: "SubmitHumanMessageAuthority",
            submissionOrigin: "System",
            senderWorkspaceId: childWorkspaceId,
            principal: childPrincipal,
            commandId: reportCommandId,
            semanticRequestFingerprint: semanticRequestFingerprint({
              commandType: "SubmitHumanMessage",
              projectId,
              actor: childActor,
              schemaVersion: "1",
              payload,
            }),
            projectId,
            targetWorkspaceId: parentWorkspaceId,
            messageId: reportMessageId,
          },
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
