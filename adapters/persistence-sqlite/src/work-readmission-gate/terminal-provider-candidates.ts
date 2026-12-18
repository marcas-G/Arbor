import type { ExecutionId, ProviderTurnId, Sha256 } from "@arbor/domain";
import {
  type ReadmissionGateIntegrityFailure,
  type ReadmissionGateStoreError,
  type ReadmissionTargetMismatch,
  sha256Hex,
  type TerminalProviderFailureKind,
  type TerminalProviderFailureSource,
  type WorkReadmissionGateStoreService,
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
import { chunkSqlParams } from "../client.js";
import {
  decodeJson,
  type ExecutionRow,
  exactEpisode,
  type IntegrityMaker,
  isCanonicalUtc,
  record,
  type TerminalAttemptRow,
  type TerminalStepRow,
  type TerminalTurnRow,
  terminalProviderFailureKind,
  unknownProviderFailureSettlement,
} from "./predicates.js";

type SqlRunner = <A>(
  effect: Effect.Effect<A, SqlError>,
) => Effect.Effect<A, ReadmissionGateFailure>;

const loadStepsByExecution = (
  sql: SqlClient,
  run: SqlRunner,
  executionIds: ReadonlyArray<string>,
): Effect.Effect<
  ReadonlyMap<string, ReadonlyArray<TerminalStepRow>>,
  ReadmissionGateFailure
> =>
  Effect.gen(function* () {
    const map = new Map<string, Array<TerminalStepRow>>();
    for (const chunk of chunkSqlParams(executionIds)) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = yield* run(
        sql.unsafe<TerminalStepRow & { readonly execution_id: string }>(
          `SELECT execution_id, logical_step_no, repair_attempt,
                  provider_turn_id, manifest_id, state, settlement_json
             FROM agent_loop_steps
            WHERE execution_id IN (${placeholders})
              AND state = 'SettlementProposed'
            ORDER BY execution_id, logical_step_no, repair_attempt`,
          chunk,
        ),
      );
      for (const row of rows) {
        let list = map.get(row.execution_id);
        if (list === undefined) {
          list = [];
          map.set(row.execution_id, list);
        }
        list.push(row);
      }
    }
    return map;
  });

const loadAttemptsByTurn = (
  sql: SqlClient,
  run: SqlRunner,
  providerTurnIds: ReadonlyArray<string>,
): Effect.Effect<
  ReadonlyMap<string, ReadonlyArray<TerminalAttemptRow>>,
  ReadmissionGateFailure
> =>
  Effect.gen(function* () {
    const map = new Map<string, Array<TerminalAttemptRow>>();
    for (const chunk of chunkSqlParams(providerTurnIds)) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = yield* run(
        sql.unsafe<TerminalAttemptRow & { readonly provider_turn_id: string }>(
          `SELECT provider_turn_id, attempt_no, settled_at, outcome,
                  provider_error_kind, failure_taxonomy_version, retry_decision
             FROM provider_attempts
            WHERE provider_turn_id IN (${placeholders})
            ORDER BY provider_turn_id, attempt_no`,
          chunk,
        ),
      );
      for (const row of rows) {
        let list = map.get(row.provider_turn_id);
        if (list === undefined) {
          list = [];
          map.set(row.provider_turn_id, list);
        }
        list.push(row);
      }
    }
    return map;
  });

const collectTerminalCandidates = (
  sql: SqlClient,
  run: SqlRunner,
  input: WorkReadmissionGateInput,
  executions: ReadonlyArray<ExecutionRow>,
  makeIntegrity: IntegrityMaker,
  lastClearedAt: string | null,
) =>
  Effect.gen(function* () {
    const terminalCandidates: Array<{
      readonly execution: ExecutionRow;
      readonly failureKind: TerminalProviderFailureKind;
    }> = [];
    const unknownFailureExecutions: Array<ExecutionRow> = [];
    for (const execution of executions) {
      if (
        execution.project_id !== input.projectId ||
        execution.workspace_id !== input.workspaceId ||
        execution.binding_kind !== "workspace" ||
        execution.episode_kind !== "WorkEpisode" ||
        execution.episode_ref !== input.workId ||
        Number(execution.episode_revision) !== input.workRevision
      ) {
        continue;
      }
      if (
        lastClearedAt !== null &&
        execution.admitted_at <= lastClearedAt &&
        (execution.settled_at ?? execution.admitted_at) <= lastClearedAt
      ) {
        continue;
      }
      let failureKind: TerminalProviderFailureKind | null;
      let isUnknownFailure: boolean;
      try {
        failureKind = terminalProviderFailureKind(execution);
        isUnknownFailure =
          failureKind === null && unknownProviderFailureSettlement(execution);
      } catch {
        return yield* Effect.fail(
          makeIntegrity(
            "SettlementMalformed",
            execution.execution_id as ExecutionId,
            "TerminalProviderFailureSettlement",
          ),
        );
      }
      if (failureKind !== null) {
        terminalCandidates.push({ execution, failureKind });
      } else if (isUnknownFailure) {
        unknownFailureExecutions.push(execution);
      }
    }
    if (unknownFailureExecutions.length > 0) {
      const stepsByExecution = yield* loadStepsByExecution(
        sql,
        run,
        unknownFailureExecutions.map((execution) => execution.execution_id),
      );
      const turnIds: Array<string> = [];
      for (const execution of unknownFailureExecutions) {
        const steps = stepsByExecution.get(execution.execution_id) ?? [];
        if (steps.length === 1 && steps[0] !== undefined) {
          turnIds.push(steps[0].provider_turn_id);
        }
      }
      const attemptsByTurn = yield* loadAttemptsByTurn(
        sql,
        run,
        Array.from(new Set(turnIds)),
      );
      for (const execution of unknownFailureExecutions) {
        const steps = stepsByExecution.get(execution.execution_id) ?? [];
        if (steps.length !== 1 || steps[0] === undefined) {
          return yield* Effect.fail(
            makeIntegrity(
              steps.length === 0
                ? "SourceSettlementStepMissing"
                : "SourceSettlementStepNonUnique",
              execution.execution_id as ExecutionId,
              "TerminalProviderFailureSettlement",
            ),
          );
        }
        const attempts = attemptsByTurn.get(steps[0].provider_turn_id) ?? [];
        const finalAttempt = attempts.at(-1);
        if (finalAttempt === undefined) {
          return yield* Effect.fail(
            makeIntegrity(
              "SourceProviderAttemptMissing",
              execution.execution_id as ExecutionId,
              "TerminalProviderFailureSettlement",
            ),
          );
        }
        if (
          finalAttempt.provider_error_kind === null &&
          finalAttempt.outcome === "TerminalFailure" &&
          finalAttempt.retry_decision === "Stop"
        ) {
          return yield* Effect.fail(
            makeIntegrity(
              "SourceProviderAttemptMismatch",
              execution.execution_id as ExecutionId,
              "TerminalProviderFailureSettlement",
            ),
          );
        }
      }
    }
    terminalCandidates.sort((left, right) => {
      const admitted = left.execution.admitted_at.localeCompare(
        right.execution.admitted_at,
      );
      return admitted !== 0
        ? admitted
        : left.execution.execution_id.localeCompare(
            right.execution.execution_id,
          );
    });
    return terminalCandidates;
  });

const verifyTerminalTurnAndAttempt = (
  sql: SqlClient,
  run: SqlRunner,
  execution: ExecutionRow,
  step: TerminalStepRow,
  failureKind: TerminalProviderFailureKind,
  makeIntegrity: IntegrityMaker,
): Effect.Effect<TerminalProviderFailureSource, ReadmissionGateFailure> =>
  Effect.gen(function* () {
    const turnRows = yield* run(
      sql.unsafe<TerminalTurnRow>(
        `SELECT t.provider_turn_id, t.execution_id, t.session_id,
                t.manifest_id, t.output_contract_ref, t.settled_at,
                t.finish_reason,
                m.execution_id AS manifest_execution_id,
                m.session_id AS manifest_session_id,
                m.provider_turn_id AS manifest_provider_turn_id,
                m.compiled_request_hash, m.manifest_json
           FROM provider_turns AS t
           LEFT JOIN model_context_manifests AS m
             ON m.manifest_id = t.manifest_id
            AND m.provider_turn_id = t.provider_turn_id
          WHERE t.provider_turn_id = ?`,
        [step.provider_turn_id],
      ),
    );
    if (turnRows.length === 0) {
      return yield* Effect.fail(
        makeIntegrity(
          "SourceProviderTurnMissing",
          execution.execution_id as ExecutionId,
          "TerminalProviderFailureSettlement",
        ),
      );
    }
    if (turnRows.length !== 1) {
      return yield* Effect.fail(
        makeIntegrity(
          "SourceProviderTurnNonUnique",
          execution.execution_id as ExecutionId,
          "TerminalProviderFailureSettlement",
        ),
      );
    }
    const turn = turnRows[0] as TerminalTurnRow;
    if (
      turn.execution_id !== execution.execution_id ||
      turn.session_id !== execution.session_id ||
      turn.provider_turn_id !== step.provider_turn_id ||
      turn.finish_reason !== "Failed" ||
      turn.settled_at === null
    ) {
      return yield* Effect.fail(
        makeIntegrity(
          "SourceProviderTurnMismatch",
          execution.execution_id as ExecutionId,
          "TerminalProviderFailureSettlement",
        ),
      );
    }
    if (
      turn.manifest_id === null ||
      (step.manifest_id !== null && turn.manifest_id !== step.manifest_id) ||
      turn.manifest_json === null ||
      turn.manifest_execution_id !== execution.execution_id ||
      turn.manifest_session_id !== execution.session_id ||
      turn.manifest_provider_turn_id !== turn.provider_turn_id ||
      typeof turn.compiled_request_hash !== "string" ||
      turn.compiled_request_hash.length === 0 ||
      turn.output_contract_ref.length === 0
    ) {
      return yield* Effect.fail(
        makeIntegrity(
          turn.manifest_json === null
            ? "SourceManifestMissing"
            : "SourceManifestMismatch",
          execution.execution_id as ExecutionId,
          "TerminalProviderFailureSettlement",
        ),
      );
    }
    let manifest: Record<string, unknown> | null;
    try {
      manifest = record(decodeJson(turn.manifest_json));
    } catch {
      manifest = null;
    }
    const bindingFingerprint = manifest?.resolvedModelBindingFingerprint;
    if (
      manifest?.providerTurnId !== turn.provider_turn_id ||
      manifest.executionId !== execution.execution_id ||
      manifest.sessionId !== execution.session_id ||
      manifest.logicalStepNo !== Number(step.logical_step_no) ||
      manifest.repairAttempt !== Number(step.repair_attempt) ||
      manifest.compiledRequestHash !== turn.compiled_request_hash ||
      manifest.outputContractRef !== turn.output_contract_ref ||
      typeof bindingFingerprint !== "string" ||
      !/^p16fp_[0-9a-f]{64}$/u.test(bindingFingerprint)
    ) {
      return yield* Effect.fail(
        makeIntegrity(
          "SourceManifestMismatch",
          execution.execution_id as ExecutionId,
          "TerminalProviderFailureSettlement",
        ),
      );
    }
    const attempts = yield* run(
      sql.unsafe<TerminalAttemptRow>(
        `SELECT attempt_no, settled_at, outcome, provider_error_kind,
                failure_taxonomy_version, retry_decision
           FROM provider_attempts
          WHERE provider_turn_id = ?
          ORDER BY attempt_no`,
        [turn.provider_turn_id],
      ),
    );
    if (attempts.length === 0) {
      return yield* Effect.fail(
        makeIntegrity(
          "SourceProviderAttemptMissing",
          execution.execution_id as ExecutionId,
          "TerminalProviderFailureSettlement",
        ),
      );
    }
    const attempt = attempts.at(-1) as TerminalAttemptRow;
    if (
      !Number.isSafeInteger(attempt.attempt_no) ||
      attempt.attempt_no < 0 ||
      attempt.settled_at === null ||
      attempt.outcome !== "TerminalFailure" ||
      attempt.provider_error_kind !== failureKind ||
      attempt.retry_decision !== "Stop"
    ) {
      return yield* Effect.fail(
        makeIntegrity(
          "SourceProviderAttemptMismatch",
          execution.execution_id as ExecutionId,
          "TerminalProviderFailureSettlement",
        ),
      );
    }
    if (attempt.failure_taxonomy_version !== "phase1-v2") {
      return yield* Effect.fail(
        makeIntegrity(
          "FailureTaxonomyUnsupported",
          execution.execution_id as ExecutionId,
          "TerminalProviderFailureSettlement",
        ),
      );
    }
    if (!isCanonicalUtc(attempt.settled_at)) {
      return yield* Effect.fail(
        makeIntegrity(
          "FailureOccurrenceTimeInvalid",
          execution.execution_id as ExecutionId,
          "TerminalProviderFailureSettlement",
        ),
      );
    }
    const failureFingerprint = sha256Hex(
      JSON.stringify({
        version: "terminal-provider-failure-v1",
        failureKind,
        failureTaxonomyVersion: attempt.failure_taxonomy_version,
        resolvedModelBindingFingerprint: bindingFingerprint,
        compiledRequestHash: turn.compiled_request_hash,
        outputContractRef: turn.output_contract_ref,
      }),
    ) as Sha256;
    return {
      sourceKind: "TerminalProviderFailureSettlement",
      executionId: execution.execution_id as ExecutionId,
      logicalStepNo: Number(step.logical_step_no),
      repairAttempt: Number(step.repair_attempt),
      providerTurnId: turn.provider_turn_id as ProviderTurnId,
      attemptNo: Number(attempt.attempt_no),
      failureKind,
      failureFingerprint,
    };
  });

export const findTerminalProviderFailureSource = (
  sql: SqlClient,
  run: SqlRunner,
  input: WorkReadmissionGateInput,
  executions: ReadonlyArray<ExecutionRow>,
  makeIntegrity: IntegrityMaker,
  lastClearedAt: string | null = null,
): Effect.Effect<
  Option.Option<TerminalProviderFailureSource>,
  ReadmissionGateFailure
> =>
  Effect.gen(function* () {
    const terminalCandidates = yield* collectTerminalCandidates(
      sql,
      run,
      input,
      executions,
      makeIntegrity,
      lastClearedAt,
    );
    const terminalSources: Array<TerminalProviderFailureSource> = [];
    const stepsByExecution =
      terminalCandidates.length === 0
        ? new Map<string, ReadonlyArray<TerminalStepRow>>()
        : yield* loadStepsByExecution(
            sql,
            run,
            terminalCandidates.map(
              (candidate) => candidate.execution.execution_id,
            ),
          );
    for (const candidate of terminalCandidates) {
      const execution = candidate.execution;
      if (execution.episode_json === null) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceEpisodeStateMissing",
            execution.execution_id as ExecutionId,
            "TerminalProviderFailureSettlement",
          ),
        );
      }
      const decoded = exactEpisode(execution);
      if (decoded.episode === undefined) {
        return yield* Effect.fail(
          makeIntegrity(
            decoded.reason,
            execution.execution_id as ExecutionId,
            "TerminalProviderFailureSettlement",
          ),
        );
      }
      if (decoded.episode._tag !== "WorkEpisode") continue;
      if (
        decoded.episode.workId !== input.workId ||
        decoded.episode.targetWorkRevision === undefined ||
        decoded.episode.targetWorkRevision < input.workRevision
      ) {
        continue;
      }
      if (decoded.episode.targetWorkRevision > input.workRevision) {
        return yield* Effect.fail(
          makeIntegrity(
            "FutureWorkRevision",
            execution.execution_id as ExecutionId,
            "TerminalProviderFailureSettlement",
          ),
        );
      }
      const stepRows = stepsByExecution.get(execution.execution_id) ?? [];
      if (stepRows.length === 0) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceSettlementStepMissing",
            execution.execution_id as ExecutionId,
            "TerminalProviderFailureSettlement",
          ),
        );
      }
      if (stepRows.length !== 1) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceSettlementStepNonUnique",
            execution.execution_id as ExecutionId,
            "TerminalProviderFailureSettlement",
          ),
        );
      }
      const step = stepRows[0] as TerminalStepRow;
      if (
        step.settlement_json === null ||
        step.settlement_json !== execution.settlement_json
      ) {
        return yield* Effect.fail(
          makeIntegrity(
            "SourceSettlementMismatch",
            execution.execution_id as ExecutionId,
            "TerminalProviderFailureSettlement",
          ),
        );
      }
      terminalSources.push(
        yield* verifyTerminalTurnAndAttempt(
          sql,
          run,
          execution,
          step,
          candidate.failureKind,
          makeIntegrity,
        ),
      );
    }
    return terminalSources[0] === undefined
      ? Option.none()
      : Option.some(terminalSources[0]);
  });
