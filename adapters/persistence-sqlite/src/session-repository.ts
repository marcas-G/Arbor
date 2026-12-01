import type { SessionId } from "@arbor/domain";
import {
  Clock,
  type LeaseFencingRejected,
  type SessionEntryKind,
  type SessionEntryRecord,
  type SessionEpochConflict,
  type SessionItemWrite,
  SessionRepository,
  type SessionRepositoryError,
  type SessionSourceConflict,
  type SessionWriteFence,
  sessionEntryKindOf,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { repositoryFailure } from "./repository-error.js";
import {
  buildWorkFrontierFilters,
  type SessionEntryRow,
  type SessionRow,
  type TypedSessionItemRow,
  toSession,
  toSessionEntry,
  toSessionItemRecord,
  WORK_PRECHECKPOINT_ENTRY_LIMIT,
} from "./session-repository/queries.js";

export const SessionRepositoryLive: Layer.Layer<
  SessionRepository,
  never,
  SqlClient | Clock
> = Layer.effect(
  SessionRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const clock = yield* Clock;
    const failure = repositoryFailure("SessionRepository", "session");
    const run = <A>(effect: Effect.Effect<A, SqlError>) =>
      effect.pipe(Effect.mapError(failure));
    const hasTimelineColumns = Effect.gen(function* () {
      const columns = yield* run(
        sql.unsafe<{ name: string }>("PRAGMA table_info(session_entries)"),
      );
      return columns.some((column) => column.name === "item_type");
    });
    const hasExecutionEpisodeColumns = Effect.gen(function* () {
      const columns = yield* run(
        sql.unsafe<{ name: string }>("PRAGMA table_info(executions)"),
      );
      return columns.some((column) => column.name === "episode_kind");
    });
    const hasCausalBindingColumn = Effect.gen(function* () {
      const columns = yield* run(
        sql.unsafe<{ name: string }>("PRAGMA table_info(session_entries)"),
      );
      return columns.some((column) => column.name === "causal_binding_json");
    });
    const checkFence = (fence: SessionWriteFence) =>
      Effect.gen(function* () {
        const fenceNow = yield* clock.now();
        const rows = yield* run(
          sql.unsafe<{ ok: number }>(
            "SELECT 1 AS ok FROM executions e JOIN execution_leases l ON l.execution_id = e.execution_id WHERE e.execution_id = ? AND l.worker_id = ? AND l.worker_incarnation_id = ? AND l.generation = ? AND l.expires_at > ? AND e.settled_at IS NULL",
            [
              fence.executionId,
              fence.workerId,
              fence.workerIncarnationId,
              fence.fencingGeneration,
              fenceNow,
            ],
          ),
        );
        if (rows.length === 0) {
          return yield* Effect.fail<LeaseFencingRejected>({
            _tag: "LeaseFencingRejected",
            executionId: fence.executionId,
            generation: fence.fencingGeneration,
          });
        }
      });
    const appendTyped = (
      sessionId: SessionId,
      write: SessionItemWrite,
      fence: SessionWriteFence,
    ) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        yield* checkFence(fence);
        if (!(yield* hasTimelineColumns)) {
          return yield* Effect.fail<SessionRepositoryError>(
            failure(
              new Error("typed Session Timeline requires migration 0019"),
            ),
          );
        }
        const existing = yield* run(
          sql.unsafe<{ sequence: number; content_hash: string }>(
            "SELECT sequence, content_hash FROM session_entries WHERE session_id = ? AND item_type = ? AND source_kind = ? AND source_ref = ?",
            [sessionId, write.item._tag, write.source.kind, write.source.ref],
          ),
        );
        const prior = existing[0];
        if (prior !== undefined) {
          if (prior.content_hash !== write.contentHash) {
            return yield* Effect.fail<SessionSourceConflict>({
              _tag: "SessionSourceConflict",
              sessionId,
              entryKind: write.item._tag,
              sourceKind: write.source.kind,
              sourceRef: write.source.ref,
            });
          }
          return { sequence: Number(prior.sequence), inserted: false };
        }
        const epochRows = yield* run(
          sql.unsafe<{ context_epoch: number }>(
            "SELECT context_epoch FROM sessions WHERE session_id = ?",
            [sessionId],
          ),
        );
        const currentEpoch = Number(epochRows[0]?.context_epoch ?? -1);
        if (currentEpoch !== Number(write.contextEpoch)) {
          return yield* Effect.fail<SessionEpochConflict>({
            _tag: "SessionEpochConflict",
            sessionId,
            expectedEpoch: Number(write.contextEpoch),
            currentEpoch,
          });
        }
        const now = yield* clock.now();
        const rows = yield* (yield* hasCausalBindingColumn)
          ? run(
              sql.unsafe<{ sequence: number }>(
                "INSERT INTO session_entries (session_id, sequence, entry_kind, item_type, schema_version, context_epoch, payload_json, created_at, source_kind, source_ref, content_hash, causal_binding_json) VALUES (?, COALESCE((SELECT MAX(sequence) + 1 FROM session_entries WHERE session_id = ?), 0), ?, ?, 2, ?, ?, ?, ?, ?, ?, ?) RETURNING sequence",
                [
                  sessionId,
                  sessionId,
                  sessionEntryKindOf(write.item),
                  write.item._tag,
                  write.contextEpoch,
                  JSON.stringify(write.item),
                  now,
                  write.source.kind,
                  write.source.ref,
                  write.contentHash,
                  write.causalBinding === undefined
                    ? null
                    : JSON.stringify(write.causalBinding),
                ],
              ),
            )
          : run(
              sql.unsafe<{ sequence: number }>(
                "INSERT INTO session_entries (session_id, sequence, entry_kind, item_type, schema_version, context_epoch, payload_json, created_at, source_kind, source_ref, content_hash) VALUES (?, COALESCE((SELECT MAX(sequence) + 1 FROM session_entries WHERE session_id = ?), 0), ?, ?, 2, ?, ?, ?, ?, ?, ?) RETURNING sequence",
                [
                  sessionId,
                  sessionId,
                  sessionEntryKindOf(write.item),
                  write.item._tag,
                  write.contextEpoch,
                  JSON.stringify(write.item),
                  now,
                  write.source.kind,
                  write.source.ref,
                  write.contentHash,
                ],
              ),
            );
        return {
          sequence: Number(rows[0]?.sequence ?? 0),
          inserted: true,
        };
      });
    return SessionRepository.of({
      supportsTypedTimeline: () =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* hasTimelineColumns;
        }),
      findById: (sessionId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<SessionRow>(
              "SELECT * FROM sessions WHERE session_id = ?",
              [sessionId],
            ),
          );
          const row = rows[0];
          return row === undefined
            ? Option.none()
            : Option.some(toSession(row));
        }),
      create: (session) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const now = yield* clock.now();
          yield* run(
            sql.unsafe(
              "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,?,?,?)",
              [
                session.sessionId,
                session.binding._tag,
                session.binding._tag === "WorkspacePrimary"
                  ? session.binding.workspaceId
                  : null,
                session.binding._tag === "ExecutionScoped"
                  ? session.binding.executionId
                  : null,
                session.contextEpoch,
                now,
              ],
            ),
          );
        }),
      appendEntry: (sessionId, entry, fence, causalBinding) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          if (fence !== undefined) {
            const fenceNow = yield* clock.now();
            const identity =
              fence.workerId !== undefined &&
              fence.workerIncarnationId !== undefined
                ? {
                    clause:
                      " AND l.worker_id = ? AND l.worker_incarnation_id = ?",
                    params: [fence.workerId, fence.workerIncarnationId],
                  }
                : fence.workerId !== undefined
                  ? { clause: " AND l.worker_id = ?", params: [fence.workerId] }
                  : { clause: "", params: [] };
            const fenceRows = yield* run(
              sql.unsafe<{ ok: number }>(
                `SELECT 1 AS ok FROM executions e JOIN execution_leases l ON l.execution_id = e.execution_id WHERE e.execution_id = ?${identity.clause} AND l.generation = ? AND l.expires_at > ? AND e.settled_at IS NULL`,
                [
                  fence.executionId,
                  ...identity.params,
                  fence.fencingGeneration,
                  fenceNow,
                ],
              ),
            );
            if (fenceRows.length === 0) {
              return yield* Effect.fail<LeaseFencingRejected>({
                _tag: "LeaseFencingRejected",
                executionId: fence.executionId,
                generation: fence.fencingGeneration,
              });
            }
          }
          const now = yield* clock.now();
          const timeline = yield* hasTimelineColumns;
          const causal = timeline && (yield* hasCausalBindingColumn);
          const rows = yield* run(
            causal
              ? sql.unsafe<{ sequence: number }>(
                  "INSERT INTO session_entries (session_id, sequence, entry_kind, item_type, schema_version, context_epoch, payload_json, created_at, causal_binding_json) VALUES (?, COALESCE((SELECT MAX(sequence) + 1 FROM session_entries WHERE session_id = ?), 0), ?, ?, 1, NULL, ?, ?, ?) RETURNING sequence",
                  [
                    sessionId,
                    sessionId,
                    entry.entryKind satisfies SessionEntryKind,
                    `Legacy${entry.entryKind}`,
                    JSON.stringify(entry.payload),
                    now,
                    causalBinding === undefined
                      ? null
                      : JSON.stringify(causalBinding),
                  ],
                )
              : timeline
                ? sql.unsafe<{ sequence: number }>(
                    "INSERT INTO session_entries (session_id, sequence, entry_kind, item_type, schema_version, context_epoch, payload_json, created_at) VALUES (?, COALESCE((SELECT MAX(sequence) + 1 FROM session_entries WHERE session_id = ?), 0), ?, ?, 1, NULL, ?, ?) RETURNING sequence",
                    [
                      sessionId,
                      sessionId,
                      entry.entryKind satisfies SessionEntryKind,
                      `Legacy${entry.entryKind}`,
                      JSON.stringify(entry.payload),
                      now,
                    ],
                  )
                : sql.unsafe<{ sequence: number }>(
                    "INSERT INTO session_entries (session_id, sequence, entry_kind, payload_json, created_at) VALUES (?, COALESCE((SELECT MAX(sequence) + 1 FROM session_entries WHERE session_id = ?), 0), ?, ?, ?) RETURNING sequence",
                    [
                      sessionId,
                      sessionId,
                      entry.entryKind satisfies SessionEntryKind,
                      JSON.stringify(entry.payload),
                      now,
                    ],
                  ),
          );
          return { sequence: Number(rows[0]?.sequence ?? 0) };
        }),
      appendEntryIdempotent: (
        sessionId,
        source,
        entry,
        contentHash,
        fence,
        causalBinding,
      ) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const fenceNow = yield* clock.now();
          const fenceRows = yield* run(
            sql.unsafe<{ ok: number }>(
              "SELECT 1 AS ok FROM executions e JOIN execution_leases l ON l.execution_id = e.execution_id WHERE e.execution_id = ? AND l.worker_id = ? AND l.worker_incarnation_id = ? AND l.generation = ? AND l.expires_at > ? AND e.settled_at IS NULL",
              [
                fence.executionId,
                fence.workerId,
                fence.workerIncarnationId,
                fence.fencingGeneration,
                fenceNow,
              ],
            ),
          );
          if (fenceRows.length === 0) {
            return yield* Effect.fail<LeaseFencingRejected>({
              _tag: "LeaseFencingRejected",
              executionId: fence.executionId,
              generation: fence.fencingGeneration,
            });
          }

          const timeline = yield* hasTimelineColumns;
          const causal = timeline && (yield* hasCausalBindingColumn);
          const existing = yield* run(
            sql.unsafe<{ sequence: number; content_hash: string }>(
              timeline
                ? "SELECT sequence, content_hash FROM session_entries WHERE session_id = ? AND item_type = ? AND source_kind = ? AND source_ref = ?"
                : "SELECT sequence, content_hash FROM session_entries WHERE session_id = ? AND entry_kind = ? AND source_kind = ? AND source_ref = ?",
              [
                sessionId,
                timeline ? `Legacy${entry.entryKind}` : entry.entryKind,
                source.kind,
                source.ref,
              ],
            ),
          );
          const prior = existing[0];
          if (prior !== undefined) {
            if (prior.content_hash !== contentHash) {
              return yield* Effect.fail<SessionSourceConflict>({
                _tag: "SessionSourceConflict",
                sessionId,
                entryKind: entry.entryKind,
                sourceKind: source.kind,
                sourceRef: source.ref,
              });
            }
            return { sequence: Number(prior.sequence), inserted: false };
          }

          const now = yield* clock.now();
          const rows = yield* run(
            causal
              ? sql.unsafe<{ sequence: number }>(
                  "INSERT INTO session_entries (session_id, sequence, entry_kind, item_type, schema_version, context_epoch, payload_json, created_at, source_kind, source_ref, content_hash, causal_binding_json) VALUES (?, COALESCE((SELECT MAX(sequence) + 1 FROM session_entries WHERE session_id = ?), 0), ?, ?, 1, NULL, ?, ?, ?, ?, ?, ?) RETURNING sequence",
                  [
                    sessionId,
                    sessionId,
                    entry.entryKind satisfies SessionEntryKind,
                    `Legacy${entry.entryKind}`,
                    JSON.stringify(entry.payload),
                    now,
                    source.kind,
                    source.ref,
                    contentHash,
                    causalBinding === undefined
                      ? null
                      : JSON.stringify(causalBinding),
                  ],
                )
              : timeline
                ? sql.unsafe<{ sequence: number }>(
                    "INSERT INTO session_entries (session_id, sequence, entry_kind, item_type, schema_version, context_epoch, payload_json, created_at, source_kind, source_ref, content_hash) VALUES (?, COALESCE((SELECT MAX(sequence) + 1 FROM session_entries WHERE session_id = ?), 0), ?, ?, 1, NULL, ?, ?, ?, ?, ?) RETURNING sequence",
                    [
                      sessionId,
                      sessionId,
                      entry.entryKind satisfies SessionEntryKind,
                      `Legacy${entry.entryKind}`,
                      JSON.stringify(entry.payload),
                      now,
                      source.kind,
                      source.ref,
                      contentHash,
                    ],
                  )
                : sql.unsafe<{ sequence: number }>(
                    "INSERT INTO session_entries (session_id, sequence, entry_kind, payload_json, created_at, source_kind, source_ref, content_hash) VALUES (?, COALESCE((SELECT MAX(sequence) + 1 FROM session_entries WHERE session_id = ?), 0), ?, ?, ?, ?, ?, ?) RETURNING sequence",
                    [
                      sessionId,
                      sessionId,
                      entry.entryKind satisfies SessionEntryKind,
                      JSON.stringify(entry.payload),
                      now,
                      source.kind,
                      source.ref,
                      contentHash,
                    ],
                  ),
          );
          return {
            sequence: Number(rows[0]?.sequence ?? 0),
            inserted: true,
          };
        }),
      appendItemIdempotent: (sessionId, write, fence) =>
        appendTyped(sessionId, write, fence),
      listActiveFrontier: (sessionId, contextEpoch, limit) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          if (!(yield* hasTimelineColumns)) return [];
          const rows = yield* run(
            sql.unsafe<TypedSessionItemRow>(
              `SELECT session_id, sequence, entry_kind, item_type, schema_version, context_epoch, payload_json, created_at, source_kind, source_ref, content_hash${(yield* hasCausalBindingColumn) ? ", causal_binding_json" : ", NULL AS causal_binding_json"} FROM session_entries WHERE session_id = ? AND schema_version = 2 AND context_epoch <= ? ORDER BY sequence DESC LIMIT ?`,
              [sessionId, contextEpoch, limit],
            ),
          );
          return [...rows].reverse().map(toSessionItemRecord);
        }),
      listWorkActiveFrontier: (sessionId, currentExecutionId, currentWorkId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          if (!(yield* hasTimelineColumns)) return [];
          const episodeAware = yield* hasExecutionEpisodeColumns;
          const causalBindingAware = yield* hasCausalBindingColumn;
          const {
            workOwnershipFilter,
            causalBindingSelection,
            checkpointWorkOwnershipFilter,
            checkpointWorkOwnershipParams,
            foreignWorkCausalBindingFilter,
            foreignWorkCausalBindingParams,
            executionOwnedSourceFilter,
            executionOwnedSourceParams,
          } = buildWorkFrontierFilters(
            episodeAware,
            causalBindingAware,
            currentExecutionId,
            currentWorkId,
          );
          const checkpointRows = yield* run(
            sql.unsafe<{ sequence: number }>(
              `SELECT sequence FROM session_entries WHERE session_id = ? AND schema_version = 2 AND item_type = 'CompactionCheckpoint' ${workOwnershipFilter} ${checkpointWorkOwnershipFilter} ORDER BY sequence DESC LIMIT 1`,
              [sessionId, ...checkpointWorkOwnershipParams],
            ),
          );
          const checkpointSequence = checkpointRows[0]?.sequence;
          if (checkpointSequence === undefined) {
            const rows = yield* run(
              sql.unsafe<SessionEntryRow>(
                `WITH raw_frontier AS (
                  SELECT * FROM session_entries
                  WHERE session_id = ?
                  ORDER BY sequence DESC
                  LIMIT ?
                )
                SELECT session_id, sequence, entry_kind, payload_json, created_at, source_kind, source_ref, content_hash${causalBindingSelection}
                FROM raw_frontier AS session_entries
                WHERE schema_version = 2 ${workOwnershipFilter} ${foreignWorkCausalBindingFilter} ${executionOwnedSourceFilter}
                  AND NOT (
                    source_kind = 'AgentLoopAction'
                    AND
                    item_type IN ('ToolResult', 'ControlResult')
                    AND json_extract(payload_json, '$.callRef') IS NOT NULL
                    AND NOT EXISTS (
                      SELECT 1
                      FROM raw_frontier AS paired_call
                      WHERE paired_call.item_type = 'ToolCall'
                        AND json_extract(paired_call.payload_json, '$.callRef') =
                            json_extract(session_entries.payload_json, '$.callRef')
                    )
                  )
                ORDER BY sequence`,
                [
                  sessionId,
                  WORK_PRECHECKPOINT_ENTRY_LIMIT,
                  ...foreignWorkCausalBindingParams,
                  ...executionOwnedSourceParams,
                ],
              ),
            );
            return rows.map(toSessionEntry);
          }

          const rows = yield* run(
            sql.unsafe<SessionEntryRow>(
              `SELECT session_id, sequence, entry_kind, payload_json, created_at, source_kind, source_ref, content_hash${causalBindingSelection} FROM session_entries WHERE session_id = ? AND schema_version = 2 AND sequence >= ? ${workOwnershipFilter} ${foreignWorkCausalBindingFilter} ${executionOwnedSourceFilter} ORDER BY sequence`,
              [
                sessionId,
                checkpointSequence,
                ...foreignWorkCausalBindingParams,
                ...executionOwnedSourceParams,
              ],
            ),
          );
          return rows.map(toSessionEntry);
        }),
      commitCompaction: (sessionId, input, fence) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          yield* checkFence(fence);
          if (!(yield* hasTimelineColumns)) {
            return yield* Effect.fail<SessionRepositoryError>(
              failure(
                new Error("typed Session Timeline requires migration 0019"),
              ),
            );
          }
          const existing = yield* run(
            sql.unsafe<{ sequence: number; content_hash: string }>(
              "SELECT sequence, content_hash FROM session_entries WHERE session_id = ? AND item_type = 'CompactionCheckpoint' AND source_kind = ? AND source_ref = ?",
              [sessionId, input.source.kind, input.source.ref],
            ),
          );
          const prior = existing[0];
          if (prior !== undefined) {
            if (prior.content_hash !== input.contentHash) {
              return yield* Effect.fail<SessionSourceConflict>({
                _tag: "SessionSourceConflict",
                sessionId,
                entryKind: "CompactionCheckpoint",
                sourceKind: input.source.kind,
                sourceRef: input.source.ref,
              });
            }
            return {
              sequence: Number(prior.sequence),
              inserted: false,
              newEpoch: input.nextEpoch,
            };
          }
          const epochRows = yield* run(
            sql.unsafe<{ context_epoch: number }>(
              "SELECT context_epoch FROM sessions WHERE session_id = ?",
              [sessionId],
            ),
          );
          const currentEpoch = Number(epochRows[0]?.context_epoch ?? -1);
          if (
            currentEpoch !== Number(input.expectedEpoch) ||
            Number(input.nextEpoch) !== Number(input.expectedEpoch) + 1 ||
            Number(input.checkpoint.fromEpoch) !==
              Number(input.expectedEpoch) ||
            Number(input.checkpoint.toEpoch) !== Number(input.nextEpoch)
          ) {
            return yield* Effect.fail<SessionEpochConflict>({
              _tag: "SessionEpochConflict",
              sessionId,
              expectedEpoch: Number(input.expectedEpoch),
              currentEpoch,
            });
          }
          const updated = yield* run(
            sql.unsafe<{ context_epoch: number }>(
              "UPDATE sessions SET context_epoch = ? WHERE session_id = ? AND context_epoch = ? RETURNING context_epoch",
              [input.nextEpoch, sessionId, input.expectedEpoch],
            ),
          );
          if (updated.length === 0) {
            return yield* Effect.fail<SessionEpochConflict>({
              _tag: "SessionEpochConflict",
              sessionId,
              expectedEpoch: Number(input.expectedEpoch),
              currentEpoch,
            });
          }
          const appended = yield* appendTyped(
            sessionId,
            {
              item: input.checkpoint,
              contextEpoch: input.nextEpoch,
              source: input.source,
              contentHash: input.contentHash,
              ...(input.causalBinding === undefined
                ? {}
                : { causalBinding: input.causalBinding }),
            },
            fence,
          );
          return { ...appended, newEpoch: input.nextEpoch };
        }),
      listEntries: (sessionId, afterSequence, limit) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<SessionEntryRow>(
              `SELECT session_id, sequence, entry_kind, payload_json, created_at, source_kind, source_ref, content_hash${(yield* hasCausalBindingColumn) ? ", causal_binding_json" : ", NULL AS causal_binding_json"} FROM session_entries WHERE session_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`,
              [sessionId, afterSequence, limit],
            ),
          );
          return rows.map(toSessionEntry);
        }),
      listRecentEntries: (sessionId, limit) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const columns = yield* run(
            sql.unsafe<{ name: string }>("PRAGMA table_info(session_entries)"),
          );
          const hasSources = columns.some(
            (column) => column.name === "source_kind",
          );
          const hasTimeline = columns.some(
            (column) => column.name === "item_type",
          );
          const selection = hasSources
            ? "session_id, sequence, entry_kind, payload_json, created_at, source_kind, source_ref, content_hash"
            : "session_id, sequence, entry_kind, payload_json, created_at, NULL AS source_kind, NULL AS source_ref, NULL AS content_hash";
          const checkpointFloor = hasTimeline
            ? Number(
                (yield* run(
                  sql.unsafe<{ sequence: number }>(
                    "SELECT sequence FROM session_entries WHERE session_id = ? AND item_type = 'CompactionCheckpoint' ORDER BY sequence DESC LIMIT 1",
                    [sessionId],
                  ),
                ))[0]?.sequence ?? -1,
              )
            : -1;
          const checkpointRows =
            checkpointFloor < 0
              ? []
              : yield* run(
                  sql.unsafe<SessionEntryRow>(
                    `SELECT ${selection} FROM session_entries WHERE session_id = ? AND sequence = ? LIMIT 1`,
                    [sessionId, checkpointFloor],
                  ),
                );
          const checkpointEntry =
            checkpointRows[0] === undefined
              ? undefined
              : toSessionEntry(checkpointRows[0]);
          if (checkpointEntry === undefined && limit <= 0) {
            return [];
          }
          const rows =
            checkpointEntry === undefined
              ? yield* run(
                  sql.unsafe<SessionEntryRow>(
                    `SELECT ${selection} FROM session_entries WHERE session_id = ? AND sequence >= ? ORDER BY sequence DESC LIMIT ?`,
                    [sessionId, checkpointFloor, limit],
                  ),
                )
              : yield* run(
                  sql.unsafe<SessionEntryRow>(
                    `SELECT ${selection} FROM session_entries WHERE session_id = ? AND sequence > ? ORDER BY sequence`,
                    [sessionId, checkpointFloor],
                  ),
                );
          const recent = (
            checkpointEntry === undefined ? [...rows].reverse() : rows
          ).map(toSessionEntry);
          const withCheckpoint = (
            frontier: ReadonlyArray<SessionEntryRecord>,
          ): ReadonlyArray<SessionEntryRecord> =>
            checkpointEntry === undefined
              ? frontier
              : [checkpointEntry, ...frontier];
          if (recent.length === 0) return withCheckpoint(recent);
          let causalFloor = recent[0]?.sequence ?? checkpointFloor;
          let closed = recent;
          while (closed.length > 0) {
            const resultRefs = closed.flatMap((entry) => {
              if (
                entry.entryKind !== "Observation" ||
                typeof entry.payload !== "object" ||
                entry.payload === null
              ) {
                return [];
              }
              const payload = entry.payload as {
                readonly _tag?: unknown;
                readonly callRef?: unknown;
              };
              return (payload._tag === "ToolResult" ||
                payload._tag === "ControlResult") &&
                typeof payload.callRef === "string"
                ? [payload.callRef]
                : [];
            });
            let expandedFloor = causalFloor;
            for (const callRef of new Set(resultRefs)) {
              const callRows = yield* run(
                sql.unsafe<{ sequence: number }>(
                  `SELECT sequence FROM session_entries WHERE session_id = ? AND sequence ${checkpointEntry === undefined ? ">=" : ">"} ? AND item_type = 'ToolCall' AND json_extract(payload_json, '$.callRef') = ? ORDER BY sequence DESC LIMIT 1`,
                  [sessionId, checkpointFloor, callRef],
                ),
              );
              const callSequence = callRows[0]?.sequence;
              if (callSequence !== undefined) {
                expandedFloor = Math.min(expandedFloor, Number(callSequence));
              }
            }
            if (expandedFloor >= causalFloor) return withCheckpoint(closed);
            causalFloor = expandedFloor;
            const closedRows = yield* run(
              sql.unsafe<SessionEntryRow>(
                `SELECT ${selection} FROM session_entries WHERE session_id = ? AND sequence >= ? ORDER BY sequence`,
                [sessionId, causalFloor],
              ),
            );
            closed = closedRows.map(toSessionEntry);
          }
          return withCheckpoint(closed);
        }),
      listSessionsByWorkspace: (workspaceId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<{ session_id: string }>(
              "SELECT session_id FROM sessions WHERE workspace_id = ? UNION SELECT s.session_id FROM sessions s JOIN executions e ON e.session_id = s.session_id WHERE e.workspace_id = ? ORDER BY session_id",
              [workspaceId, workspaceId],
            ),
          );
          return rows.map((row) => row.session_id as SessionId);
        }),
    });
  }),
);
