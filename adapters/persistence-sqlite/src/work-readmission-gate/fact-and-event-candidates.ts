import { type ExecutionId, encodeExecutionEpisodeBinding } from "@arbor/domain";
import type {
  ReadmissionBlockingSource,
  ReadmissionGateIntegrityFailure,
  ReadmissionGateStoreError,
  ReadmissionSourceKind,
  ReadmissionTargetMismatch,
  SandboxProviderUnavailableStoreService,
  TransactionScope,
  WorkReadmissionGateStoreService,
} from "@arbor/ports";

type ReadmissionGateFailure =
  | ReadmissionTargetMismatch
  | ReadmissionGateIntegrityFailure
  | ReadmissionGateStoreError;

type WorkReadmissionGateInput = Parameters<
  WorkReadmissionGateStoreService["hasBlockingSource"]
>[0];

import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { repositoryFailure } from "../repository-error.js";
import {
  areAllInvocationRefsResolvedForReadmission,
  extractOutcomeUnknownInvocationRefs,
  listOutcomeUnknownDispositionsByExecution,
} from "./outcome-unknown.js";
import {
  blockingExecutionFailure,
  decodeJson,
  type EventRow,
  type ExecutionRow,
  type ExecutionScopeRow,
  exactEpisode,
  type FactRow,
  type IntegrityMaker,
  isFailureCode,
  outcomeUnknown,
  record,
  runtimeSafetyStop,
  type TargetRow,
} from "./predicates.js";

type SqlRunner = <A>(
  effect: Effect.Effect<A, SqlError>,
) => Effect.Effect<A, ReadmissionGateFailure>;

type Candidate = {
  readonly executionId: ExecutionId;
  readonly kind: Exclude<
    ReadmissionSourceKind,
    "TerminalProviderFailureSettlement"
  >;
  readonly fact?: FactRow;
  readonly event?: EventRow;
};

export const findSandboxUnavailableBlockingSource = (
  sandboxUnavailable: SandboxProviderUnavailableStoreService,
  input: WorkReadmissionGateInput,
  executionsById: ReadonlyMap<string, ExecutionRow>,
  makeIntegrity: IntegrityMaker,
): Effect.Effect<
  Option.Option<ReadmissionBlockingSource>,
  ReadmissionGateFailure,
  TransactionScope
> =>
  Effect.gen(function* () {
    const sandboxUnavailableFacts = yield* sandboxUnavailable
      .list(input.projectId)
      .pipe(
        Effect.mapError(
          repositoryFailure(
            "WorkReadmissionGateStore",
            "sandbox-provider-unavailable-fact",
          ),
        ),
      );
    for (const fact of sandboxUnavailableFacts) {
      if (fact.workspaceId !== input.workspaceId) continue;
      const execution = executionsById.get(fact.executionId);
      if (execution === undefined) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceExecutionMissing",
            fact.executionId,
            "SandboxProviderUnavailableFact",
          ),
        );
      }
      if (
        execution.project_id !== fact.projectId ||
        execution.workspace_id !== fact.workspaceId
      ) {
        return yield* Effect.fail(
          makeIntegrity(
            execution.project_id !== fact.projectId
              ? "SourceProjectMismatch"
              : "SourceWorkspaceMismatch",
            fact.executionId,
            "SandboxProviderUnavailableFact",
          ),
        );
      }
      if (execution.episode_json === null) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceEpisodeStateMissing",
            fact.executionId,
            "SandboxProviderUnavailableFact",
          ),
        );
      }
      const decoded = exactEpisode(execution);
      if (decoded.episode === undefined) {
        return yield* Effect.fail(
          makeIntegrity(
            decoded.reason,
            fact.executionId,
            "SandboxProviderUnavailableFact",
          ),
        );
      }
      if (
        encodeExecutionEpisodeBinding(fact.episodeBinding) !==
        execution.episode_json
      ) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceFactEpisodeMismatch",
            fact.executionId,
            "SandboxProviderUnavailableFact",
          ),
        );
      }
      if (fact.episodeBinding._tag !== "WorkEpisode") continue;
      if (decoded.episode._tag !== "WorkEpisode") {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceFactEpisodeMismatch",
            fact.executionId,
            "SandboxProviderUnavailableFact",
          ),
        );
      }
      if (fact.episodeBinding.workId !== input.workId) continue;
      if (fact.episodeBinding.targetWorkRevision > input.workRevision) {
        return yield* Effect.fail(
          makeIntegrity(
            "FutureWorkRevision",
            fact.executionId,
            "SandboxProviderUnavailableFact",
          ),
        );
      }
      if (fact.episodeBinding.targetWorkRevision === input.workRevision) {
        return Option.some({
          sourceKind: "SandboxProviderUnavailableFact" as const,
          executionId: fact.executionId,
        });
      }
    }
    return Option.none();
  });

const collectSettlementCandidates = (
  input: WorkReadmissionGateInput,
  executions: ReadonlyArray<ExecutionRow>,
  makeIntegrity: IntegrityMaker,
  candidates: Array<Candidate>,
): Effect.Effect<void, ReadmissionGateFailure> =>
  Effect.gen(function* () {
    for (const execution of executions) {
      if (
        execution.workspace_id !== input.workspaceId ||
        execution.settled_at === null
      ) {
        continue;
      }
      if (execution.settlement_kind === "Interrupted") {
        try {
          if (runtimeSafetyStop(execution)) {
            candidates.push({
              executionId: execution.execution_id as ExecutionId,
              kind: "RuntimeSafetyStopSettlement",
            });
          }
        } catch {
          return yield* Effect.fail(
            makeIntegrity(
              "SettlementMalformed",
              execution.execution_id as ExecutionId,
              "RuntimeSafetyStopSettlement",
            ),
          );
        }
      } else if (execution.settlement_kind === "Failed") {
        try {
          if (blockingExecutionFailure(execution)) {
            candidates.push({
              executionId: execution.execution_id as ExecutionId,
              kind: "RuntimeSafetyStopSettlement",
            });
          }
        } catch {
          return yield* Effect.fail(
            makeIntegrity(
              "SettlementMalformed",
              execution.execution_id as ExecutionId,
              "RuntimeSafetyStopSettlement",
            ),
          );
        }
      } else if (execution.settlement_kind === "OutcomeUnknown") {
        try {
          if (outcomeUnknown(execution)) {
            candidates.push({
              executionId: execution.execution_id as ExecutionId,
              kind: "OutcomeUnknownSettlement",
            });
          }
        } catch {
          return yield* Effect.fail(
            makeIntegrity(
              "SettlementMalformed",
              execution.execution_id as ExecutionId,
              "OutcomeUnknownSettlement",
            ),
          );
        }
      }
    }
  });

const collectFactCandidates = (
  input: WorkReadmissionGateInput,
  facts: ReadonlyArray<FactRow>,
  eventsById: ReadonlyMap<string, EventRow>,
  makeIntegrity: IntegrityMaker,
  candidates: Array<Candidate>,
): Effect.Effect<void, ReadmissionGateFailure> =>
  Effect.gen(function* () {
    for (const fact of facts) {
      if (
        fact.project_id !== input.projectId ||
        fact.target_workspace_id !== input.workspaceId ||
        !isFailureCode(fact.fact_kind, fact.failure_code)
      ) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceFactEventMismatch",
            fact.execution_id as ExecutionId,
            fact.fact_kind,
          ),
        );
      }
      const event = eventsById.get(fact.event_id);
      if (event === undefined) {
        if (fact.fact_kind !== "DeliverReplayFact") {
          return yield* Effect.fail(
            makeIntegrity(
              "SourceFactEventMismatch",
              fact.execution_id as ExecutionId,
              fact.fact_kind,
            ),
          );
        }
        candidates.push({
          executionId: fact.execution_id as ExecutionId,
          kind: fact.fact_kind,
          fact,
        });
        continue;
      }
      let payload: Record<string, unknown> | null = null;
      try {
        payload = record(decodeJson(event.payload_json));
      } catch {
        // handled by the bounded witness mismatch below
      }
      const isDeliver = fact.fact_kind === "DeliverReplayFact";
      const expectedType = isDeliver
        ? "DeliverReplayEscalated"
        : "AssignWorkTargetBindingEscalated";
      const eventMatches =
        event.project_id === fact.project_id &&
        event.event_type === expectedType &&
        Number(event.event_version) === 1 &&
        event.aggregate_ref === fact.target_workspace_id &&
        event.correlation_ref === fact.logical_action_id &&
        payload?.executionId === fact.execution_id &&
        payload?.targetWorkspaceId === fact.target_workspace_id &&
        payload?.logicalActionId === fact.logical_action_id &&
        payload?.failureCode === fact.failure_code &&
        payload?.attentionFactId === fact.attention_fact_id &&
        (isDeliver
          ? payload?.messageId === fact.detail_id
          : payload?.committedCommandId === fact.detail_id);
      if (!eventMatches) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceFactEventMismatch",
            fact.execution_id as ExecutionId,
            fact.fact_kind,
          ),
        );
      }
      candidates.push({
        executionId: fact.execution_id as ExecutionId,
        kind: fact.fact_kind,
        fact,
        event,
      });
    }
  });

const collectReconciliationEventCandidates = (
  sql: SqlClient,
  run: SqlRunner,
  input: WorkReadmissionGateInput,
  executionsById: ReadonlyMap<string, ExecutionRow>,
  events: ReadonlyArray<EventRow>,
  makeIntegrity: IntegrityMaker,
  candidates: Array<Candidate>,
): Effect.Effect<void, ReadmissionGateFailure> =>
  Effect.gen(function* () {
    const findExecutionScope = (executionId: string) =>
      Effect.gen(function* () {
        const known = executionsById.get(executionId);
        if (known !== undefined) return known;
        const rows = yield* run(
          sql.unsafe<ExecutionScopeRow>(
            `SELECT execution_id, project_id, workspace_id
               FROM executions WHERE execution_id = ?`,
            [executionId],
          ),
        );
        return rows[0] ?? null;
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

export const findFactOrEventBlockingSource = (
  sql: SqlClient,
  run: SqlRunner,
  input: WorkReadmissionGateInput,
  executions: ReadonlyArray<ExecutionRow>,
  executionsById: ReadonlyMap<string, ExecutionRow>,
  makeIntegrity: IntegrityMaker,
): Effect.Effect<
  Option.Option<ReadmissionBlockingSource>,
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
          WHERE event_type IN ('DeliverReplayEscalated',
                               'AssignWorkTargetBindingEscalated',
                               'ReconciliationEscalated')
            AND (project_id = ? OR aggregate_ref = ?)
          ORDER BY event_id`,
        [input.projectId, input.workspaceId],
      ),
    );
    const eventsById = new Map(events.map((event) => [event.event_id, event]));
    const candidates: Array<Candidate> = [];
    yield* collectSettlementCandidates(
      input,
      executions,
      makeIntegrity,
      candidates,
    );
    yield* collectFactCandidates(
      input,
      facts,
      eventsById,
      makeIntegrity,
      candidates,
    );
    yield* collectReconciliationEventCandidates(
      sql,
      run,
      input,
      executionsById,
      events,
      makeIntegrity,
      candidates,
    );

    const dispositionsByExecution = yield* run(
      listOutcomeUnknownDispositionsByExecution(
        sql,
        input.projectId,
        input.workspaceId,
      ),
    );
    const isCandidateResolvedByAction = (candidate: Candidate): boolean => {
      const dispositions = dispositionsByExecution.get(candidate.executionId);
      if (dispositions === undefined) return false;
      if (candidate.kind === "OutcomeUnknownSettlement") {
        const execution = executionsById.get(candidate.executionId);
        if (execution === undefined) return false;
        try {
          const refs = extractOutcomeUnknownInvocationRefs(
            execution.settlement_kind,
            execution.settlement_json,
            execution.settled_at,
          );
          return (
            refs !== null &&
            areAllInvocationRefsResolvedForReadmission(refs, dispositions)
          );
        } catch {
          return false;
        }
      }
      if (candidate.kind === "ReconciliationEscalationEvent") {
        if (candidate.event === undefined) return false;
        try {
          const payload = record(decodeJson(candidate.event.payload_json));
          const rawRefs = payload?.refs;
          if (!Array.isArray(rawRefs) || rawRefs.length === 0) return false;
          const refs = rawRefs.filter(
            (ref): ref is string => typeof ref === "string" && ref.length > 0,
          );
          if (refs.length !== rawRefs.length) return false;
          return areAllInvocationRefsResolvedForReadmission(refs, dispositions);
        } catch {
          return false;
        }
      }
      return false;
    };
    const seen = new Set<string>();
    for (const candidate of candidates.filter(
      (candidate) => !isCandidateResolvedByAction(candidate),
    )) {
      const candidateKey = `${candidate.executionId}:${candidate.kind}:${candidate.event?.event_id ?? candidate.fact?.attention_fact_id ?? "settlement"}`;
      if (seen.has(candidateKey)) continue;
      seen.add(candidateKey);
      const execution = executionsById.get(candidate.executionId);
      if (execution === undefined) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceExecutionMissing",
            candidate.executionId,
            candidate.kind,
          ),
        );
      }
      if (execution.project_id !== input.projectId) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceProjectMismatch",
            candidate.executionId,
            candidate.kind,
          ),
        );
      }
      if (execution.workspace_id !== input.workspaceId) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceWorkspaceMismatch",
            candidate.executionId,
            candidate.kind,
          ),
        );
      }
      if (execution.episode_json === null) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceEpisodeStateMissing",
            candidate.executionId,
            candidate.kind,
          ),
        );
      }
      const decoded = exactEpisode(execution);
      if (decoded.episode === undefined) {
        return yield* Effect.fail(
          makeIntegrity(decoded.reason, candidate.executionId, candidate.kind),
        );
      }
      if (decoded.episode._tag !== "WorkEpisode") continue;
      if (
        decoded.episode.workId === undefined ||
        decoded.episode.targetWorkRevision === undefined
      ) {
        return yield* Effect.fail(
          makeIntegrity(
            "EpisodeMalformed",
            candidate.executionId,
            candidate.kind,
          ),
        );
      }
      const sourceWorkRows = yield* run(
        sql.unsafe<TargetRow>(
          "SELECT work_id, project_id, workspace_id, revision FROM works WHERE work_id = ?",
          [decoded.episode.workId],
        ),
      );
      const sourceWork = sourceWorkRows[0];
      if (sourceWork === undefined) {
        return yield* Effect.fail(
          makeIntegrity("WorkMissing", candidate.executionId, candidate.kind),
        );
      }
      if (
        sourceWork.project_id !== input.projectId ||
        sourceWork.workspace_id !== input.workspaceId
      ) {
        return yield* Effect.fail(
          makeIntegrity(
            "WorkScopeMismatch",
            candidate.executionId,
            candidate.kind,
          ),
        );
      }
      const sourceRevision = decoded.episode.targetWorkRevision;
      const currentRevision = Number(sourceWork.revision);
      if (sourceRevision > currentRevision) {
        return yield* Effect.fail(
          makeIntegrity(
            "FutureWorkRevision",
            candidate.executionId,
            candidate.kind,
          ),
        );
      }
      if (
        decoded.episode.workId === input.workId &&
        sourceRevision === input.workRevision
      ) {
        return Option.some({
          sourceKind: candidate.kind,
          executionId: candidate.executionId,
        });
      }
    }
    return Option.none();
  });
