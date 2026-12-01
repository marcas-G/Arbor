import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionId, parse } from "@arbor/domain";
import {
  type DomainEventJournal,
  type ExecutableApprovalStore,
  IdGenerator,
  type InboxProjectionStore,
  type TransactionOperationalFailure,
  TransactionPort,
  type TransactionPortService,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Exit, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  DomainEventJournalLive,
  ExecutableApprovalStoreLive,
  InboxProjectionStoreLive,
  layer,
  TransactionPortLive,
} from "../src/index.js";

export const approvalId = "eap_expiry_test";
export const projectId = "prj_expiry_test";
export const workspaceId = "ws_expiry_test";
export const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
export const logicalActionId = "lac_expiry_test";
export const toolInvocationId = "tin_expiry_test";
export const expiredAt = "2026-10-11T00:15:00.000Z";
export const expiryObservedAt = "2026-10-11T00:15:00.001Z";

export const makeApp = (
  filename = ":memory:",
  transactionBarrier?: { readonly wait: () => Promise<void> },
  idPrefix = "evt_expiry",
) => {
  const db = layer({ filename });
  let sequence = 0;
  const ids = Layer.succeed(IdGenerator, {
    generate: <T>(_kind: string) =>
      Effect.succeed(`${idPrefix}_${++sequence}` as T),
  });
  const inbox = Layer.provide(InboxProjectionStoreLive, db);
  const journal = Layer.provide(
    DomainEventJournalLive,
    Layer.mergeAll(db, ids),
  );
  const approvals = Layer.provide(
    ExecutableApprovalStoreLive,
    Layer.mergeAll(db, ids, inbox, journal),
  );
  const transactionPort =
    transactionBarrier === undefined
      ? Layer.provide(TransactionPortLive, db)
      : Layer.provide(
          Layer.effect(
            TransactionPort,
            Effect.gen(function* () {
              const sql = yield* SqlClient;
              const run = (statement: string) =>
                sql.unsafe(statement).pipe(
                  Effect.mapError(
                    (cause): TransactionOperationalFailure => ({
                      _tag: "TransactionOperationalFailure",
                      cause: { statement, cause },
                    }),
                  ),
                );
              const transact: TransactionPortService["transact"] = <A, E, R>(
                body: Effect.Effect<A, E, R | TransactionScope>,
              ) =>
                Effect.gen(function* () {
                  yield* Effect.promise(() => transactionBarrier.wait());
                  yield* run("BEGIN IMMEDIATE");
                  const exit = yield* Effect.exit(
                    Effect.provideService(body, TransactionScope, {
                      session: { id: "p38-race" },
                    }),
                  );
                  if (Exit.isSuccess(exit)) {
                    yield* run("COMMIT");
                    return exit.value;
                  }
                  yield* run("ROLLBACK");
                  return yield* Effect.failCause(exit.cause);
                });
              return TransactionPort.of({ transact });
            }),
          ),
          db,
        );
  return Layer.mergeAll(db, ids, inbox, journal, approvals, transactionPort);
};

export const makeStartBarrier = (participants: number) => {
  let arrivals = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    wait: async () => {
      arrivals += 1;
      if (arrivals === participants) release();
      await released;
    },
  };
};

export const seedApproval = (input: {
  readonly state: "Pending" | "Approved" | "Consumed";
  readonly revision: number;
  readonly inboxConsumedAt: string | null;
  readonly approvalId?: string;
  readonly logicalActionId?: string;
  readonly toolInvocationId?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rowApprovalId = input.approvalId ?? approvalId;
    const rowLogicalActionId = input.logicalActionId ?? logicalActionId;
    const rowToolInvocationId = input.toolInvocationId ?? toolInvocationId;
    yield* sql.unsafe(
      `INSERT INTO action_approvals (
         approval_id, route_kind, project_id, workspace_id, execution_id,
         subject_ref, stable_action_id, action_version, side_effect_semantics,
         action_digest, arguments_json, target_ref,
         target_resource_space_ids_json, control_basis_digest, state, revision,
         requested_at, expires_at, decided_at, decided_by, decision_reason,
         consumed_at, consumed_by, binding_proven, source_state,
         logical_step_no, repair_attempt, action_index, logical_action_id,
         call_ref, tool_invocation_id, cancelled_at, cancelled_by,
         cancellation_reason
       ) VALUES (?, 'Executable', ?, ?, ?, 'user:expiry-test', 'write_file',
         '2', 'Idempotent', 'digest-expiry', '{"path":"a.txt"}', '[]',
         '["space-expiry"]', 'basis-expiry', ?, ?,
         '2026-10-11T00:00:00.000Z', ?, ?, ?, ?, ?, ?, 1, NULL,
         2, 0, 0, ?, 'call-expiry', ?, NULL, NULL, NULL)`,
      [
        rowApprovalId,
        projectId,
        workspaceId,
        executionId,
        input.state,
        input.revision,
        expiredAt,
        input.state === "Pending" ? null : "2026-10-11T00:01:00.000Z",
        input.state === "Pending" ? null : "user:expiry-test",
        input.state === "Pending" ? null : "Approve",
        input.state === "Consumed" ? "2026-10-11T00:01:30.000Z" : null,
        input.state === "Consumed"
          ? (input.toolInvocationId ?? toolInvocationId)
          : null,
        rowLogicalActionId,
        rowToolInvocationId,
      ],
    );
    yield* sql.unsafe(
      `INSERT INTO inbox_entries (
         workspace_id, entry_key, kind, summary, correlation_id, admitted_at,
         consumed_at
       ) VALUES (?, ?, 'Governance', '{}', ?, '2026-10-11T00:00:00.000Z', ?)`,
      [
        workspaceId,
        `eap:${rowApprovalId}:0`,
        rowLogicalActionId,
        input.inboxConsumedAt,
      ],
    );
  });

export const seedStopExecution = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const sessionId = "ses_p38_stop_race";
  const stoppedAt = "2026-10-11T00:01:00.000Z";
  yield* sql.unsafe(
    `INSERT INTO projects (
       project_id, name, root_workspace_id, project_policy,
       project_policy_revision, default_configuration, environment_ref,
       lifecycle, revision, created_at, updated_at
     ) VALUES (?, 'P38 Stop race', ?, '{}', 0, '{}', 'env_p38_stop',
               'Open', 0, ?, ?)`,
    [projectId, workspaceId, stoppedAt, stoppedAt],
  );
  yield* sql.unsafe(
    `INSERT INTO workspaces (
       workspace_id, project_id, parent_workspace_id, name,
       responsibility_definition, responsibility_revision, resource_boundary,
       resource_boundary_revision, agent_binding, primary_session_id,
       current_work_id, workspace_policy, workspace_policy_revision, revision,
       lifecycle, created_at, updated_at
     ) VALUES (?, ?, NULL, 'P38 Stop race', '{}', 0, '{}', 0, '{}', ?, NULL,
               '{}', 0, 0, 'Active', ?, ?)`,
    [workspaceId, projectId, sessionId, stoppedAt, stoppedAt],
  );
  yield* sql.unsafe(
    `INSERT INTO sessions (
       session_id, binding_kind, workspace_id, execution_id, context_epoch,
       created_at
     ) VALUES (?, 'WorkspacePrimary', ?, NULL, 0, ?)`,
    [sessionId, workspaceId, stoppedAt],
  );
  yield* sql.unsafe(
    `INSERT INTO executions (
       execution_id, project_id, binding_kind, workspace_id, episode_kind,
       episode_ref, episode_revision, parent_execution_id, mission, session_id,
       admitted_at, stop_requested_at, settlement_kind, settlement_json,
       settled_at
     ) VALUES (?, ?, 'workspace', ?, 'WorkEpisode', 'wrk_p38_stop_race', 0,
               NULL, NULL, ?, ?, NULL, NULL, NULL, NULL)`,
    [executionId, projectId, workspaceId, sessionId, stoppedAt],
  );
});

export const runDb = <A>(
  program: Effect.Effect<
    A,
    unknown,
    | SqlClient
    | ExecutableApprovalStore
    | IdGenerator
    | DomainEventJournal
    | InboxProjectionStore
    | TransactionPort
  >,
  filename?: string,
) =>
  Effect.runPromise(
    Effect.scoped(Effect.provide(program, makeApp(filename ?? ":memory:"))),
  );

export const makeRetainedDatabaseFile = (label: string) => {
  const directory = mkdtempSync(join(tmpdir(), `arbor-p38-${label}-`));
  const databaseFile = join(directory, "approval.sqlite");
  console.info(
    `P38 retained SQLite fixture: label=${label} database=${databaseFile}`,
  );
  return databaseFile;
};
