import type { ExecutionId } from "@arbor/domain";
import type {
  ReadmissionGateIntegrityFailure,
  ReadmissionGateStoreError,
  ReadmissionSourceKind,
  ReadmissionTargetMismatch,
  WorkReadmissionGateStoreService,
} from "@arbor/ports";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { chunkSqlParams } from "../client.js";
import {
  decodeJson,
  type EventRow,
  type ExecutionRow,
  type ExecutionScopeRow,
  exactEpisode,
  type FactRow,
  type IntegrityMaker,
  record,
  type TargetRow,
} from "./predicates.js";

export type ReadmissionGateFailure =
  | ReadmissionTargetMismatch
  | ReadmissionGateIntegrityFailure
  | ReadmissionGateStoreError;

export type WorkReadmissionGateInput = Parameters<
  WorkReadmissionGateStoreService["hasBlockingSource"]
>[0];

export type SqlRunner = <A>(
  effect: Effect.Effect<A, SqlError>,
) => Effect.Effect<A, ReadmissionGateFailure>;

export type Candidate = {
  readonly executionId: ExecutionId;
  readonly kind: Exclude<
    ReadmissionSourceKind,
    "TerminalProviderFailureSettlement"
  >;
  readonly fact?: FactRow;
  readonly event?: EventRow;
};

export const loadFactAndEventCandidatesInputs = (
  sql: SqlClient,
  run: SqlRunner,
  input: WorkReadmissionGateInput,
): Effect.Effect<
  {
    readonly facts: ReadonlyArray<FactRow>;
    readonly events: ReadonlyArray<EventRow>;
  },
  ReadmissionGateFailure
> =>
  Effect.gen(function* () {
    const facts = yield* run(
      sql.unsafe<FactRow>(
        `SELECT attention_fact_id, event_id, project_id, execution_id,
                target_workspace_id, logical_action_id, failure_code,
                'DeliverReplayFact' AS fact_kind, message_id AS detail_id
           FROM deliver_replay_attention_facts
          WHERE target_workspace_id = ?
         UNION ALL
         SELECT attention_fact_id, event_id, project_id, execution_id,
                target_workspace_id, logical_action_id, failure_code,
                'AssignWorkBindingFact' AS fact_kind,
                committed_command_id AS detail_id
           FROM assign_work_binding_attention_facts
          WHERE target_workspace_id = ?`,
        [input.workspaceId, input.workspaceId],
      ),
    );
    const events = yield* run(
      sql.unsafe<EventRow>(
        `SELECT event_id, project_id, event_type, event_version,
                aggregate_ref, correlation_ref, payload_json
           FROM domain_events
          WHERE project_id = ?
            AND event_type IN ('DeliverReplayEscalated',
                               'AssignWorkTargetBindingEscalated',
                               'ReconciliationEscalated')
         UNION
         SELECT event_id, project_id, event_type, event_version,
                aggregate_ref, correlation_ref, payload_json
           FROM domain_events
          WHERE aggregate_ref = ?
            AND event_type IN ('DeliverReplayEscalated',
                               'AssignWorkTargetBindingEscalated',
                               'ReconciliationEscalated')
          ORDER BY event_id`,
        [input.projectId, input.workspaceId],
      ),
    );
    return { facts, events };
  });

export const loadWorksByIdForCandidates = (
  sql: SqlClient,
  run: SqlRunner,
  executionsById: ReadonlyMap<string, ExecutionRow>,
  unresolvedCandidates: ReadonlyArray<Candidate>,
): Effect.Effect<ReadonlyMap<string, TargetRow>, ReadmissionGateFailure> =>
  Effect.gen(function* () {
    const workIdsToLoad = new Set<string>();
    for (const candidate of unresolvedCandidates) {
      const execution = executionsById.get(candidate.executionId);
      if (execution === undefined || execution.episode_json === null) continue;
      try {
        const decoded = exactEpisode(execution);
        if (
          decoded.episode?._tag === "WorkEpisode" &&
          typeof decoded.episode.workId === "string"
        ) {
          workIdsToLoad.add(decoded.episode.workId);
        }
      } catch {
        // Episode validation failures are surfaced deterministically in loop below.
      }
    }
    const worksById = new Map<string, TargetRow>();
    for (const chunk of chunkSqlParams([...workIdsToLoad])) {
      const placeholders = chunk.map(() => "?").join(",");
      const workRows = yield* run(
        sql.unsafe<TargetRow>(
          `SELECT work_id, project_id, workspace_id, revision FROM works WHERE work_id IN (${placeholders})`,
          chunk,
        ),
      );
      for (const workRow of workRows) {
        worksById.set(workRow.work_id, workRow);
      }
    }
    return worksById;
  });

export const collectReconciliationEventCandidates = (
  sql: SqlClient,
  run: SqlRunner,
  input: WorkReadmissionGateInput,
  executionsById: ReadonlyMap<string, ExecutionRow>,
  events: ReadonlyArray<EventRow>,
  makeIntegrity: IntegrityMaker,
  candidates: Array<Candidate>,
): Effect.Effect<void, ReadmissionGateFailure> =>
  Effect.gen(function* () {
    const executionScopeCache = new Map<string, ExecutionScopeRow | null>();
    const missingExecutionIds = new Set<string>();
    for (const event of events) {
      if (
        event.event_type !== "ReconciliationEscalated" ||
        event.project_id !== input.projectId
      ) {
        continue;
      }
      if (!executionsById.has(event.aggregate_ref)) {
        missingExecutionIds.add(event.aggregate_ref);
      }
      try {
        const parsed = record(decodeJson(event.payload_json));
        if (
          typeof parsed?.executionId === "string" &&
          !executionsById.has(parsed.executionId)
        ) {
          missingExecutionIds.add(parsed.executionId);
        }
      } catch {
        // Malformed payload handled per-event below.
      }
    }
    for (const chunk of chunkSqlParams([...missingExecutionIds])) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = yield* run(
        sql.unsafe<ExecutionScopeRow>(
          `SELECT execution_id, project_id, workspace_id
             FROM executions WHERE execution_id IN (${placeholders})`,
          chunk,
        ),
      );
      for (const id of chunk) {
        executionScopeCache.set(id, null);
      }
      for (const row of rows) {
        executionScopeCache.set(row.execution_id, row);
      }
    }
    const findExecutionScope = (executionId: string) =>
      Effect.gen(function* () {
        const known = executionsById.get(executionId);
        if (known !== undefined) return known;
        if (executionScopeCache.has(executionId)) {
          return executionScopeCache.get(executionId) ?? null;
        }
        const rows = yield* run(
          sql.unsafe<ExecutionScopeRow>(
            `SELECT execution_id, project_id, workspace_id
               FROM executions WHERE execution_id = ?`,
            [executionId],
          ),
        );
        const found = rows[0] ?? null;
        executionScopeCache.set(executionId, found);
        return found;
      });
    for (const event of events) {
      if (
        event.event_type !== "ReconciliationEscalated" ||
        event.project_id !== input.projectId
      ) {
        continue;
      }
      let payload: Record<string, unknown> | null = null;
      try {
        payload = record(decodeJson(event.payload_json));
      } catch {
        const aggregateScope = yield* findExecutionScope(event.aggregate_ref);
        if (aggregateScope === null) {
          return yield* Effect.fail(
            makeIntegrity(
              "SourceExecutionMissing",
              event.aggregate_ref as ExecutionId,
              "ReconciliationEscalationEvent",
            ),
          );
        }
        if (aggregateScope.project_id !== input.projectId) {
          return yield* Effect.fail(
            makeIntegrity(
              "SourceProjectMismatch",
              event.aggregate_ref as ExecutionId,
              "ReconciliationEscalationEvent",
            ),
          );
        }
        if (aggregateScope.workspace_id !== input.workspaceId) continue;
        return yield* Effect.fail(
          makeIntegrity(
            "SourceEventExecutionMismatch",
            event.aggregate_ref as ExecutionId,
            "ReconciliationEscalationEvent",
          ),
        );
      }
      const executionId = payload?.executionId;
      const payloadExecutionId =
        typeof executionId === "string" ? executionId : undefined;
      if (
        payloadExecutionId === undefined ||
        event.aggregate_ref !== payloadExecutionId
      ) {
        const aggregateScope = yield* findExecutionScope(event.aggregate_ref);
        if (aggregateScope === null) {
          return yield* Effect.fail(
            makeIntegrity(
              "SourceExecutionMissing",
              event.aggregate_ref as ExecutionId,
              "ReconciliationEscalationEvent",
            ),
          );
        }
        if (aggregateScope.project_id !== input.projectId) {
          return yield* Effect.fail(
            makeIntegrity(
              "SourceProjectMismatch",
              event.aggregate_ref as ExecutionId,
              "ReconciliationEscalationEvent",
            ),
          );
        }
        const aggregateInRequestedWorkspace =
          aggregateScope.workspace_id === input.workspaceId;
        if (payloadExecutionId === undefined) {
          if (!aggregateInRequestedWorkspace) continue;
          return yield* Effect.fail(
            makeIntegrity(
              "SourceEventExecutionMismatch",
              event.aggregate_ref as ExecutionId,
              "ReconciliationEscalationEvent",
            ),
          );
        }
        const payloadScope = yield* findExecutionScope(payloadExecutionId);
        if (payloadScope === null) {
          if (!aggregateInRequestedWorkspace) continue;
          return yield* Effect.fail(
            makeIntegrity(
              "SourceExecutionMissing",
              payloadExecutionId as ExecutionId,
              "ReconciliationEscalationEvent",
            ),
          );
        }
        if (payloadScope.project_id !== input.projectId) {
          if (!aggregateInRequestedWorkspace) continue;
          return yield* Effect.fail(
            makeIntegrity(
              "SourceProjectMismatch",
              payloadExecutionId as ExecutionId,
              "ReconciliationEscalationEvent",
            ),
          );
        }
        if (
          !aggregateInRequestedWorkspace &&
          payloadScope.workspace_id !== input.workspaceId
        ) {
          continue;
        }
        return yield* Effect.fail(
          makeIntegrity(
            "SourceEventExecutionMismatch",
            (aggregateInRequestedWorkspace
              ? event.aggregate_ref
              : payloadExecutionId) as ExecutionId,
            "ReconciliationEscalationEvent",
          ),
        );
      }
      const executionScope = yield* findExecutionScope(payloadExecutionId);
      if (executionScope === null) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceExecutionMissing",
            payloadExecutionId as ExecutionId,
            "ReconciliationEscalationEvent",
          ),
        );
      }
      if (executionScope.project_id !== input.projectId) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceProjectMismatch",
            payloadExecutionId as ExecutionId,
            "ReconciliationEscalationEvent",
          ),
        );
      }
      if (executionScope.workspace_id !== input.workspaceId) continue;
      if (
        Number(event.event_version) !== 1 ||
        typeof payload?.invocationRefsFingerprint !== "string" ||
        !Array.isArray(payload.refs)
      ) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceEventExecutionMismatch",
            payloadExecutionId as ExecutionId,
            "ReconciliationEscalationEvent",
          ),
        );
      }
      candidates.push({
        executionId: payloadExecutionId as ExecutionId,
        kind: "ReconciliationEscalationEvent",
        event,
      });
    }
  });
