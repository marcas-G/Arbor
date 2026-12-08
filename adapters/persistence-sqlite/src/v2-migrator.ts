import { DatabaseSync } from "node:sqlite";
import type {
  V2AttentionKind,
  V2RunStatus,
  V2WorkStatus,
  V2WorkspaceLifecycle,
} from "@arbor/ports";
import { Effect } from "effect";
import { type SqliteAdapterError, sqliteAdapterError } from "./errors.js";
import { V2_LEAN_SCHEMA_DDL } from "./v2-run-store.js";

export interface MigrateV1ToV2Input {
  readonly sourceDbPath: string;
  readonly targetDbPath: string;
  readonly now: string;
}

export interface V1ToV2MigrationReport {
  readonly workspacesMigrated: number;
  readonly worksMigrated: number;
  readonly runsMigrated: number;
  readonly eventsMigrated: number;
  readonly attentionsMigrated: number;
}

const SAFE_DIAGNOSTIC_MAX_LENGTH = 240;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu;
const SK_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{6,}\b/gu;
const GOOGLE_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{12,}\b/gu;
const KEY_VALUE_SECRET_PATTERN =
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|authorization)(\s*[:=]\s*)([^\s,;'"&]+)/giu;

export const redactV2SafeDiagnostic = (
  raw: string | null | undefined,
): string | null => {
  if (typeof raw !== "string") return null;
  const redacted = raw
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(SK_KEY_PATTERN, "[REDACTED]")
    .replace(GOOGLE_KEY_PATTERN, "[REDACTED]")
    .replace(KEY_VALUE_SECRET_PATTERN, "$1$2[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim();
  if (redacted.length === 0) return null;
  if (redacted.length <= SAFE_DIAGNOSTIC_MAX_LENGTH) return redacted;
  return `${redacted.slice(0, SAFE_DIAGNOSTIC_MAX_LENGTH - 1).trimEnd()}…`;
};

const asRowRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};

const strField = (row: Record<string, unknown>, key: string): string => {
  const value = row[key];
  return typeof value === "string" ? value : "";
};

const optStrField = (
  row: Record<string, unknown>,
  key: string,
): string | null => {
  const value = row[key];
  return typeof value === "string" ? value : null;
};

const hasTable = (db: DatabaseSync, tableName: string): boolean => {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return strField(asRowRecord(row), "name") === tableName;
};

const mapLifecycle = (value: string): V2WorkspaceLifecycle =>
  value === "Retired" ? "Retired" : "Active";

const mapWorkStatus = (value: string): V2WorkStatus => {
  if (value === "Completed") return "Completed";
  if (value === "Cancelled") return "Cancelled";
  return "Open";
};

const mapConversationRunStatus = (
  jobState: string | null,
  msgState: string,
): V2RunStatus => {
  switch (jobState) {
    case "Answered":
      return "completed";
    case "NeedsAttention":
      return "needs_attention";
    case "Cancelled":
      return "cancelled";
    case "Running":
      return "running";
    case "Queued":
    case "RetryScheduled":
      return "waiting";
    default:
      if (msgState === "Answered") return "completed";
      if (msgState === "Declined") return "cancelled";
      return "waiting";
  }
};

const mapJobAttentionKind = (
  failureClass: string | null,
  attentionReason: string | null,
): V2AttentionKind => {
  const text = `${failureClass ?? ""} ${attentionReason ?? ""}`.toLowerCase();
  if (text.includes("unknown") && text.includes("effect")) {
    return "UnknownEffect";
  }
  if (text.includes("approval")) return "ApprovalRequired";
  if (text.includes("budget") || text.includes("turn")) {
    return "TurnBudgetExhausted";
  }
  if (
    text.includes("provider") ||
    text.includes("auth") ||
    text.includes("rate") ||
    text.includes("quota") ||
    text.includes("transport") ||
    text.includes("stream")
  ) {
    return "ProviderUnavailable";
  }
  return "EnvironmentBlocked";
};

const extractAttemptDiagnostic = (
  sourceDb: DatabaseSync,
  hasProviderTables: boolean,
  executionId: string | null,
  fallbackFailureClass: string | null,
): string | null => {
  if (hasProviderTables && executionId !== null) {
    const rawRow = sourceDb
      .prepare(
        `SELECT pa.transport_metadata_json, pa.provider_error_kind
         FROM provider_turns pt
         JOIN provider_attempts pa ON pa.provider_turn_id = pt.provider_turn_id
         WHERE pt.execution_id = ?
         ORDER BY pt.created_at DESC, pa.attempt_no DESC
         LIMIT 1`,
      )
      .get(executionId);
    if (rawRow !== undefined) {
      const row = asRowRecord(rawRow);
      const transportMetadataJson = optStrField(row, "transport_metadata_json");
      if (transportMetadataJson !== null && transportMetadataJson.length > 0) {
        try {
          const parsed = asRowRecord(JSON.parse(transportMetadataJson));
          const rawDiag = optStrField(parsed, "safeDiagnostic");
          const sanitized = redactV2SafeDiagnostic(rawDiag);
          if (sanitized !== null) return sanitized;
        } catch {
          // Ignore malformed JSON and fall back to provider_error_kind.
        }
      }
      const fromErrorKind = redactV2SafeDiagnostic(
        optStrField(row, "provider_error_kind"),
      );
      if (fromErrorKind !== null) return fromErrorKind;
    }
  }
  return redactV2SafeDiagnostic(fallbackFailureClass);
};

const runMigrationSync = (input: MigrateV1ToV2Input): V1ToV2MigrationReport => {
  const sourceDb = new DatabaseSync(input.sourceDbPath, { readOnly: true });
  const targetDb = new DatabaseSync(input.targetDbPath);

  let workspacesMigrated = 0;
  let worksMigrated = 0;
  let runsMigrated = 0;
  let eventsMigrated = 0;
  let attentionsMigrated = 0;
  let sourceTxOpen = false;

  try {
    sourceDb.exec("PRAGMA busy_timeout = 5000;");
    sourceDb.exec("BEGIN DEFERRED;");
    sourceTxOpen = true;

    targetDb.exec("PRAGMA busy_timeout = 5000;");
    targetDb.exec("PRAGMA foreign_keys = ON;");
    targetDb.exec("PRAGMA journal_mode = WAL;");
    targetDb.exec("PRAGMA synchronous = FULL;");
    targetDb.exec(V2_LEAN_SCHEMA_DDL);

    targetDb.exec("BEGIN IMMEDIATE;");
    try {
      const insertWorkspace = targetDb.prepare(
        `INSERT INTO arbor_v2_workspaces (
           workspace_id, project_id, parent_workspace_id, name,
           lifecycle, current_work_id, created_at, updated_at
         ) VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           project_id = excluded.project_id,
           parent_workspace_id = excluded.parent_workspace_id,
           name = excluded.name,
           lifecycle = excluded.lifecycle,
           current_work_id = excluded.current_work_id,
           updated_at = excluded.updated_at`,
      );

      const insertWork = targetDb.prepare(
        `INSERT INTO arbor_v2_works (
           work_id, workspace_id, project_id, objective,
           status, created_at, updated_at
         ) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(work_id) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           project_id = excluded.project_id,
           objective = excluded.objective,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      );

      const insertRun = targetDb.prepare(
        `INSERT INTO arbor_v2_runs (
           run_id, workspace_id, work_id, mode, status,
           step_count, continuation_count, max_steps, max_continuations,
           created_at, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      );

      const insertEvent = targetDb.prepare(
        `INSERT INTO arbor_v2_events (
           run_id, workspace_id, event_type, side_effect,
           tool_call_id, payload_json, safe_diagnostic, occurred_at
         ) VALUES (?,?,?,?,?,?,?,?)`,
      );

      const insertAttention = targetDb.prepare(
        `INSERT INTO arbor_v2_attentions (
           attention_id, workspace_id, run_id, work_id,
           kind, reason, safe_diagnostic, status, created_at, resolved_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(attention_id) DO NOTHING`,
      );

      const migratedWorkspaceIds = new Set<string>();

      if (hasTable(sourceDb, "workspaces")) {
        const workspaces = sourceDb
          .prepare(
            `SELECT workspace_id, project_id, parent_workspace_id, name,
                    lifecycle, current_work_id, created_at, updated_at
             FROM workspaces ORDER BY created_at ASC, workspace_id ASC`,
          )
          .all();
        for (const rawWs of workspaces) {
          const ws = asRowRecord(rawWs);
          const workspaceId = strField(ws, "workspace_id");
          insertWorkspace.run(
            workspaceId,
            strField(ws, "project_id"),
            optStrField(ws, "parent_workspace_id"),
            strField(ws, "name"),
            mapLifecycle(strField(ws, "lifecycle")),
            optStrField(ws, "current_work_id"),
            strField(ws, "created_at"),
            strField(ws, "updated_at"),
          );
          migratedWorkspaceIds.add(workspaceId);
          workspacesMigrated += 1;
        }
      }

      if (hasTable(sourceDb, "works")) {
        const works = sourceDb
          .prepare(
            `SELECT work_id, workspace_id, project_id, objective,
                    lifecycle, created_at, updated_at
             FROM works ORDER BY created_at ASC, work_id ASC`,
          )
          .all();
        for (const rawWork of works) {
          const work = asRowRecord(rawWork);
          const workspaceId = strField(work, "workspace_id");
          if (!migratedWorkspaceIds.has(workspaceId)) continue;
          insertWork.run(
            strField(work, "work_id"),
            workspaceId,
            strField(work, "project_id"),
            strField(work, "objective"),
            mapWorkStatus(strField(work, "lifecycle")),
            strField(work, "created_at"),
            strField(work, "updated_at"),
          );
          worksMigrated += 1;
        }
      }

      const hasMessages = hasTable(sourceDb, "human_messages");
      const hasJobs = hasTable(sourceDb, "conversation_response_jobs");
      const hasProviderTables =
        hasTable(sourceDb, "provider_turns") &&
        hasTable(sourceDb, "provider_attempts");

      if (hasMessages) {
        const rows = hasJobs
          ? sourceDb
              .prepare(
                `SELECT hm.message_id, hm.root_workspace_id, hm.human_principal,
                        hm.body_ref, hm.state AS msg_state,
                        hm.claimed_by_execution_id, hm.created_at AS msg_created_at,
                        hm.settled_at AS msg_settled_at, hm.response_body AS msg_response_body,
                        j.state AS job_state, j.active_execution_id,
                        j.attention_reason, j.last_failure_class,
                        j.response_body AS job_response_body,
                        j.created_at AS job_created_at, j.updated_at AS job_updated_at
                 FROM human_messages hm
                 LEFT JOIN conversation_response_jobs j ON j.message_id = hm.message_id
                 ORDER BY hm.created_at ASC, hm.message_id ASC`,
              )
              .all()
          : sourceDb
              .prepare(
                `SELECT message_id, root_workspace_id, human_principal,
                        body_ref, state AS msg_state,
                        claimed_by_execution_id, created_at AS msg_created_at,
                        settled_at AS msg_settled_at, response_body AS msg_response_body,
                        NULL AS job_state, NULL AS active_execution_id,
                        NULL AS attention_reason, NULL AS last_failure_class,
                        NULL AS job_response_body,
                        NULL AS job_created_at, NULL AS job_updated_at
                 FROM human_messages
                 ORDER BY created_at ASC, message_id ASC`,
              )
              .all();

        for (const rawRow of rows) {
          const row = asRowRecord(rawRow);
          const rootWorkspaceId = strField(row, "root_workspace_id");
          if (!migratedWorkspaceIds.has(rootWorkspaceId)) continue;
          const messageId = strField(row, "message_id");
          const jobState = optStrField(row, "job_state");
          const msgState = strField(row, "msg_state");
          const msgCreatedAt = strField(row, "msg_created_at");
          const runId = `run_v1_${messageId}`;
          const status = mapConversationRunStatus(jobState, msgState);
          const createdAt = optStrField(row, "job_created_at") ?? msgCreatedAt;
          const updatedAt =
            optStrField(row, "job_updated_at") ??
            optStrField(row, "msg_settled_at") ??
            input.now;

          insertRun.run(
            runId,
            rootWorkspaceId,
            null,
            "Conversational",
            status,
            status === "completed" ? 1 : 0,
            0,
            24,
            4,
            createdAt,
            updatedAt,
          );
          runsMigrated += 1;

          insertEvent.run(
            runId,
            rootWorkspaceId,
            "human_message",
            0,
            null,
            JSON.stringify({
              messageId,
              humanPrincipal: strField(row, "human_principal"),
              bodyRef: strField(row, "body_ref"),
            }),
            null,
            msgCreatedAt,
          );
          eventsMigrated += 1;

          const responseBody =
            optStrField(row, "job_response_body") ??
            optStrField(row, "msg_response_body");
          if (status === "completed" && responseBody !== null) {
            insertEvent.run(
              runId,
              rootWorkspaceId,
              "assistant_message",
              0,
              null,
              JSON.stringify({
                messageId,
                responseBody,
              }),
              null,
              updatedAt,
            );
            eventsMigrated += 1;
          }

          if (jobState === "NeedsAttention") {
            const lastFailureClass = optStrField(row, "last_failure_class");
            const attentionReason = optStrField(row, "attention_reason");
            const safeDiagnostic = extractAttemptDiagnostic(
              sourceDb,
              hasProviderTables,
              optStrField(row, "active_execution_id") ??
                optStrField(row, "claimed_by_execution_id"),
              lastFailureClass,
            );
            const attentionId = `att_v1_job_${messageId}`;
            const kind = mapJobAttentionKind(lastFailureClass, attentionReason);
            const reason =
              attentionReason ??
              lastFailureClass ??
              "ConversationNeedsAttention";

            insertAttention.run(
              attentionId,
              rootWorkspaceId,
              runId,
              null,
              kind,
              reason,
              safeDiagnostic,
              "open",
              updatedAt,
              null,
            );
            attentionsMigrated += 1;

            insertEvent.run(
              runId,
              rootWorkspaceId,
              "attention_raised",
              0,
              null,
              JSON.stringify({
                attentionId,
                kind,
                reason,
                sourceMessageId: messageId,
              }),
              safeDiagnostic,
              updatedAt,
            );
            eventsMigrated += 1;
          }
        }
      }

      if (hasTable(sourceDb, "attention_projection_rows")) {
        const projectionRows = sourceDb
          .prepare(
            `SELECT dedup_key, target_workspace_id, summary, failure_code, occurred_at
             FROM attention_projection_rows
             ORDER BY occurred_at ASC, dedup_key ASC`,
          )
          .all();

        for (const rawRow of projectionRows) {
          const row = asRowRecord(rawRow);
          const targetWorkspaceId = strField(row, "target_workspace_id");
          if (!migratedWorkspaceIds.has(targetWorkspaceId)) continue;
          const attentionId = `att_v1_proj_${strField(row, "dedup_key")}`;
          const safeDiagnostic = redactV2SafeDiagnostic(
            strField(row, "summary"),
          );
          insertAttention.run(
            attentionId,
            targetWorkspaceId,
            null,
            null,
            "EnvironmentBlocked",
            strField(row, "failure_code"),
            safeDiagnostic,
            "open",
            strField(row, "occurred_at"),
            null,
          );
          attentionsMigrated += 1;
        }
      }

      targetDb.exec("COMMIT;");
      sourceDb.exec("COMMIT;");
      sourceTxOpen = false;
    } catch (error) {
      try {
        targetDb.exec("ROLLBACK;");
      } catch {
        // Preserve original migration failure.
      }
      throw error;
    }

    return {
      workspacesMigrated,
      worksMigrated,
      runsMigrated,
      eventsMigrated,
      attentionsMigrated,
    };
  } finally {
    if (sourceTxOpen) {
      try {
        sourceDb.exec("ROLLBACK;");
      } catch {
        // Best-effort read snapshot cleanup before closing.
      }
    }
    sourceDb.close();
    targetDb.close();
  }
};

/**
 * Non-destructively migrates a Schema 59 SQLite database (opened read-only)
 * into a fresh v2 5-table lean Event Log SQLite database inside a transaction.
 */
export const migrateV1ToV2Database = (
  input: MigrateV1ToV2Input,
): Effect.Effect<V1ToV2MigrationReport, SqliteAdapterError> =>
  Effect.try({
    try: () => runMigrationSync(input),
    catch: (cause) =>
      sqliteAdapterError(
        `failed to migrate Schema 59 database '${input.sourceDbPath}' to v2 '${input.targetDbPath}'`,
        cause,
      ),
  });
