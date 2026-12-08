import {
  type V2AttentionKind,
  type V2AttentionRecord,
  type V2AttentionStatus,
  type V2EventRecord,
  type V2EventType,
  type V2RunMode,
  type V2RunRecord,
  type V2RunStatus,
  V2RunStore,
  type V2RunStoreService,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { type SqliteAdapterError, sqliteAdapterError } from "./errors.js";
import { splitStatements } from "./migrate.js";
import {
  withSerializedSqliteRead,
  withSerializedSqliteWrite,
} from "./transaction.js";

export const V2_CORE_TABLE_NAMES = [
  "arbor_v2_workspaces",
  "arbor_v2_works",
  "arbor_v2_runs",
  "arbor_v2_events",
  "arbor_v2_attentions",
] as const;

export const V2_LEAN_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS arbor_v2_workspaces (
  workspace_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  parent_workspace_id TEXT,
  name TEXT NOT NULL,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('Active', 'Retired')),
  current_work_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v2_workspaces_project
  ON arbor_v2_workspaces(project_id, created_at);

CREATE TABLE IF NOT EXISTS arbor_v2_works (
  work_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES arbor_v2_workspaces(workspace_id),
  project_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Open', 'Completed', 'Cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v2_works_workspace_status
  ON arbor_v2_works(workspace_id, status);

CREATE TABLE IF NOT EXISTS arbor_v2_runs (
  run_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES arbor_v2_workspaces(workspace_id),
  work_id TEXT REFERENCES arbor_v2_works(work_id),
  mode TEXT NOT NULL CHECK (mode IN ('Conversational', 'GoalDirected')),
  status TEXT NOT NULL CHECK (status IN ('running', 'waiting', 'needs_attention', 'completed', 'cancelled')),
  step_count INTEGER NOT NULL CHECK (step_count >= 0),
  continuation_count INTEGER NOT NULL CHECK (continuation_count >= 0),
  max_steps INTEGER NOT NULL CHECK (max_steps > 0),
  max_continuations INTEGER NOT NULL CHECK (max_continuations >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v2_runs_status
  ON arbor_v2_runs(status, updated_at);

CREATE INDEX IF NOT EXISTS idx_v2_runs_workspace
  ON arbor_v2_runs(workspace_id, created_at);

CREATE TABLE IF NOT EXISTS arbor_v2_events (
  seq INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES arbor_v2_runs(run_id),
  workspace_id TEXT NOT NULL REFERENCES arbor_v2_workspaces(workspace_id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'human_message', 'assistant_message', 'tool_started', 'tool_finished',
    'work_nudge', 'compaction', 'handoff', 'error', 'verification',
    'attention_raised', 'attention_resolved'
  )),
  side_effect INTEGER NOT NULL CHECK (side_effect IN (0, 1)),
  tool_call_id TEXT,
  payload_json TEXT NOT NULL,
  safe_diagnostic TEXT,
  occurred_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v2_events_run_seq
  ON arbor_v2_events(run_id, seq);

CREATE INDEX IF NOT EXISTS idx_v2_events_workspace_seq
  ON arbor_v2_events(workspace_id, seq);

CREATE TABLE IF NOT EXISTS arbor_v2_attentions (
  attention_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES arbor_v2_workspaces(workspace_id),
  run_id TEXT REFERENCES arbor_v2_runs(run_id),
  work_id TEXT REFERENCES arbor_v2_works(work_id),
  kind TEXT NOT NULL CHECK (kind IN (
    'UnknownEffect', 'ProviderUnavailable', 'TurnBudgetExhausted',
    'ApprovalRequired', 'EnvironmentBlocked'
  )),
  reason TEXT NOT NULL,
  safe_diagnostic TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_v2_attentions_status
  ON arbor_v2_attentions(status, workspace_id, created_at);
`;

interface RunRow {
  readonly run_id: string;
  readonly workspace_id: string;
  readonly work_id: string | null;
  readonly mode: V2RunMode;
  readonly status: V2RunStatus;
  readonly step_count: number;
  readonly continuation_count: number;
  readonly max_steps: number;
  readonly max_continuations: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface EventRow {
  readonly seq: number;
  readonly run_id: string;
  readonly workspace_id: string;
  readonly event_type: V2EventType;
  readonly side_effect: number;
  readonly tool_call_id: string | null;
  readonly payload_json: string;
  readonly safe_diagnostic: string | null;
  readonly occurred_at: string;
}

interface AttentionRow {
  readonly attention_id: string;
  readonly workspace_id: string;
  readonly run_id: string | null;
  readonly work_id: string | null;
  readonly kind: V2AttentionKind;
  readonly reason: string;
  readonly safe_diagnostic: string | null;
  readonly status: V2AttentionStatus;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

const RUN_COLUMNS = `run_id, workspace_id, work_id, mode, status,
  step_count, continuation_count, max_steps, max_continuations,
  created_at, updated_at`;

const EVENT_COLUMNS = `seq, run_id, workspace_id, event_type, side_effect,
  tool_call_id, payload_json, safe_diagnostic, occurred_at`;

const ATTENTION_COLUMNS = `attention_id, workspace_id, run_id, work_id,
  kind, reason, safe_diagnostic, status, created_at, resolved_at`;

const toRunRecord = (row: RunRow): V2RunRecord => ({
  runId: row.run_id,
  workspaceId: row.workspace_id,
  workId: row.work_id,
  mode: row.mode,
  status: row.status,
  stepCount: Number(row.step_count),
  continuationCount: Number(row.continuation_count),
  maxSteps: Number(row.max_steps),
  maxContinuations: Number(row.max_continuations),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toEventRecord = (row: EventRow): V2EventRecord => ({
  seq: Number(row.seq),
  runId: row.run_id,
  workspaceId: row.workspace_id,
  eventType: row.event_type,
  sideEffect: Number(row.side_effect) === 1,
  toolCallId: row.tool_call_id,
  payloadJson: row.payload_json,
  safeDiagnostic: row.safe_diagnostic,
  occurredAt: row.occurred_at,
});

const toAttentionRecord = (row: AttentionRow): V2AttentionRecord => ({
  attentionId: row.attention_id,
  workspaceId: row.workspace_id,
  runId: row.run_id,
  workId: row.work_id,
  kind: row.kind,
  reason: row.reason,
  safeDiagnostic: row.safe_diagnostic,
  status: row.status,
  createdAt: row.created_at,
  resolvedAt: row.resolved_at,
});

const mapSqlError =
  (operation: string) =>
  (cause: unknown): SqliteAdapterError =>
    sqliteAdapterError(`v2 run store ${operation} failed`, cause);

export const initializeV2LeanSchema: Effect.Effect<
  void,
  SqliteAdapterError,
  SqlClient
> = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* withSerializedSqliteWrite(
    sql,
    Effect.gen(function* () {
      for (const statement of splitStatements(V2_LEAN_SCHEMA_DDL)) {
        yield* sql.unsafe(statement);
      }
    }),
  ).pipe(Effect.mapError(mapSqlError("initializeV2LeanSchema")));
});

export const V2RunStoreLive: Layer.Layer<V2RunStore, never, SqlClient> =
  Layer.effect(
    V2RunStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const runRead = <A, E>(
        operation: string,
        effect: Effect.Effect<A, E>,
      ): Effect.Effect<A, SqliteAdapterError> =>
        withSerializedSqliteRead(sql, effect).pipe(
          Effect.mapError(mapSqlError(operation)),
        );
      const runWrite = <A, E>(
        operation: string,
        effect: Effect.Effect<A, E>,
      ): Effect.Effect<A, SqliteAdapterError> =>
        withSerializedSqliteWrite(sql, effect).pipe(
          Effect.mapError(mapSqlError(operation)),
        );
      const service: V2RunStoreService = {
        upsertWorkspace: (workspace) =>
          runWrite(
            "upsertWorkspace",
            sql
              .unsafe(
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
                [
                  workspace.workspaceId,
                  workspace.projectId,
                  workspace.parentWorkspaceId,
                  workspace.name,
                  workspace.lifecycle,
                  workspace.currentWorkId,
                  workspace.createdAt,
                  workspace.updatedAt,
                ],
              )
              .pipe(Effect.asVoid),
          ),

        upsertWork: (work) =>
          runWrite(
            "upsertWork",
            sql
              .unsafe(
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
                [
                  work.workId,
                  work.workspaceId,
                  work.projectId,
                  work.objective,
                  work.status,
                  work.createdAt,
                  work.updatedAt,
                ],
              )
              .pipe(Effect.asVoid),
          ),

        createRun: (run) =>
          runWrite(
            "createRun",
            Effect.gen(function* () {
              const rows = yield* sql.unsafe<RunRow>(
                `INSERT INTO arbor_v2_runs (${RUN_COLUMNS})
                 VALUES (?,?,?,?,?,?,?,?,?,?,?)
                 RETURNING ${RUN_COLUMNS}`,
                [
                  run.runId,
                  run.workspaceId,
                  run.workId,
                  run.mode,
                  run.status,
                  run.stepCount,
                  run.continuationCount,
                  run.maxSteps,
                  run.maxContinuations,
                  run.createdAt,
                  run.updatedAt,
                ],
              );
              const inserted = rows[0];
              if (inserted === undefined) {
                return yield* Effect.fail(
                  sqliteAdapterError(
                    `v2 run store createRun returned no row for ${run.runId}`,
                  ),
                );
              }
              return toRunRecord(inserted);
            }),
          ),

        updateRun: (update) =>
          runWrite(
            "updateRun",
            Effect.gen(function* () {
              const existingRows = yield* sql.unsafe<RunRow>(
                `SELECT ${RUN_COLUMNS} FROM arbor_v2_runs WHERE run_id = ?`,
                [update.runId],
              );
              const existing = existingRows[0];
              if (existing === undefined) {
                return yield* Effect.fail(
                  sqliteAdapterError(`v2 run not found: ${update.runId}`),
                );
              }
              const nextWorkId =
                update.workId === undefined ? existing.work_id : update.workId;
              const nextMode = update.mode ?? existing.mode;
              const nextStatus = update.status ?? existing.status;
              const nextStepCount = update.stepCount ?? existing.step_count;
              const nextContinuationCount =
                update.continuationCount ?? existing.continuation_count;
              const nextMaxSteps = update.maxSteps ?? existing.max_steps;
              const nextMaxContinuations =
                update.maxContinuations ?? existing.max_continuations;
              const rows = yield* sql.unsafe<RunRow>(
                `UPDATE arbor_v2_runs SET
                   work_id = ?, mode = ?, status = ?,
                   step_count = ?, continuation_count = ?,
                   max_steps = ?, max_continuations = ?, updated_at = ?
                 WHERE run_id = ?
                 RETURNING ${RUN_COLUMNS}`,
                [
                  nextWorkId,
                  nextMode,
                  nextStatus,
                  nextStepCount,
                  nextContinuationCount,
                  nextMaxSteps,
                  nextMaxContinuations,
                  update.updatedAt,
                  update.runId,
                ],
              );
              const updated = rows[0];
              if (updated === undefined) {
                return yield* Effect.fail(
                  sqliteAdapterError(`v2 run not found: ${update.runId}`),
                );
              }
              return toRunRecord(updated);
            }),
          ),

        getRun: (runId) =>
          runRead(
            "getRun",
            sql
              .unsafe<RunRow>(
                `SELECT ${RUN_COLUMNS} FROM arbor_v2_runs WHERE run_id = ?`,
                [runId],
              )
              .pipe(
                Effect.map((rows) =>
                  rows[0] === undefined
                    ? Option.none<V2RunRecord>()
                    : Option.some(toRunRecord(rows[0])),
                ),
              ),
          ),

        listRunningRuns: () =>
          runRead(
            "listRunningRuns",
            sql
              .unsafe<RunRow>(
                `SELECT ${RUN_COLUMNS} FROM arbor_v2_runs
                 WHERE status = 'running'
                 ORDER BY created_at ASC, run_id ASC`,
              )
              .pipe(Effect.map((rows) => rows.map(toRunRecord))),
          ),

        appendEvent: (event) =>
          runWrite(
            "appendEvent",
            Effect.gen(function* () {
              const rows = yield* sql.unsafe<EventRow>(
                `INSERT INTO arbor_v2_events (
                   run_id, workspace_id, event_type, side_effect,
                   tool_call_id, payload_json, safe_diagnostic, occurred_at
                 ) VALUES (?,?,?,?,?,?,?,?)
                 RETURNING ${EVENT_COLUMNS}`,
                [
                  event.runId,
                  event.workspaceId,
                  event.eventType,
                  event.sideEffect ? 1 : 0,
                  event.toolCallId,
                  event.payloadJson,
                  event.safeDiagnostic,
                  event.occurredAt,
                ],
              );
              const inserted = rows[0];
              if (inserted === undefined) {
                return yield* Effect.fail(
                  sqliteAdapterError(
                    `v2 run store appendEvent returned no row for run ${event.runId}`,
                  ),
                );
              }
              return toEventRecord(inserted);
            }),
          ),

        listRunEvents: (runId) =>
          runRead(
            "listRunEvents",
            sql
              .unsafe<EventRow>(
                `SELECT ${EVENT_COLUMNS} FROM arbor_v2_events
                 WHERE run_id = ?
                 ORDER BY seq ASC`,
                [runId],
              )
              .pipe(Effect.map((rows) => rows.map(toEventRecord))),
          ),

        raiseAttention: (attention) =>
          runWrite(
            "raiseAttention",
            Effect.gen(function* () {
              const rows = yield* sql.unsafe<AttentionRow>(
                `INSERT INTO arbor_v2_attentions (${ATTENTION_COLUMNS})
                 VALUES (?,?,?,?,?,?,?,?,?,?)
                 ON CONFLICT(attention_id) DO UPDATE SET
                   workspace_id = excluded.workspace_id,
                   run_id = excluded.run_id,
                   work_id = excluded.work_id,
                   kind = excluded.kind,
                   reason = excluded.reason,
                   safe_diagnostic = excluded.safe_diagnostic,
                   status = excluded.status,
                   resolved_at = excluded.resolved_at
                 RETURNING ${ATTENTION_COLUMNS}`,
                [
                  attention.attentionId,
                  attention.workspaceId,
                  attention.runId,
                  attention.workId,
                  attention.kind,
                  attention.reason,
                  attention.safeDiagnostic,
                  attention.status,
                  attention.createdAt,
                  attention.resolvedAt,
                ],
              );
              const inserted = rows[0];
              if (inserted === undefined) {
                return yield* Effect.fail(
                  sqliteAdapterError(
                    `v2 run store raiseAttention returned no row for ${attention.attentionId}`,
                  ),
                );
              }
              return toAttentionRecord(inserted);
            }),
          ),

        resolveAttention: (input) =>
          runWrite(
            "resolveAttention",
            sql
              .unsafe<AttentionRow>(
                `UPDATE arbor_v2_attentions
                 SET status = ?, resolved_at = ?
                 WHERE attention_id = ? AND status = 'open'
                 RETURNING ${ATTENTION_COLUMNS}`,
                [input.status, input.resolvedAt, input.attentionId],
              )
              .pipe(
                Effect.map((rows) =>
                  rows[0] === undefined
                    ? Option.none<V2AttentionRecord>()
                    : Option.some(toAttentionRecord(rows[0])),
                ),
              ),
          ),

        listOpenAttentions: (workspaceId) =>
          runRead(
            "listOpenAttentions",
            (workspaceId === undefined
              ? sql.unsafe<AttentionRow>(
                  `SELECT ${ATTENTION_COLUMNS} FROM arbor_v2_attentions
                   WHERE status = 'open'
                   ORDER BY created_at ASC, attention_id ASC`,
                )
              : sql.unsafe<AttentionRow>(
                  `SELECT ${ATTENTION_COLUMNS} FROM arbor_v2_attentions
                   WHERE status = 'open' AND workspace_id = ?
                   ORDER BY created_at ASC, attention_id ASC`,
                  [workspaceId],
                )
            ).pipe(Effect.map((rows) => rows.map(toAttentionRecord))),
          ),
      };
      return V2RunStore.of(service);
    }),
  );
