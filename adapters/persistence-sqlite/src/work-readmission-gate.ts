import {
  type ReadmissionGateStoreError,
  type ReadmissionTargetMismatch,
  SandboxProviderUnavailableStore,
  TransactionScope,
  WorkReadmissionGateStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { repositoryFailure } from "./repository-error.js";
import { findDecisionBlockingSource } from "./work-readmission-gate/decision-candidates.js";
import {
  findFactOrEventBlockingSource,
  findSandboxUnavailableBlockingSource,
} from "./work-readmission-gate/fact-and-event-candidates.js";
import {
  type ExecutionRow,
  makeIntegrityFactory,
  type TargetRow,
} from "./work-readmission-gate/predicates.js";
import { findTerminalProviderFailureSource } from "./work-readmission-gate/terminal-provider-candidates.js";

export const WorkReadmissionGateStoreLive: Layer.Layer<
  WorkReadmissionGateStore,
  never,
  SqlClient | SandboxProviderUnavailableStore
> = Layer.effect(
  WorkReadmissionGateStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const sandboxUnavailable = yield* SandboxProviderUnavailableStore;
    const run = <A>(effect: Effect.Effect<A, SqlError>) =>
      effect.pipe(
        Effect.mapError(repositoryFailure("WorkReadmissionGateStore", "query")),
      );

    const hasBlockingSource: WorkReadmissionGateStore["Service"]["hasBlockingSource"] =
      (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const targetRows = yield* run(
            sql.unsafe<TargetRow>(
              "SELECT work_id, project_id, workspace_id, revision FROM works WHERE work_id = ?",
              [input.workId],
            ),
          );
          const target = targetRows[0];
          const mismatch = (
            reasonCode: ReadmissionTargetMismatch["reasonCode"],
          ): ReadmissionTargetMismatch => ({
            _tag: "ReadmissionTargetMismatch",
            projectId: input.projectId,
            workspaceId: input.workspaceId,
            workId: input.workId,
            requestedWorkRevision: input.workRevision,
            reasonCode,
          });
          if (target === undefined) {
            return yield* Effect.fail(mismatch("ReadmissionTargetMissing"));
          }
          if (
            target.project_id !== input.projectId ||
            target.workspace_id !== input.workspaceId
          ) {
            return yield* Effect.fail(
              mismatch("ReadmissionTargetScopeMismatch"),
            );
          }
          if (Number(target.revision) !== input.workRevision) {
            return yield* Effect.fail(
              mismatch("ReadmissionTargetRevisionMismatch"),
            );
          }

          const makeIntegrity = makeIntegrityFactory(input);
          const clearRows = yield* run(
            sql.unsafe<{
              readonly settled_at: string;
              readonly result_json: string | null;
            }>(
              `SELECT settled_at, result_json
                 FROM commands
                WHERE project_id = ?
                  AND resolution = 'Committed'
                  AND result_json LIKE '%ReadmissionHoldCleared%'`,
              [input.projectId],
            ),
          );
          let lastClearedAt: string | null = null;
          for (const row of clearRows) {
            if (row.result_json === null) continue;
            try {
              const parsed = JSON.parse(row.result_json) as Record<
                string,
                unknown
              >;
              if (
                parsed.state === "ReadmissionHoldCleared" &&
                parsed.workId === input.workId &&
                parsed.workspaceId === input.workspaceId &&
                Number(parsed.workRevision) === input.workRevision &&
                (lastClearedAt === null || row.settled_at > lastClearedAt)
              ) {
                lastClearedAt = row.settled_at;
              }
            } catch {
              // Ignore unparseable command results from unrelated commands.
            }
          }
          const executions = yield* run(
            sql.unsafe<ExecutionRow>(
              `SELECT e.execution_id, e.project_id, e.binding_kind,
                      e.workspace_id, e.session_id, e.admitted_at,
                      e.episode_kind, e.episode_ref,
                      e.episode_revision, e.settlement_kind,
                      e.settlement_json, e.settled_at, e.stop_requested_at,
                      s.episode_json
                 FROM executions AS e
                 LEFT JOIN agent_execution_state AS s
                   ON s.execution_id = e.execution_id
                WHERE e.project_id = ? OR e.execution_id IN (
                  SELECT execution_id FROM deliver_replay_attention_facts
                   WHERE target_workspace_id = ?
                  UNION
                  SELECT execution_id FROM assign_work_binding_attention_facts
                   WHERE target_workspace_id = ?
                )
                ORDER BY e.execution_id`,
              [input.projectId, input.workspaceId, input.workspaceId],
            ),
          );
          const executionsById = new Map(
            executions.map((row) => [row.execution_id, row]),
          );

          const sandboxBlocked = yield* findSandboxUnavailableBlockingSource(
            sandboxUnavailable,
            input,
            executionsById,
            makeIntegrity,
            lastClearedAt,
          );
          if (Option.isSome(sandboxBlocked)) {
            return sandboxBlocked;
          }

          const terminalBlocked = yield* findTerminalProviderFailureSource(
            sql,
            run,
            input,
            executions,
            makeIntegrity,
            lastClearedAt,
          );
          if (Option.isSome(terminalBlocked)) {
            return terminalBlocked;
          }

          return yield* findFactOrEventBlockingSource(
            sql,
            run,
            input,
            executions,
            executionsById,
            makeIntegrity,
            lastClearedAt,
          );
        });

    const clearHold: NonNullable<
      WorkReadmissionGateStore["Service"]["clearHold"]
    > = () =>
      Effect.gen(function* () {
        yield* TransactionScope;
      }) as Effect.Effect<void, ReadmissionGateStoreError, TransactionScope>;

    const hasDecisionBlockingSource: NonNullable<
      WorkReadmissionGateStore["Service"]["hasDecisionBlockingSource"]
    > = (input) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        return yield* findDecisionBlockingSource(sql, run, input);
      });

    return WorkReadmissionGateStore.of({
      hasBlockingSource,
      clearHold,
      hasDecisionBlockingSource,
    });
  }),
);
