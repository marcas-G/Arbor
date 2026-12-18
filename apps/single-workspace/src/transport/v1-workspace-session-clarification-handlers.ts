import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  ClarificationQuestionItem,
  ClarificationRequestDto,
} from "@arbor/api-contracts";
import {
  UpsertNotificationSettingsInputSchema,
  WorkspaceSessionActionInputSchema,
  type WorkspaceSessionActionResponse,
} from "@arbor/api-contracts";
import { newUuid7 } from "@arbor/application";
import {
  withSerializedSqliteRead,
  withSerializedSqliteWrite,
} from "@arbor/persistence-sqlite";
import { Effect, Schema } from "effect";
import { makeClarificationStore } from "../runtime/clarification-store.js";
import { makeNotificationSettingsStore } from "../settings/notification-settings.js";
import { makeWorkspaceSessionActionStore } from "../settings/workspace-session-actions.js";
import { LOCAL_PRINCIPAL } from "./auth.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import { JOURNAL_WATERMARK_SQL } from "./invalidation.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  runSerializedSqlRead,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

export const handleNotificationWebhookTestRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  dataDir: string,
): Promise<boolean> => {
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as { readonly webhookUrl?: string } | undefined;
  const store = makeNotificationSettingsStore(dataDir);
  const outcome = await store.dispatchWebhook({
    kind: "ActionRequired",
    workspaceId: "test",
    title: "Arbor Test Notification",
    summary: "Webhook connectivity check from Arbor Settings.",
    ...(typeof body?.webhookUrl === "string" &&
    body.webhookUrl.trim().length > 0
      ? { overrideUrl: body.webhookUrl.trim() }
      : {}),
    force: true,
  });
  sendJson(response, 200, { ok: true, status: 200, body: outcome });
  return true;
};

export const handleNotificationSettingsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  dataDir: string,
): Promise<boolean> => {
  const store = makeNotificationSettingsStore(dataDir);
  if (method === "GET") {
    sendJson(response, 200, { ok: true, status: 200, body: store.read() });
    return true;
  }
  if (method === "POST" || method === "PUT") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const decoded = Schema.decodeUnknownOption(
      UpsertNotificationSettingsInputSchema,
    )(read.body);
    if (decoded._tag === "None") {
      sendProblem(
        response,
        makeProblem(
          "notifications/invalid-input",
          "validation",
          "non-retryable",
        ),
      );
      return true;
    }
    try {
      const updated = store.update(decoded.value);
      sendJson(response, 200, { ok: true, status: 200, body: updated });
    } catch {
      sendProblem(
        response,
        makeProblem(
          "notifications/invalid-webhook-url",
          "validation",
          "non-retryable",
        ),
      );
    }
    return true;
  }
  sendMethodNotAllowed(response, ["GET", "POST", "PUT"]);
  return true;
};

export const handlePermissionModeRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as
    | {
        workspaceId?: string;
        permissionMode?: "Plan" | "Ask" | "Bypass";
      }
    | undefined;
  const targetWsId =
    workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
  const mode = body?.permissionMode;
  if (
    targetWsId.length === 0 ||
    (mode !== "Plan" && mode !== "Ask" && mode !== "Bypass")
  ) {
    sendProblem(
      response,
      makeProblem(
        "permission-mode/invalid-input",
        "validation",
        "non-retryable",
      ),
    );
    return true;
  }
  if (config.http === undefined) {
    sendProblem(
      response,
      makeProblem(
        "permission-mode/gateway-unavailable",
        "unavailable",
        "retryable",
      ),
    );
    return true;
  }
  let projectRows: ReadonlyArray<{ project_id: string }> = [];
  if (config.sql !== undefined) {
    try {
      projectRows = await runSerializedSqlRead(
        config.sql,
        config.sql.unsafe<{ project_id: string }>(
          "SELECT project_id FROM workspaces WHERE workspace_id = ?",
          [targetWsId],
        ),
      );
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to resolve workspace project",
        }),
      );
      return true;
    }
  }
  const projectId = projectRows[0]?.project_id;
  if (typeof projectId !== "string" || projectId.length === 0) {
    sendProblem(
      response,
      makeProblem(
        "permission-mode/workspace-not-found",
        "not-found",
        "non-retryable",
      ),
    );
    return true;
  }
  const authorization = request.headers.authorization;
  const forwarded = await Effect.runPromise(
    config.http.handle({
      method: "POST",
      path: "/commands",
      ...(authorization !== undefined ? { authorization } : {}),
      body: {
        commandType: "SetWorkspacePermissionMode",
        commandId: `cmd_${newUuid7("host-permission-mode", `${targetWsId}:${randomUUID()}`)}`,
        projectId,
        actor: LOCAL_PRINCIPAL,
        issuedAt: new Date().toISOString(),
        payload: {
          workspaceId: targetWsId,
          permissionMode: mode,
          reason: `Slash command /${mode.toLowerCase()}`,
        },
      },
    }),
  );
  sendJson(response, forwarded.status, forwarded);
  return true;
};

export const handleSessionActionRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: string,
  config: V1TransportConfig,
  dataDir: string,
): Promise<boolean> => {
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body;
  const merged =
    typeof body === "object" && body !== null && workspaceId.length > 0
      ? { ...(body as Record<string, unknown>), workspaceId }
      : body;
  const decoded = Schema.decodeUnknownOption(WorkspaceSessionActionInputSchema)(
    merged,
  );
  if (decoded._tag === "None") {
    sendProblem(
      response,
      makeProblem(
        "session-action/invalid-input",
        "validation",
        "non-retryable",
      ),
    );
    return true;
  }
  const { workspaceId: targetWsId, action, focusHint } = decoded.value;
  const trimmedHint =
    focusHint !== undefined && focusHint.trim().length > 0
      ? focusHint.trim()
      : undefined;
  const checkpointRef = `chk_${action}_${randomUUID().slice(0, 12)}`;
  const nowIso = new Date().toISOString();
  let ownerEpoch = 0;
  let cutoffCreatedAt: string | undefined;
  let cutoffMessageId: string | undefined;
  if (config.sql !== undefined) {
    const sql = config.sql;
    try {
      const snapshot = await runSerializedSqlRead(
        sql,
        Effect.gen(function* () {
          const wsRows = yield* sql.unsafe<{
            readonly workspace_id: string;
          }>(
            "SELECT workspace_id FROM workspaces WHERE workspace_id = ? LIMIT 1",
            [targetWsId],
          );
          if (wsRows.length === 0) return null;
          const ownerRows = yield* sql.unsafe<{
            readonly context_epoch: number;
          }>(
            "SELECT context_epoch FROM conversation_checkpoint_owners WHERE root_workspace_id = ? LIMIT 1",
            [targetWsId],
          );
          const msgRows = yield* sql.unsafe<{
            readonly message_id: string;
            readonly created_at: string;
          }>(
            "SELECT message_id, created_at FROM human_messages WHERE root_workspace_id = ? ORDER BY created_at DESC, message_id DESC LIMIT 1",
            [targetWsId],
          );
          return { ownerRows, msgRows };
        }),
      );
      if (snapshot === null) {
        sendProblem(
          response,
          makeProblem(
            "session-action/workspace-not-found",
            "not-found",
            "non-retryable",
          ),
        );
        return true;
      }
      if (snapshot.ownerRows[0] !== undefined) {
        ownerEpoch = Math.max(
          0,
          Number(snapshot.ownerRows[0].context_epoch ?? 0),
        );
      }
      if (snapshot.msgRows[0] !== undefined) {
        cutoffMessageId = snapshot.msgRows[0].message_id;
        cutoffCreatedAt = snapshot.msgRows[0].created_at;
      }
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to read workspace session state",
        }),
      );
      return true;
    }
  }
  if (action === "compact" && config.lifecycleHooksRuntime !== undefined) {
    const hookOutcome = await config.lifecycleHooksRuntime.run({
      payload: {
        event: "PreCompact",
        workspaceId: targetWsId,
      },
    });
    if (!hookOutcome.allowed) {
      sendProblem(
        response,
        makeProblem("lifecycle/hook-blocked", "validation", "non-retryable", {
          hookId: hookOutcome.blockedByHookId ?? "unknown",
          detail:
            hookOutcome.feedbackToModel ??
            "Blocked by PreCompact lifecycle hook",
        }),
      );
      return true;
    }
  }
  const actionStore = makeWorkspaceSessionActionStore(dataDir);
  const priorEpoch = actionStore.get(targetWsId)?.epoch ?? 0;
  const newEpoch = Math.max(ownerEpoch, priorEpoch) + 1;
  actionStore.save({
    workspaceId: targetWsId,
    epoch: newEpoch,
    action,
    checkpointRef,
    ...(trimmedHint !== undefined ? { focusHint: trimmedHint } : {}),
    ...(cutoffCreatedAt !== undefined ? { cutoffCreatedAt } : {}),
    ...(cutoffMessageId !== undefined ? { cutoffMessageId } : {}),
    updatedAt: nowIso,
  });
  if (action === "clear" && config?.sql !== undefined) {
    // Advance Schema 60 frontier epoch & archive active WorkingNotes / stale IRQs (V3-D4).
    const sqlClient = config.sql;
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* sqlClient.unsafe(
          "UPDATE workspaces SET current_frontier_epoch = current_frontier_epoch + 1 WHERE workspace_id = ?",
          [targetWsId],
        );
        yield* sqlClient.unsafe(
          "UPDATE cpu_working_notes SET status = 'ARCHIVED', updated_at = ? WHERE workspace_id = ? AND status = 'ACTIVE'",
          [nowIso, targetWsId],
        );
        yield* sqlClient.unsafe(
          "UPDATE cpu_irq_queue SET status = 'CANCELLED', consumed_at = ? WHERE workspace_id = ? AND status = 'PENDING'",
          [nowIso, targetWsId],
        );
        yield* sqlClient.unsafe(
          "DELETE FROM cpu_blob_pins WHERE workspace_id = ? AND owner_kind IN ('REGISTER_SLOT', 'WORKING_NOTE', 'IRQ_PAYLOAD')",
          [targetWsId],
        );
        yield* sqlClient.unsafe(
          "DELETE FROM cpu_warm_sessions WHERE workspace_id = ?",
          [targetWsId],
        );
      }).pipe(Effect.ignore),
    );
  }
  const summary =
    action === "clear"
      ? `Started fresh conversation epoch #${newEpoch} (durable audit history preserved).`
      : trimmedHint !== undefined
        ? `Compacted conversation to epoch #${newEpoch} (focus: ${trimmedHint}).`
        : `Compacted conversation to epoch #${newEpoch}.`;
  const result: WorkspaceSessionActionResponse = {
    ok: true,
    workspaceId: targetWsId,
    action,
    checkpointRef,
    newEpoch,
    ...(trimmedHint !== undefined ? { focusHint: trimmedHint } : {}),
    summary: `${summary} (${nowIso})`,
  };
  sendJson(response, 200, { ok: true, status: 200, body: result });
  return true;
};

const formatClarificationAnswers = (
  request: ClarificationRequestDto,
): string => {
  const answers = request.answers ?? {};
  const lines: string[] = [`Clarification answers (${request.requestId}):`];
  for (const question of request.questions) {
    const selected = answers[question.id] ?? [];
    lines.push(
      `- ${question.question}: ${selected.length > 0 ? selected.join(", ") : "(no answer)"}`,
    );
  }
  return lines.join("\n");
};

const clearClarificationBlockersAndNotify = async (
  wsId: string,
  config: V1TransportConfig | undefined,
): Promise<void> => {
  if (config?.sql === undefined) return;
  const sql = config.sql;
  let projectId: string | undefined;
  try {
    const cleared = await Effect.runPromise(
      withSerializedSqliteWrite(
        sql,
        Effect.gen(function* () {
          const rows = yield* sql.unsafe<{
            readonly project_id: string;
            readonly work_id: string;
          }>(
            `UPDATE work_blockers
                SET state = 'Resolved', revision = revision + 1
              WHERE workspace_id = ?
                AND state = 'Open'
                AND failed_action_refs_json LIKE '%NeedClarification%'
             RETURNING project_id, work_id`,
            [wsId],
          );
          for (const row of rows) {
            if (typeof row.work_id === "string" && row.work_id.length > 0) {
              yield* sql
                .unsafe("DELETE FROM work_waits WHERE work_id = ?", [
                  row.work_id,
                ])
                .pipe(Effect.ignore);
            }
          }
          return rows;
        }),
      ),
    );
    projectId = cleared[0]?.project_id;
    if (projectId === undefined) {
      const wsRows = await runSerializedSqlRead(
        sql,
        sql.unsafe<{ readonly project_id: string }>(
          "SELECT project_id FROM workspaces WHERE workspace_id = ? LIMIT 1",
          [wsId],
        ),
      );
      projectId = wsRows[0]?.project_id;
    }
    if (config.invalidationFanout !== undefined) {
      const wmRows = await Effect.runPromise(
        withSerializedSqliteRead(
          sql,
          sql.unsafe<{ readonly watermark: number }>(JOURNAL_WATERMARK_SQL),
        ),
      );
      const watermark = Number(wmRows[0]?.watermark ?? 0);
      config.invalidationFanout.publishWatermark(
        Number.isFinite(watermark) ? watermark : 0,
        {
          ...(projectId !== undefined ? { projectId } : {}),
          workspaceId: wsId,
        },
      );
    }
    if (cleared.length > 0) {
      void config.runRecoverySweep?.().catch(() => undefined);
    }
  } catch {
    // Best-effort blocker/invalidation cleanup must not fail clarification response.
  }
};

const forwardClarificationAnswerToWorkspace = async (
  request: IncomingMessage,
  updated: ClarificationRequestDto,
  wsId: string,
  config: V1TransportConfig | undefined,
): Promise<void> => {
  if (config?.http === undefined || config.sql === undefined) return;
  try {
    const rows = await runSerializedSqlRead(
      config.sql,
      config.sql.unsafe<{
        project_id: string;
        current_work_id: string | null;
        work_revision: number | null;
      }>(
        "SELECT w.project_id, w.current_work_id, wk.revision AS work_revision FROM workspaces w LEFT JOIN works wk ON wk.work_id = w.current_work_id WHERE w.workspace_id = ?",
        [wsId],
      ),
    );
    const row = rows[0];
    if (
      row === undefined ||
      typeof row.project_id !== "string" ||
      row.project_id.length === 0
    ) {
      return;
    }
    const formatted = formatClarificationAnswers(updated);
    const authorization = request.headers.authorization;
    if (
      typeof row.current_work_id === "string" &&
      row.current_work_id.length > 0 &&
      typeof row.work_revision === "number"
    ) {
      await Effect.runPromise(
        config.http.handle({
          method: "POST",
          path: "/commands",
          ...(authorization !== undefined ? { authorization } : {}),
          body: {
            commandType: "SteerWork",
            commandId: `cmd_${newUuid7("clarification-answer-steer", `${wsId}:${updated.requestId}:${randomUUID()}`)}`,
            projectId: row.project_id,
            actor: LOCAL_PRINCIPAL,
            issuedAt: new Date().toISOString(),
            payload: {
              workId: row.current_work_id,
              workspaceId: wsId,
              expectedWorkRevision: row.work_revision,
              steer: {
                severity: "Normal",
                operation: {
                  kind: "DirectionGuidance",
                  guidance: formatted,
                },
              },
              provenance: { source: "HumanInput" },
            },
          },
        }),
      );
      return;
    }
    await Effect.runPromise(
      config.http.handle({
        method: "POST",
        path: "/commands",
        ...(authorization !== undefined ? { authorization } : {}),
        body: {
          commandType: "SubmitHumanMessage",
          commandId: `cmd_${newUuid7("clarification-answer-msg", `${wsId}:${updated.requestId}:${randomUUID()}`)}`,
          projectId: row.project_id,
          actor: LOCAL_PRINCIPAL,
          issuedAt: new Date().toISOString(),
          payload: {
            messageId: `msg_${newUuid7("clarification-msg", `${wsId}:${updated.requestId}:${randomUUID()}`)}`,
            targetWorkspaceId: wsId,
            bodyRef: formatted,
          },
        },
      }),
    );
  } catch {
    // Best-effort wakeup forwarding should not break answering the clarification card.
  }
};

export const handleClarificationsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  subRoute: string,
  method: string,
  workspaceId: string,
  dataDir: string,
  config?: V1TransportConfig,
): Promise<boolean> => {
  const clarificationStore = makeClarificationStore(dataDir);
  if (subRoute === "clarifications" && method === "GET") {
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        workspaceId,
        requests:
          workspaceId.length > 0
            ? clarificationStore.listForWorkspace(workspaceId)
            : [],
      },
    });
    return true;
  }

  if (subRoute === "clarifications" && method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          workspaceId?: string;
          executionId?: string;
          questions?: ReadonlyArray<ClarificationQuestionItem>;
        }
      | undefined;
    if (
      workspaceId.length > 0 &&
      typeof body?.workspaceId === "string" &&
      body.workspaceId.length > 0 &&
      body.workspaceId !== workspaceId
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "workspaceId in body does not match path" },
        ),
      );
      return true;
    }
    const wsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    if (wsId.length === 0 || !Array.isArray(body?.questions)) {
      sendProblem(
        response,
        makeProblem(
          "clarification/invalid-input",
          "validation",
          "non-retryable",
        ),
      );
      return true;
    }
    const created = clarificationStore.create({
      workspaceId: wsId,
      ...(typeof body.executionId === "string"
        ? { executionId: body.executionId }
        : {}),
      questions: body.questions,
    });
    sendJson(response, 200, { ok: true, status: 200, body: created });
    return true;
  }

  const clarificationAnswerMatch = /^clarifications\/([^/]+)\/answer$/u.exec(
    subRoute,
  );
  if (
    (subRoute === "clarifications/answer" ||
      clarificationAnswerMatch !== null) &&
    method === "POST"
  ) {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          workspaceId?: string;
          requestId?: string;
          answers?: Readonly<Record<string, ReadonlyArray<string>>>;
        }
      | undefined;
    const wsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    const requestId =
      clarificationAnswerMatch !== null
        ? safeDecodePathSegment(clarificationAnswerMatch[1] ?? "")
        : body?.requestId;
    if (
      wsId.length === 0 ||
      typeof requestId !== "string" ||
      requestId.length === 0 ||
      typeof body?.answers !== "object" ||
      body.answers === null
    ) {
      sendProblem(
        response,
        makeProblem(
          "clarification/invalid-answer",
          "validation",
          "non-retryable",
        ),
      );
      return true;
    }
    const updated = clarificationStore.answer({
      workspaceId: wsId,
      requestId,
      answers: body.answers,
    });
    if (updated === null) {
      sendProblem(
        response,
        makeProblem("clarification/not-found", "not-found", "non-retryable"),
      );
      return true;
    }
    await clearClarificationBlockersAndNotify(wsId, config);
    await forwardClarificationAnswerToWorkspace(request, updated, wsId, config);
    sendJson(response, 200, { ok: true, status: 200, body: updated });
    return true;
  }

  const clarificationDismissMatch = /^clarifications\/([^/]+)\/dismiss$/u.exec(
    subRoute,
  );
  if (
    (subRoute === "clarifications/dismiss" ||
      clarificationDismissMatch !== null) &&
    method === "POST"
  ) {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          workspaceId?: string;
          requestId?: string;
        }
      | undefined;
    const wsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    const requestId =
      clarificationDismissMatch !== null
        ? safeDecodePathSegment(clarificationDismissMatch[1] ?? "")
        : body?.requestId;
    if (
      wsId.length === 0 ||
      typeof requestId !== "string" ||
      requestId.length === 0
    ) {
      sendProblem(
        response,
        makeProblem(
          "clarification/invalid-input",
          "validation",
          "non-retryable",
        ),
      );
      return true;
    }
    const updated = clarificationStore.dismiss({
      workspaceId: wsId,
      requestId,
    });
    if (updated === null) {
      sendProblem(
        response,
        makeProblem("clarification/not-found", "not-found", "non-retryable"),
      );
      return true;
    }
    await clearClarificationBlockersAndNotify(wsId, config);
    sendJson(response, 200, { ok: true, status: 200, body: updated });
    return true;
  }

  return false;
};
