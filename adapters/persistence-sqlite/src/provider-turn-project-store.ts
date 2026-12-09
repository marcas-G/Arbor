import type {
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  WorkspaceId,
} from "@arbor/domain";
import type {
  ProviderAttemptObservation,
  ProviderAttemptSummary,
  ProviderContinuationCheckpoint,
  ProviderFailure,
  ProviderFailureTaxonomyVersion,
  ProviderTurnStoreService,
} from "@arbor/ports";
import { TransactionScope } from "@arbor/ports";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { type SqliteAdapterError, sqliteAdapterError } from "./errors.js";
import {
  extractUsageFromCanonicalEventsJson,
  mergePersistedUsage,
  type PersistedAttemptUsage,
  parsePersistedUsageObject,
} from "./provider-attempt-store.js";
import {
  type AttemptRow,
  decodeJson,
  type ProviderTurnStoreDependencies,
  type TurnRow,
  toRecord,
} from "./provider-turn-store-shared.js";
import { withSerializedSqliteRead } from "./transaction.js";

export const PROVIDER_TURN_QUERY_BATCH_SIZE = 500;

export interface ProviderAttemptUsageRow {
  readonly providerTurnId: ProviderTurnId;
  readonly executionId: ExecutionId;
  readonly workspaceId: WorkspaceId;
  readonly modelRef: string;
  readonly wireModelName?: string;
  readonly attemptNo: number;
  readonly outcome: string;
  readonly startedAt: string;
  readonly settledAt: string | null;
  readonly turnSettledAt: string | null;
  readonly usage: PersistedAttemptUsage;
  readonly totalTokens: number;
}

export interface ProviderUsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly attemptCount: number;
}

export interface ProviderProjectUsageSummary extends ProviderUsageTotals {
  readonly byWorkspace: ReadonlyMap<WorkspaceId, ProviderUsageTotals>;
  readonly byModel: ReadonlyMap<string, ProviderUsageTotals>;
}

const resolveAttemptWireModelName = (
  transportMetadataJson: string | null,
): string | undefined => {
  if (transportMetadataJson === null || transportMetadataJson.length === 0) {
    return undefined;
  }
  const meta = decodeJson<Record<string, unknown> | null>(
    transportMetadataJson,
    null,
  );
  if (meta === null) return undefined;
  for (const key of ["wireModelName", "model", "responseModel"] as const) {
    const candidate = meta[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
};

const totalTokensOf = (usage: PersistedAttemptUsage): number =>
  usage.inputTokens +
  usage.outputTokens +
  (usage.cacheReadTokens ?? 0) +
  (usage.cacheWriteTokens ?? 0) +
  (usage.reasoningTokens ?? 0);

const resolveAttemptRowUsage = (row: {
  readonly transport_metadata_json: string | null;
  readonly canonical_event_prefix_json: string | null;
}): PersistedAttemptUsage | null => {
  if (
    row.transport_metadata_json !== null &&
    row.transport_metadata_json.length > 0
  ) {
    const meta = decodeJson<Record<string, unknown> | null>(
      row.transport_metadata_json,
      null,
    );
    const fromMeta = parsePersistedUsageObject(meta?.usage);
    if (fromMeta !== null) return fromMeta;
  }
  return extractUsageFromCanonicalEventsJson(row.canonical_event_prefix_json);
};

const addToTotals = (
  current: ProviderUsageTotals | undefined,
  usage: PersistedAttemptUsage,
): ProviderUsageTotals => {
  const base = current ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    attemptCount: 0,
  };
  return {
    inputTokens: base.inputTokens + usage.inputTokens,
    outputTokens: base.outputTokens + usage.outputTokens,
    cacheReadTokens: base.cacheReadTokens + (usage.cacheReadTokens ?? 0),
    cacheWriteTokens: base.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
    reasoningTokens: base.reasoningTokens + (usage.reasoningTokens ?? 0),
    totalTokens: base.totalTokens + totalTokensOf(usage),
    attemptCount: base.attemptCount + 1,
  };
};

export const listAttemptUsageByProject = (
  sql: SqlClient,
  projectId: ProjectId,
): Effect.Effect<ReadonlyArray<ProviderAttemptUsageRow>, SqliteAdapterError> =>
  withSerializedSqliteRead(
    sql,
    sql.unsafe<{
      readonly provider_turn_id: string;
      readonly execution_id: string;
      readonly workspace_id: string;
      readonly model_ref: string;
      readonly turn_started_at: string;
      readonly turn_settled_at: string | null;
      readonly turn_usage_json: string | null;
      readonly attempt_no: number | null;
      readonly outcome: string | null;
      readonly started_at: string | null;
      readonly settled_at: string | null;
      readonly canonical_event_prefix_json: string | null;
      readonly transport_metadata_json: string | null;
    }>(
      `SELECT pt.provider_turn_id, pt.execution_id, e.workspace_id, pt.model_ref,
              pt.started_at AS turn_started_at, pt.settled_at AS turn_settled_at,
              pt.usage_json AS turn_usage_json,
              pa.attempt_no, pa.outcome, pa.started_at, pa.settled_at,
              pa.canonical_event_prefix_json, pa.transport_metadata_json
         FROM provider_turns pt
         JOIN executions e ON e.execution_id = pt.execution_id
         LEFT JOIN provider_attempts pa ON pa.provider_turn_id = pt.provider_turn_id
        WHERE e.project_id = ?
        ORDER BY pt.provider_turn_id, pa.attempt_no`,
      [projectId],
    ),
  ).pipe(
    Effect.map((rows) => {
      const results: Array<ProviderAttemptUsageRow> = [];
      for (const row of rows) {
        const wireModelName = resolveAttemptWireModelName(
          row.transport_metadata_json,
        );
        if (row.attempt_no === null || row.outcome === null) {
          const turnUsage =
            row.turn_usage_json === null
              ? null
              : parsePersistedUsageObject(
                  decodeJson<unknown>(row.turn_usage_json, null),
                );
          if (turnUsage !== null) {
            results.push({
              providerTurnId: row.provider_turn_id as ProviderTurnId,
              executionId: row.execution_id as ExecutionId,
              workspaceId: row.workspace_id as WorkspaceId,
              modelRef: row.model_ref,
              ...(wireModelName !== undefined ? { wireModelName } : {}),
              attemptNo: 0,
              outcome: row.turn_settled_at === null ? "InProgress" : "Success",
              startedAt: row.turn_started_at,
              settledAt: row.turn_settled_at,
              turnSettledAt: row.turn_settled_at,
              usage: turnUsage,
              totalTokens: totalTokensOf(turnUsage),
            });
          }
          continue;
        }
        let attemptUsage = resolveAttemptRowUsage(row);
        if (
          attemptUsage === null &&
          row.outcome === "Success" &&
          row.turn_usage_json !== null
        ) {
          attemptUsage = parsePersistedUsageObject(
            decodeJson<unknown>(row.turn_usage_json, null),
          );
        }
        if (attemptUsage === null) continue;
        results.push({
          providerTurnId: row.provider_turn_id as ProviderTurnId,
          executionId: row.execution_id as ExecutionId,
          workspaceId: row.workspace_id as WorkspaceId,
          modelRef: row.model_ref,
          ...(wireModelName !== undefined ? { wireModelName } : {}),
          attemptNo: Number(row.attempt_no),
          outcome: row.outcome,
          startedAt: row.started_at ?? row.turn_started_at,
          settledAt: row.settled_at,
          turnSettledAt: row.turn_settled_at,
          usage: attemptUsage,
          totalTokens: totalTokensOf(attemptUsage),
        });
      }
      return results;
    }),
    Effect.mapError((cause) =>
      sqliteAdapterError(
        "failed to list provider attempt usage by project",
        cause,
      ),
    ),
  );

export const summarizeAttemptUsageByProject = (
  sql: SqlClient,
  projectId: ProjectId,
): Effect.Effect<ProviderProjectUsageSummary, SqliteAdapterError> =>
  Effect.map(listAttemptUsageByProject(sql, projectId), (rows) => {
    let totals: ProviderUsageTotals = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      attemptCount: 0,
    };
    const byWorkspace = new Map<WorkspaceId, ProviderUsageTotals>();
    const byModel = new Map<string, ProviderUsageTotals>();
    for (const row of rows) {
      totals = addToTotals(totals, row.usage);
      byWorkspace.set(
        row.workspaceId,
        addToTotals(byWorkspace.get(row.workspaceId), row.usage),
      );
      byModel.set(
        row.modelRef,
        addToTotals(byModel.get(row.modelRef), row.usage),
      );
    }
    return {
      ...totals,
      byWorkspace,
      byModel,
    };
  });

export const providerTurnIdBatches = <A>(
  ids: ReadonlyArray<A>,
): ReadonlyArray<ReadonlyArray<A>> => {
  const batches: Array<ReadonlyArray<A>> = [];
  for (
    let start = 0;
    start < ids.length;
    start += PROVIDER_TURN_QUERY_BATCH_SIZE
  ) {
    batches.push(ids.slice(start, start + PROVIDER_TURN_QUERY_BATCH_SIZE));
  }
  return batches;
};

export const makeProviderTurnProjectStore = (
  dependencies: ProviderTurnStoreDependencies,
): Pick<
  ProviderTurnStoreService,
  | "findUnsettledByTurn"
  | "recordRecoveryDecision"
  | "findUnsettledByProject"
  | "failTurn"
  | "listUsageByProject"
> => {
  const { sql, run } = dependencies;
  return {
    findUnsettledByTurn: (providerTurnId) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const rows = yield* run(
          sql.unsafe<
            TurnRow & {
              readonly execution_policy_json: string | null;
              readonly turn_deadline_at: string | null;
              readonly manifest_json: string | null;
              readonly portable_request_json: string | null;
            }
          >(
            "SELECT t.provider_turn_id, t.execution_id, t.session_id, t.context_epoch, t.model_ref, t.output_contract_ref, t.manifest_id, t.execution_policy_json, t.turn_deadline_at, m.manifest_json, m.portable_request_json FROM provider_turns t LEFT JOIN model_context_manifests m ON m.provider_turn_id = t.provider_turn_id AND m.manifest_id = t.manifest_id WHERE t.provider_turn_id = ? AND t.settled_at IS NULL",
            [providerTurnId],
          ),
        );
        const row = rows[0];
        if (row === undefined) return null;
        const turn = toRecord(row);
        if (turn === null) {
          return yield* Effect.fail<ProviderFailure>({
            _tag: "ProviderFailure",
            kind: "ProtocolViolation",
            taxonomyVersion: "phase1-v2",
            safeDiagnostic: "persisted-provider-turn-id-invalid",
          });
        }
        const attemptRows = yield* run(
          sql.unsafe<AttemptRow>(
            "SELECT provider_turn_id, attempt_no, outcome, provider_error_kind, failure_taxonomy_version, observation_json, canonical_event_prefix_json, delivered_position, continuation_checkpoint_json, retry_safety, retry_decision, retry_strategy, retry_reason FROM provider_attempts WHERE provider_turn_id = ? ORDER BY attempt_no",
            [providerTurnId],
          ),
        );
        const attempts: Array<ProviderAttemptSummary> = attemptRows.map(
          (attempt) => ({
            attemptNo: Number(attempt.attempt_no),
            outcome: attempt.outcome as ProviderAttemptSummary["outcome"],
            providerErrorKind: attempt.provider_error_kind,
            taxonomyVersion:
              attempt.failure_taxonomy_version as ProviderFailureTaxonomyVersion,
            observation: decodeJson<ProviderAttemptObservation | null>(
              attempt.observation_json,
              null,
            ),
            continuationCheckpoint:
              attempt.continuation_checkpoint_json === null
                ? null
                : decodeJson<ProviderContinuationCheckpoint | null>(
                    attempt.continuation_checkpoint_json,
                    null,
                  ),
            retryDecision:
              attempt.retry_safety === null ||
              attempt.retry_decision === null ||
              attempt.retry_reason === null
                ? null
                : {
                    safety: attempt.retry_safety as
                      | "SafeReplay"
                      | "SafeResume"
                      | "UnsafeReplay",
                    decision: attempt.retry_decision as "Retry" | "Stop",
                    strategy:
                      attempt.retry_strategy === null
                        ? null
                        : (attempt.retry_strategy as "Replay" | "Resume"),
                    reason: attempt.retry_reason,
                  },
            canonicalEventPrefixJson: attempt.canonical_event_prefix_json,
            deliveredPosition: attempt.delivered_position,
          }),
        );
        return {
          turn,
          attempts,
          manifestJson: row.manifest_json,
          portableRequestJson: row.portable_request_json,
        };
      }),
    recordRecoveryDecision: (providerTurnId, evidence) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const causeDetail =
          evidence.cause._tag === "ProviderFailure"
            ? evidence.cause.kind
            : evidence.cause._tag === "Timeout"
              ? evidence.cause.phase
              : null;
        yield* run(
          sql.unsafe(
            "INSERT INTO provider_recovery_decisions (provider_turn_id, sequence_no, attempt_no, cause_tag, cause_detail, retry_safety, retry_decision, retry_strategy, retry_reason, decided_at) VALUES (?, (SELECT COALESCE(MAX(sequence_no), -1) + 1 FROM provider_recovery_decisions WHERE provider_turn_id = ?), ?, ?, ?, ?, ?, ?, ?, ?)",
            [
              providerTurnId,
              providerTurnId,
              evidence.attemptNo,
              evidence.cause._tag,
              causeDetail,
              evidence.retryDecision.safety,
              evidence.retryDecision.decision,
              evidence.retryDecision.strategy,
              evidence.retryDecision.reason,
              evidence.decidedAt,
            ],
          ),
        );
      }),
    findUnsettledByProject: (projectId) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const turnRows = yield* run(
          sql.unsafe<
            TurnRow & {
              readonly manifest_json: string | null;
              readonly portable_request_json: string | null;
            }
          >(
            "SELECT pt.provider_turn_id, pt.execution_id, pt.session_id, pt.context_epoch, pt.model_ref, pt.output_contract_ref, pt.manifest_id, pt.execution_policy_json, pt.turn_deadline_at, m.manifest_json, m.portable_request_json FROM provider_turns pt LEFT JOIN model_context_manifests m ON m.provider_turn_id = pt.provider_turn_id AND m.manifest_id = pt.manifest_id JOIN executions e ON e.execution_id = pt.execution_id WHERE e.project_id = ? AND pt.settled_at IS NULL ORDER BY pt.started_at, pt.provider_turn_id",
            [projectId],
          ),
        );
        if (turnRows.length === 0) {
          return [];
        }
        const attemptRows: AttemptRow[] = [];
        for (const ids of providerTurnIdBatches(
          turnRows.map((row) => row.provider_turn_id),
        )) {
          const placeholders = ids.map(() => "?").join(",");
          const batch = yield* run(
            sql.unsafe<AttemptRow>(
              `SELECT provider_turn_id, attempt_no, outcome, provider_error_kind, failure_taxonomy_version, observation_json, canonical_event_prefix_json, delivered_position, continuation_checkpoint_json, retry_safety, retry_decision, retry_strategy, retry_reason FROM provider_attempts WHERE provider_turn_id IN (${placeholders}) ORDER BY provider_turn_id, attempt_no`,
              ids,
            ),
          );
          attemptRows.push(...batch);
        }
        const attemptsByTurn = new Map<
          string,
          Array<{
            readonly attemptNo: number;
            readonly outcome:
              | "InProgress"
              | "Success"
              | "RetryableFailure"
              | "TerminalFailure"
              | "Cancelled"
              | "TimedOut";
            readonly providerErrorKind: string | null;
            readonly taxonomyVersion: ProviderFailureTaxonomyVersion;
            readonly observation: ProviderAttemptObservation | null;
            readonly continuationCheckpoint: ProviderContinuationCheckpoint | null;
            readonly retryDecision: {
              readonly safety: "SafeReplay" | "SafeResume" | "UnsafeReplay";
              readonly decision: "Retry" | "Stop";
              readonly strategy: "Replay" | "Resume" | null;
              readonly reason: string;
            } | null;
            readonly canonicalEventPrefixJson: string;
            readonly deliveredPosition: number | null;
          }>
        >();
        for (const row of attemptRows) {
          const list = attemptsByTurn.get(row.provider_turn_id) ?? [];
          list.push({
            attemptNo: Number(row.attempt_no),
            outcome: row.outcome as
              | "InProgress"
              | "Success"
              | "RetryableFailure"
              | "TerminalFailure"
              | "Cancelled"
              | "TimedOut",
            providerErrorKind: row.provider_error_kind,
            taxonomyVersion:
              row.failure_taxonomy_version as ProviderFailureTaxonomyVersion,
            observation: decodeJson<ProviderAttemptObservation | null>(
              row.observation_json,
              null,
            ),
            continuationCheckpoint:
              row.continuation_checkpoint_json === null
                ? null
                : decodeJson<ProviderContinuationCheckpoint | null>(
                    row.continuation_checkpoint_json,
                    null,
                  ),
            retryDecision:
              row.retry_safety === null ||
              row.retry_decision === null ||
              row.retry_reason === null
                ? null
                : {
                    safety: row.retry_safety as
                      | "SafeReplay"
                      | "SafeResume"
                      | "UnsafeReplay",
                    decision: row.retry_decision as "Retry" | "Stop",
                    strategy:
                      row.retry_strategy === null
                        ? null
                        : (row.retry_strategy as "Replay" | "Resume"),
                    reason: row.retry_reason,
                  },
            canonicalEventPrefixJson: row.canonical_event_prefix_json,
            deliveredPosition: row.delivered_position,
          });
          attemptsByTurn.set(row.provider_turn_id, list);
        }
        const decodedTurns = turnRows.flatMap((row) => {
          const turn = toRecord(row);
          return turn === null ? [] : [{ row, turn }];
        });
        if (decodedTurns.length !== turnRows.length) {
          return yield* Effect.fail<ProviderFailure>({
            _tag: "ProviderFailure",
            kind: "ProtocolViolation",
            taxonomyVersion: "phase1-v2",
            safeDiagnostic: "persisted-provider-turn-id-invalid",
          });
        }
        return decodedTurns.map(({ row, turn }) => ({
          turn,
          attempts: attemptsByTurn.get(row.provider_turn_id) ?? [],
          manifestJson: row.manifest_json,
          portableRequestJson: row.portable_request_json,
        }));
      }),
    failTurn: (providerTurnId, settledAt) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const attemptRows = yield* run(
          sql.unsafe<{
            readonly canonical_event_prefix_json: string | null;
            readonly transport_metadata_json: string | null;
          }>(
            "SELECT canonical_event_prefix_json, transport_metadata_json FROM provider_attempts WHERE provider_turn_id = ? ORDER BY attempt_no",
            [providerTurnId],
          ),
        );
        let summedUsage: PersistedAttemptUsage | null = null;
        for (const attemptRow of attemptRows) {
          summedUsage = mergePersistedUsage(
            summedUsage,
            resolveAttemptRowUsage(attemptRow),
          );
        }
        const usageJson =
          summedUsage === null ? "{}" : JSON.stringify(summedUsage);
        const rows = yield* run(
          sql.unsafe<{ provider_turn_id: string }>(
            "UPDATE provider_turns SET settled_at = ?, finish_reason = 'Failed', usage_json = ? WHERE provider_turn_id = ? AND settled_at IS NULL RETURNING provider_turn_id",
            [settledAt, usageJson, providerTurnId],
          ),
        );
        if (rows.length !== 1) {
          return yield* Effect.fail<ProviderFailure>({
            _tag: "ProviderFailure",
            kind: "UnknownProviderFailure",
            safeDiagnostic: "provider-turn-failure-cas-rejected",
          });
        }
      }),
    listUsageByProject: (projectId) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const rows = yield* run(
          sql.unsafe<{
            readonly provider_turn_id: string;
            readonly workspace_id: string;
            readonly turn_usage_json: string | null;
            readonly turn_settled_at: string | null;
            readonly attempt_no: number | null;
            readonly attempt_outcome: string | null;
            readonly attempt_settled_at: string | null;
            readonly canonical_event_prefix_json: string | null;
            readonly transport_metadata_json: string | null;
          }>(
            `SELECT pt.provider_turn_id AS provider_turn_id,
                    e.workspace_id AS workspace_id,
                    pt.usage_json AS turn_usage_json,
                    pt.settled_at AS turn_settled_at,
                    pa.attempt_no AS attempt_no,
                    pa.outcome AS attempt_outcome,
                    pa.settled_at AS attempt_settled_at,
                    pa.canonical_event_prefix_json AS canonical_event_prefix_json,
                    pa.transport_metadata_json AS transport_metadata_json
               FROM provider_turns pt
               JOIN executions e ON e.execution_id = pt.execution_id
               LEFT JOIN provider_attempts pa ON pa.provider_turn_id = pt.provider_turn_id
              WHERE e.project_id = ?
              ORDER BY pt.provider_turn_id, pa.attempt_no`,
            [projectId],
          ),
        );
        const grouped = new Map<
          string,
          {
            readonly workspaceId: string;
            readonly turnUsageJson: string | null;
            readonly turnSettledAt: string | null;
            nonSuccessUsage: PersistedAttemptUsage | null;
            settledNonSuccessUsage: PersistedAttemptUsage | null;
            latestSettledNonSuccessAt: string | null;
            successAttemptUsage: PersistedAttemptUsage | null;
          }
        >();
        for (const row of rows) {
          let entry = grouped.get(row.provider_turn_id);
          if (entry === undefined) {
            entry = {
              workspaceId: row.workspace_id,
              turnUsageJson: row.turn_usage_json,
              turnSettledAt: row.turn_settled_at,
              nonSuccessUsage: null,
              settledNonSuccessUsage: null,
              latestSettledNonSuccessAt: null,
              successAttemptUsage: null,
            };
            grouped.set(row.provider_turn_id, entry);
          }
          if (row.attempt_no === null || row.attempt_outcome === null) {
            continue;
          }
          const attemptUsage = resolveAttemptRowUsage(row);
          if (attemptUsage === null) continue;
          if (row.attempt_outcome === "Success") {
            entry.successAttemptUsage = mergePersistedUsage(
              entry.successAttemptUsage,
              attemptUsage,
            );
          } else {
            entry.nonSuccessUsage = mergePersistedUsage(
              entry.nonSuccessUsage,
              attemptUsage,
            );
            if (row.attempt_settled_at !== null) {
              entry.settledNonSuccessUsage = mergePersistedUsage(
                entry.settledNonSuccessUsage,
                attemptUsage,
              );
              entry.latestSettledNonSuccessAt = row.attempt_settled_at;
            }
          }
        }
        return Array.from(grouped.values()).map((entry) => {
          if (entry.turnSettledAt !== null) {
            const turnParsed =
              entry.turnUsageJson === null
                ? null
                : parsePersistedUsageObject(
                    decodeJson<unknown>(entry.turnUsageJson, null),
                  );
            const combined =
              entry.successAttemptUsage !== null
                ? mergePersistedUsage(
                    entry.nonSuccessUsage,
                    turnParsed ?? entry.successAttemptUsage,
                  )
                : (entry.nonSuccessUsage ?? turnParsed);
            return {
              workspaceId: entry.workspaceId as never,
              usageJson:
                combined !== null
                  ? JSON.stringify(combined)
                  : entry.turnUsageJson,
              settledAt: entry.turnSettledAt,
            };
          }
          if (entry.settledNonSuccessUsage !== null) {
            return {
              workspaceId: entry.workspaceId as never,
              usageJson: JSON.stringify(entry.settledNonSuccessUsage),
              settledAt: entry.latestSettledNonSuccessAt,
            };
          }
          return {
            workspaceId: entry.workspaceId as never,
            usageJson: entry.turnUsageJson,
            settledAt: null,
          };
        });
      }),
  };
};
