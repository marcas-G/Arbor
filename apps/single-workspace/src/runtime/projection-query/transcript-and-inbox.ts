import type {
  ConversationResponseStatus,
  ConversationTurnTrace,
  HumanConversationSenderKind,
} from "@arbor/api-contracts";
import {
  type ExecutionSettlement,
  settlementFingerprint,
  type WorkspaceId,
} from "@arbor/domain";
import {
  getCachedTableColumns,
  withSerializedSqliteRead,
} from "@arbor/persistence-sqlite";
import { sha256Hex } from "@arbor/ports";
import {
  type ConversationHistoryCursor,
  type ConversationHistoryPage,
  type CurrentWorkDeps,
  type DependencyViewDeps,
  type EffectiveFactsDeps,
  type InboxReconcileDeps,
  type InboxRowFact,
  type InboxViewDeps,
  projectionReadError,
  type SpecialistSettlementFact,
  type TranscriptDeps,
  type UsageDeps,
  type VerificationViewDeps,
  type WorkspaceDetailDeps,
} from "@arbor/projection-runtime";
import { Effect, Option } from "effect";
import { loadConversationTurnTraces } from "./conversation-turn-trace.js";
import type { buildIntegrityAndBaseReaders } from "./terminal-provider-integrity.js";
import {
  answeredVerificationFieldsOf,
  approvedToolHashFromManifest,
  type ConversationJobViewRow,
  chunkSqlParams,
  hasDispatchExecutorControlRouteInManifest,
  loadConversationFailureDiagnostics,
  loadLatestDiagnosticsByMessage,
  type ProjectionQueryServices,
  responseStatusOf,
} from "./types-and-helpers.js";
import { buildVerificationEvidenceLoaders } from "./verification-evidence-details.js";

const PARENT_WORKSPACE_PRINCIPAL_PREFIX = "workspace:";
const CHILD_REPORT_BODY_PREFIX = "[Child Report]";

const resolveSenderProvenance = (
  humanPrincipal: string,
  senderWorkspaceName: string | null,
  senderWorkspaceParentId: string | null,
  targetWorkspaceId: string,
  body: string,
): {
  readonly senderKind: HumanConversationSenderKind;
  readonly senderLabel?: string;
  readonly humanPrincipal: string;
} => {
  const isChildReportBody = body
    .trimStart()
    .startsWith(CHILD_REPORT_BODY_PREFIX);
  if (humanPrincipal.startsWith(PARENT_WORKSPACE_PRINCIPAL_PREFIX)) {
    const workspaceId = humanPrincipal.slice(
      PARENT_WORKSPACE_PRINCIPAL_PREFIX.length,
    );
    const label =
      senderWorkspaceName !== null && senderWorkspaceName.trim().length > 0
        ? senderWorkspaceName
        : workspaceId;
    const isChildOfTarget =
      senderWorkspaceParentId !== null &&
      senderWorkspaceParentId === targetWorkspaceId;
    if (isChildOfTarget || isChildReportBody) {
      return {
        senderKind: "child_report",
        ...(label.length > 0 ? { senderLabel: label } : {}),
        humanPrincipal,
      };
    }
    return {
      senderKind: "ParentWorkspace",
      ...(label.length > 0 ? { senderLabel: label } : {}),
      humanPrincipal,
    };
  }
  if (isChildReportBody) {
    const label =
      senderWorkspaceName !== null && senderWorkspaceName.trim().length > 0
        ? senderWorkspaceName
        : undefined;
    return {
      senderKind: "child_report",
      ...(label === undefined ? {} : { senderLabel: label }),
      humanPrincipal,
    };
  }
  return {
    senderKind: "Human",
    humanPrincipal,
  };
};

export const buildSecondaryViewDeps = (
  ctx: ProjectionQueryServices,
  readers: ReturnType<typeof buildIntegrityAndBaseReaders>,
  workspaceDetail: WorkspaceDetailDeps,
): {
  readonly currentWork: CurrentWorkDeps;
  readonly verification: VerificationViewDeps;
  readonly dependency: DependencyViewDeps;
  readonly transcript: TranscriptDeps;
  readonly usage: UsageDeps;
  readonly inboxView: InboxViewDeps;
  readonly effectiveFacts: EffectiveFactsDeps;
  readonly inboxReconcile: InboxReconcileDeps;
} => {
  const {
    sql,
    inTx,
    workspaces,
    works,
    executions,
    dependencies,
    verifications,
    evidence,
    acceptances,
    blobs,
    messages,
    executableApprovals,
    agentLoopSteps,
    providerTurns,
    localPlans,
    toolCatalog,
    catalogProjectId,
  } = ctx;

  const currentWork: CurrentWorkDeps = {
    findWorkspace: (workspaceId) => inTx(workspaces.findById(workspaceId)),
    findWork: (workId) => inTx(works.findById(workId)),
    findActiveMainExecution: (workspaceId) =>
      inTx(executions.findActiveMainByWorkspace(workspaceId)),
    ...(localPlans === undefined
      ? {}
      : { findWorkPlan: (workId) => inTx(localPlans.findByWork(workId)) }),
  };

  const verification: VerificationViewDeps = {
    findWork: (workId) => inTx(works.findById(workId)),
    listVerificationsByWork: (workId) => inTx(verifications.listByWork(workId)),
    listEvidenceByVerification: (verificationId) =>
      inTx(evidence.listByVerification(verificationId as never)),
    findAcceptanceByWorkRevision: (workId, targetWorkRevision) =>
      inTx(acceptances.findByWorkRevision(workId, targetWorkRevision)),
    ...buildVerificationEvidenceLoaders({ sql, inTx, blobs }),
  };

  const dependency: DependencyViewDeps = {
    listDependenciesByProject: (projectId) =>
      inTx(dependencies.listByProject(projectId)),
    listWorksByWorkspace: (workspaceId) =>
      inTx(works.listByWorkspace(workspaceId)),
    findWorkspace: (workspaceId) =>
      inTx(
        Effect.map(workspaces.findById(workspaceId), (found) =>
          Option.map(found, (workspace) => ({
            projectId: workspace.projectId,
          })),
        ),
      ),
  };

  const loadMessageDiagnostics = (messageIds: ReadonlyArray<string>) =>
    loadLatestDiagnosticsByMessage(sql, messageIds);

  const transcript: TranscriptDeps = {
    listSessionsByWorkspace: (workspaceId) =>
      inTx(
        Effect.gen(function* () {
          const rows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{ session_id: string }>(
              "SELECT session_id FROM sessions WHERE workspace_id = ? UNION SELECT s.session_id FROM sessions s JOIN executions e ON e.session_id = s.session_id WHERE e.workspace_id = ? ORDER BY session_id",
              [workspaceId, workspaceId],
            ),
          );
          return rows.map((row) => row.session_id as never);
        }),
      ),
    conversationTurns: (workspaceId) =>
      inTx(
        Effect.gen(function* () {
          const jobCols = yield* getCachedTableColumns(
            sql,
            "conversation_response_jobs",
          );
          const verifySelect = jobCols.has("verification_id")
            ? ", job.verification_id, job.verification_verdict, job.verification_rework_count"
            : "";
          const rows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<
              ConversationJobViewRow & {
                message_id: string;
                human_principal: string;
                sender_workspace_name: string | null;
                sender_workspace_parent_id: string | null;
                body_ref: string;
                created_at: string;
                response_body: string | null;
                response_updated_at: string | null;
              }
            >(
              `SELECT hm.message_id, hm.human_principal,
                 sender_ws.name AS sender_workspace_name,
                 sender_ws.parent_workspace_id AS sender_workspace_parent_id,
                 hm.body_ref, hm.created_at,
                 job.state AS job_state, job.revision AS job_revision,
                 job.active_execution_id, job.next_attempt_no,
                 job.next_eligible_at, job.attention_reason,
                 job.response_execution_id, job.response_body,
                 job.updated_at AS response_updated_at${verifySelect}
               FROM human_messages hm
               LEFT JOIN workspaces sender_ws
                 ON hm.human_principal = 'workspace:' || sender_ws.workspace_id
               LEFT JOIN conversation_response_jobs job
                 ON job.message_id = hm.message_id
               WHERE hm.root_workspace_id = ?
               ORDER BY hm.created_at ASC, hm.message_id ASC`,
              [workspaceId],
            ),
          );
          const diagnosticMessageIds = rows
            .filter(
              (row) =>
                row.job_state === "NeedsAttention" ||
                row.job_state === "RetryScheduled",
            )
            .map((row) => row.message_id);
          const diagnosticsByMessage =
            yield* loadMessageDiagnostics(diagnosticMessageIds);
          const diagnostics = yield* loadConversationFailureDiagnostics(
            sql,
            rows,
          );
          const tracesByExecution = yield* loadConversationTurnTraces(
            sql,
            rows.flatMap((row) =>
              row.job_state === "Answered" && row.response_execution_id !== null
                ? [row.response_execution_id]
                : [],
            ),
          );
          const turns: Array<{
            kind: "HumanConversationTurn" | "AssistantConversationTurn";
            messageId?: string;
            executionId?: string;
            body: string;
            occurredAt: string;
            responseStatus?: ConversationResponseStatus;
            senderKind?: HumanConversationSenderKind;
            senderLabel?: string;
            humanPrincipal?: string;
            trace?: ConversationTurnTrace;
            verificationId?: string;
            verificationVerdict?: "Pass" | "Fail" | "Unknown";
            verificationReworkCount?: number;
          }> = [];
          for (const row of rows) {
            const responseStatus = responseStatusOf(
              row,
              diagnosticsByMessage.get(row.message_id),
              diagnostics.get(row.message_id),
            );
            const provenance = resolveSenderProvenance(
              row.human_principal,
              row.sender_workspace_name,
              row.sender_workspace_parent_id,
              String(workspaceId),
              row.body_ref,
            );
            turns.push({
              kind: "HumanConversationTurn",
              messageId: row.message_id,
              body: row.body_ref,
              occurredAt: row.created_at,
              ...provenance,
              ...(responseStatus === undefined ? {} : { responseStatus }),
            });
            if (
              row.job_state === "Answered" &&
              row.response_updated_at !== null &&
              row.response_body !== null
            ) {
              const executionId = row.response_execution_id ?? "";
              const trace = tracesByExecution.get(executionId);
              turns.push({
                kind: "AssistantConversationTurn",
                executionId,
                body: row.response_body,
                occurredAt: row.response_updated_at,
                messageId: row.message_id,
                ...(trace === undefined ? {} : { trace }),
                ...answeredVerificationFieldsOf(responseStatus),
              });
            }
          }
          return turns as never;
        }),
      ),
    conversationHistoryPage: (workspaceId, before, limit) =>
      inTx(
        Effect.gen(function* () {
          const safeLimit = Number.isFinite(limit)
            ? Math.min(Math.max(1, Math.floor(limit)), 500)
            : 50;
          const beforeClause =
            before === null
              ? ""
              : `WHERE occurred_at < ?
                  OR (occurred_at = ? AND (
                    message_id < ?
                    OR (message_id = ? AND turn_order < ?)
                  ))`;
          const beforeParams =
            before === null
              ? []
              : [
                  before.occurredAt,
                  before.occurredAt,
                  before.messageId,
                  before.messageId,
                  before.turnOrder,
                ];
          const rows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{
              message_id: string;
              execution_id: string | null;
              turn_kind: "human" | "assistant";
              turn_order: 0 | 1;
              body: string;
              occurred_at: string;
              human_principal: string | null;
              sender_workspace_name: string | null;
              sender_workspace_parent_id: string | null;
            }>(
              `WITH turns AS (
                 SELECT
                   hm.message_id,
                   NULL AS execution_id,
                   'human' AS turn_kind,
                   0 AS turn_order,
                   hm.body_ref AS body,
                   hm.created_at AS occurred_at,
                   hm.human_principal AS human_principal,
                   sender_ws.name AS sender_workspace_name,
                   sender_ws.parent_workspace_id AS sender_workspace_parent_id
                 FROM human_messages hm
                 LEFT JOIN workspaces sender_ws
                   ON hm.human_principal = 'workspace:' || sender_ws.workspace_id
                 WHERE hm.root_workspace_id = ?
                 UNION ALL
                 SELECT
                   hm.message_id,
                   job.response_execution_id AS execution_id,
                   'assistant' AS turn_kind,
                   1 AS turn_order,
                   job.response_body AS body,
                   job.updated_at AS occurred_at,
                   NULL AS human_principal,
                   NULL AS sender_workspace_name,
                   NULL AS sender_workspace_parent_id
                 FROM human_messages hm
                 JOIN conversation_response_jobs job
                   ON job.message_id = hm.message_id
                 WHERE hm.root_workspace_id = ?
                   AND job.state = 'Answered'
                   AND job.response_execution_id IS NOT NULL
                   AND job.response_body IS NOT NULL
               )
               SELECT
                 message_id,
                 execution_id,
                 turn_kind,
                 turn_order,
                 body,
                 occurred_at,
                 human_principal,
                 sender_workspace_name,
                 sender_workspace_parent_id
               FROM turns
               ${beforeClause}
               ORDER BY occurred_at DESC, message_id DESC, turn_order DESC
               LIMIT ?`,
              [workspaceId, workspaceId, ...beforeParams, safeLimit + 1],
            ),
          );
          const hasMore = rows.length > safeLimit;
          const pageRows = rows.slice(0, safeLimit);
          const oldest = pageRows[pageRows.length - 1];
          const messageIds = [
            ...new Set(pageRows.map((row) => row.message_id)),
          ];
          const pageJobCols = yield* getCachedTableColumns(
            sql,
            "conversation_response_jobs",
          );
          const pageVerifySelect = pageJobCols.has("verification_id")
            ? ", verification_id, verification_verdict, verification_rework_count"
            : "";
          const jobRows =
            messageIds.length === 0
              ? []
              : yield* withSerializedSqliteRead(
                  sql,
                  Effect.gen(function* () {
                    const collected: Array<ConversationJobViewRow> = [];
                    for (const chunk of chunkSqlParams(messageIds)) {
                      const batch = yield* sql.unsafe<ConversationJobViewRow>(
                        `SELECT message_id, state AS job_state,
                           revision AS job_revision, active_execution_id,
                           next_attempt_no, next_eligible_at, attention_reason,
                           response_execution_id${pageVerifySelect}
                         FROM conversation_response_jobs
                         WHERE message_id IN (${chunk.map(() => "?").join(",")})`,
                        chunk,
                      );
                      collected.push(...batch);
                    }
                    return collected;
                  }),
                );
          const diagnosticMessageIds = jobRows
            .filter(
              (row) =>
                row.job_state === "NeedsAttention" ||
                row.job_state === "RetryScheduled",
            )
            .map((row) => row.message_id);
          const diagnosticsByMessage =
            yield* loadMessageDiagnostics(diagnosticMessageIds);
          const diagnostics = yield* loadConversationFailureDiagnostics(
            sql,
            jobRows,
          );
          const statusByMessage = new Map(
            jobRows.map((row) => [
              row.message_id,
              responseStatusOf(
                row,
                diagnosticsByMessage.get(row.message_id),
                diagnostics.get(row.message_id),
              ),
            ]),
          );
          const tracesByExecution = yield* loadConversationTurnTraces(
            sql,
            pageRows.flatMap((row) =>
              row.turn_kind === "assistant" && row.execution_id !== null
                ? [row.execution_id]
                : [],
            ),
          );
          const turns = pageRows.reverse().map((row) => {
            if (row.turn_kind === "human") {
              const responseStatus = statusByMessage.get(row.message_id);
              const provenance =
                row.human_principal !== null
                  ? resolveSenderProvenance(
                      row.human_principal,
                      row.sender_workspace_name,
                      row.sender_workspace_parent_id,
                      String(workspaceId),
                      row.body,
                    )
                  : row.body.trimStart().startsWith(CHILD_REPORT_BODY_PREFIX)
                    ? { senderKind: "child_report" as const }
                    : { senderKind: "Human" as const };
              return {
                kind: "HumanConversationTurn" as const,
                messageId: row.message_id,
                body: row.body,
                occurredAt: row.occurred_at,
                ...provenance,
                ...(responseStatus === undefined ? {} : { responseStatus }),
              };
            }
            const executionId = row.execution_id ?? "";
            const trace = tracesByExecution.get(executionId);
            return {
              kind: "AssistantConversationTurn" as const,
              executionId,
              body: row.body,
              occurredAt: row.occurred_at,
              messageId: row.message_id,
              ...(trace === undefined ? {} : { trace }),
              ...answeredVerificationFieldsOf(
                statusByMessage.get(row.message_id),
              ),
            };
          });
          const oldestCursor: ConversationHistoryCursor | undefined =
            hasMore && oldest !== undefined
              ? {
                  occurredAt: oldest.occurred_at,
                  messageId: oldest.message_id,
                  turnOrder: oldest.turn_order,
                }
              : undefined;
          const page: ConversationHistoryPage = {
            turns,
            hasMore,
            ...(oldestCursor !== undefined ? { oldestCursor } : {}),
          };
          return page;
        }),
      ),
    listEntries: (sessionId, afterSequence, limit) =>
      inTx(
        Effect.gen(function* () {
          const safeLimit = Number.isFinite(limit)
            ? Math.min(Math.max(1, Math.floor(limit)), 1000)
            : 100;
          const rows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{
              session_id: string;
              sequence: number;
              entry_kind: string;
              payload_json: string;
              created_at: string;
            }>(
              "SELECT session_id, sequence, entry_kind, payload_json, created_at FROM session_entries WHERE session_id = ? AND sequence > ? ORDER BY sequence LIMIT ?",
              [sessionId, afterSequence, safeLimit],
            ),
          );
          return rows.map((row) => ({
            sessionId: row.session_id as never,
            sequence: Number(row.sequence),
            entryKind: row.entry_kind as never,
            payload: JSON.parse(row.payload_json) as unknown,
            createdAt: row.created_at,
          }));
        }),
      ),
    journalLastSequence: readers.journalLastSequence,
  };

  const usage: UsageDeps = {
    listUsageTurns: readers.listUsageTurns,
    listWorkspacesByProject: readers.listWorkspacesByProject,
  };

  const inboxView: InboxViewDeps = {
    listUnconsumedInbox: workspaceDetail.listUnconsumedInbox,
    listUnboundLegacyInbox:
      workspaceDetail.listUnboundLegacyInbox ?? (() => Effect.succeed([])),
    journalLastSequence: readers.journalLastSequence,
    projectIdOfWorkspace: readers.projectIdOfWorkspace,
    findExecutableApproval: (approvalId) =>
      inTx(executableApprovals.findById(approvalId)),
    findDomainApproval: (approvalId) =>
      ctx.actionApprovals === undefined
        ? Effect.succeed(Option.none())
        : inTx(ctx.actionApprovals.findById(approvalId)),
    findToolDefinitionHash: (approval) =>
      Effect.gen(function* () {
        const verified = yield* inTx(
          Effect.gen(function* () {
            const identity = {
              executionId: approval.executionId,
              logicalStepNo: approval.logicalStepNo,
              repairAttempt: approval.repairAttempt,
            };
            const stepOption = yield* agentLoopSteps.find(identity);
            if (Option.isNone(stepOption)) return null;
            const step = stepOption.value;
            if (
              step.state !== "ActionsInProgress" ||
              step.manifestId === undefined
            ) {
              return null;
            }
            const actions = yield* agentLoopSteps.listActions(identity);
            const manifestRecord = yield* providerTurns.findManifestByTurn(
              step.providerTurnId,
            );
            if (
              manifestRecord === null ||
              manifestRecord.manifestId !== step.manifestId
            ) {
              return null;
            }
            const matchingActions = actions.filter(
              (action) => action.actionIndex === approval.actionIndex,
            );
            if (
              matchingActions.length === 1 &&
              matchingActions[0] !== undefined
            ) {
              const action = matchingActions[0];
              if (
                action.state !== "Pending" ||
                action.routeKind !== "Executable" ||
                action.logicalActionId !== approval.logicalActionId ||
                action.callRef !== approval.callRef ||
                action.actionKind !== approval.toolName ||
                action.inputHash !== sha256Hex(approval.argumentsJson)
              ) {
                return null;
              }
              const hash = approvedToolHashFromManifest({
                manifestJson: manifestRecord.manifestJson,
                providerTurnId: step.providerTurnId,
                executionId: approval.executionId,
                logicalStepNo: approval.logicalStepNo,
                repairAttempt: approval.repairAttempt,
                toolName: approval.toolName,
                toolVersion: approval.toolVersion,
              });
              return hash === null
                ? null
                : ({ kind: "Direct" as const, hash } as const);
            }
            // Arbor v3.0 Dual-LLM Semantic-CPU: executable approvals issued
            // inside a live Pending `dispatch_executor` Control action carry
            // a scoped child action identity (`actionIndex >= 1000`, `:ex:`).
            const exLogicalIdx = approval.logicalActionId.indexOf(":ex:");
            const exCallIdx = approval.callRef.indexOf(":ex:");
            if (
              approval.actionIndex >= 1000 &&
              exLogicalIdx > 0 &&
              exCallIdx > 0
            ) {
              const parentActionIndex =
                Math.floor(approval.actionIndex / 1000) - 1;
              const parentLogicalActionId = approval.logicalActionId.slice(
                0,
                exLogicalIdx,
              );
              const parentCallRef = approval.callRef.slice(0, exCallIdx);
              const parentMatches = actions.filter(
                (action) => action.actionIndex === parentActionIndex,
              );
              const parent =
                parentMatches.length === 1 ? parentMatches[0] : undefined;
              if (
                parent !== undefined &&
                parent.state === "Pending" &&
                parent.routeKind === "Control" &&
                parent.actionKind === "dispatch_executor" &&
                parent.logicalActionId === parentLogicalActionId &&
                parent.callRef === parentCallRef &&
                hasDispatchExecutorControlRouteInManifest({
                  manifestJson: manifestRecord.manifestJson,
                  providerTurnId: step.providerTurnId,
                  executionId: approval.executionId,
                  logicalStepNo: approval.logicalStepNo,
                  repairAttempt: approval.repairAttempt,
                })
              ) {
                return { kind: "ExecutorDelegated" as const };
              }
            }
            return null;
          }),
        );
        if (verified === null) return Option.none();
        if (verified.kind === "Direct") return Option.some(verified.hash);
        if (
          catalogProjectId !== undefined &&
          approval.projectId !== catalogProjectId
        ) {
          return Option.none();
        }
        const refs = yield* toolCatalog.visibleRefs();
        const matches = refs.filter(
          (ref) =>
            ref.name === approval.toolName &&
            ref.version === approval.toolVersion,
        );
        return matches.length === 1 && matches[0] !== undefined
          ? Option.some(matches[0].hash)
          : Option.none();
      }),
    resolveToolDefinition: (
      projectId,
      toolName,
      toolVersion,
      toolDefinitionHash,
    ) =>
      Effect.gen(function* () {
        if (catalogProjectId !== undefined && projectId !== catalogProjectId) {
          return Option.none();
        }
        const refs = yield* toolCatalog.visibleRefs();
        const matches = refs.filter(
          (ref) =>
            ref.name === toolName &&
            ref.version === toolVersion &&
            ref.hash === toolDefinitionHash,
        );
        if (matches.length !== 1 || matches[0] === undefined) {
          return Option.none();
        }
        const definition = yield* toolCatalog
          .resolveForModel(matches[0])
          .pipe(Effect.mapError(projectionReadError));
        return Option.some(definition);
      }),
  };

  const effectiveFacts: EffectiveFactsDeps = {
    findWorkspace: (workspaceId) => inTx(workspaces.findById(workspaceId)),
    findWork: (workId) => inTx(works.findById(workId)),
    listWorksByWorkspace: (workspaceId) =>
      inTx(works.listByWorkspace(workspaceId)),
    listDependenciesByWorkspace: readers.listDependenciesByWorkspace,
    listVerificationsByWorkspace: readers.listVerificationsByWorkspace,
    listUnconsumedInbox: workspaceDetail.listUnconsumedInbox,
    journalLastSequence: readers.journalLastSequence,
  };

  const listInboxRows = (workspaceId: WorkspaceId) =>
    inTx(
      Effect.gen(function* () {
        const rows = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<{
            workspace_id: string;
            entry_key: string;
            kind: string;
            summary: string;
            correlation_id: string | null;
            admitted_at: string;
            consumed_at: string | null;
            revision: number;
            updated_at: string;
          }>(
            "SELECT workspace_id, entry_key, kind, summary, correlation_id, admitted_at, consumed_at, revision, updated_at FROM inbox_entries WHERE workspace_id = ? ORDER BY admitted_at, entry_key",
            [workspaceId],
          ),
        );
        return rows.map(
          (row): InboxRowFact => ({
            entryKey: row.entry_key,
            kind: row.kind as never,
            summary: row.summary,
            correlationId: row.correlation_id,
            admittedAt: row.admitted_at,
            consumedAt: row.consumed_at,
          }),
        );
      }),
    );

  const inboxReconcile: InboxReconcileDeps = {
    listInboxRows,
    listMessagesForRecipient: (workspaceId) =>
      inTx(messages.listByRecipient(workspaceId)),
    listSpecialistSettlementFacts: (workspaceId) =>
      inTx(
        Effect.gen(function* () {
          const rows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{
              execution_id: string;
              settlement_json: string;
            }>(
              "SELECT e.execution_id AS execution_id, e.settlement_json AS settlement_json FROM executions e JOIN workspaces w ON w.workspace_id = e.workspace_id WHERE w.parent_workspace_id = ? AND e.settlement_json IS NOT NULL ORDER BY e.execution_id",
              [workspaceId],
            ),
          );
          return rows.map(
            (row): SpecialistSettlementFact => ({
              specialistExecutionId: row.execution_id,
              settlementFingerprint: settlementFingerprint(
                JSON.parse(row.settlement_json) as ExecutionSettlement,
              ),
            }),
          );
        }),
      ),
  };

  return {
    currentWork,
    verification,
    dependency,
    transcript,
    usage,
    inboxView,
    effectiveFacts,
    inboxReconcile,
  };
};
