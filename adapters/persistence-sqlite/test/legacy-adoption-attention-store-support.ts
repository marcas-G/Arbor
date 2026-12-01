import type {
  AttentionProjectionStore,
  RecordLegacyAdoptionAttentionFailureInput,
  RecoveryAttentionFactStore,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  AttentionProjectionStoreLive,
  ClockLive,
  ConsumerDeadLetterStoreLive,
  ConsumerOffsetStoreLive,
  DomainEventJournalLive,
  IdGeneratorLive,
  layer,
  makeRecoveryAttentionFactStoreLive,
  ProjectionStoreLive,
  TransactionPortLive,
} from "../src/index.js";

export const executionId = "exe_ah14_store";
export const projectId = "prj_ah14_store";
export const workspaceId = "ws_ah14_store";
export const sessionId = "ses_ah14_store";
export const workerId = "worker_ah14_store";
export const workerIncarnationId = "inc_ah14_store";

export const evidence = {
  version: 1 as const,
  executionId,
  projectId,
  workspaceId,
  episode: { kind: "ExecutionBoundEpisode", ref: executionId, revision: 0 },
  step: {
    logicalStepNo: 0,
    repairAttempt: 0,
    providerTurnId: "ptn_018f2b3c-4d5e-7abc-8def-0123456789ab",
    manifestId: "mfest_ah14_store",
    decoderVersion: "decode-turn-v1",
  },
  providerSuccess: {
    attemptNo: 0,
    evidenceVersion: "legacy-success-v1",
    finishReason: "Stop",
    settledAt: "2026-10-17T00:00:00.000Z",
    canonicalEventsSha256: "a".repeat(64),
  },
  actions: [
    {
      actionIndex: 0,
      logicalActionId: "lac_ah14_store",
      callRef: "call_ah14_store",
      toolName: "shell",
      toolSchemaVersion: "shell-v1",
      inputHash: "b".repeat(64),
      stableActionId: "tool:shell",
      actionVersion: "shell-v1",
      argumentsSha256: "b".repeat(64),
      disposition: { _tag: "Missing" as const },
    },
  ],
  failureCode: "LegacyActionDispositionUnproven" as const,
};

export const fence = (generation = 1) =>
  ({
    executionId,
    workerId,
    workerIncarnationId,
    fencingGeneration: generation as never,
  }) as never;

export const input = (
  generation = 1,
): RecordLegacyAdoptionAttentionFailureInput => ({
  evidence: evidence as never,
  fence: fence(generation),
  firstDetectedAt: "2026-10-17T00:00:01.000Z",
});

export const seed = (filename: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql.unsafe(
                `INSERT INTO projects (
                   project_id, name, root_workspace_id, project_policy,
                   project_policy_revision, default_configuration, environment_ref,
                   lifecycle, revision, created_at, updated_at
                 ) VALUES (?, 'AH14', ?, '{}', 0, '{}', 'local', 'Open', 0, 't0', 't0')`,
                [projectId, workspaceId],
              );
              yield* sql.unsafe(
                `INSERT INTO sessions (
                   session_id, binding_kind, workspace_id, execution_id,
                   context_epoch, created_at
                 ) VALUES (?, 'WorkspacePrimary', ?, NULL, 0, 't0')`,
                [sessionId, workspaceId],
              );
              yield* sql.unsafe(
                `INSERT INTO workspaces (
                   workspace_id, project_id, parent_workspace_id, name,
                   responsibility_definition, responsibility_revision,
                   resource_boundary, resource_boundary_revision, agent_binding,
                   primary_session_id, current_work_id, workspace_policy,
                   workspace_policy_revision, revision, lifecycle, created_at, updated_at
                 ) VALUES (?, ?, NULL, 'root', '{}', 0, '{}', 0, '{}', ?, NULL,
                           '{}', 0, 0, 'Active', 't0', 't0')`,
                [workspaceId, projectId, sessionId],
              );
              yield* sql.unsafe(
                `INSERT INTO executions (
                   execution_id, project_id, binding_kind, workspace_id,
                   episode_kind, episode_ref, episode_revision, parent_execution_id,
                   mission, session_id, admitted_at, stop_requested_at,
                   settlement_kind, settlement_json, settled_at
                 ) VALUES (?, ?, 'execution_bound', ?, NULL, NULL, NULL,
                           NULL, 'AH14', ?, 't0', NULL, NULL, NULL, NULL)`,
                [executionId, projectId, workspaceId, sessionId],
              );
              yield* sql.unsafe(
                `INSERT INTO execution_leases (
                   execution_id, worker_id, worker_incarnation_id, generation,
                   expires_at, updated_at
                 ) VALUES (?, ?, ?, 1, '2099-01-01T00:00:00.000Z', 't0')`,
                [executionId, workerId, workerIncarnationId],
              );
            }),
          );
        }),
        layer({ filename }),
      ),
    ),
  );

export const makeApp = (filename: string) => {
  const sqlite = layer({ filename });
  const infra = Layer.mergeAll(sqlite, IdGeneratorLive, ClockLive);
  const journal = Layer.provide(DomainEventJournalLive, infra);
  const facts = Layer.provide(
    makeRecoveryAttentionFactStoreLive(),
    Layer.mergeAll(infra, journal),
  );
  const attention = Layer.provide(AttentionProjectionStoreLive, sqlite);
  return Layer.mergeAll(
    infra,
    journal,
    facts,
    attention,
    Layer.provide(ConsumerOffsetStoreLive, infra),
    Layer.provide(ConsumerDeadLetterStoreLive, infra),
    Layer.provide(ProjectionStoreLive, infra),
    Layer.provide(TransactionPortLive, sqlite),
  );
};

export const runStore = <A>(
  filename: string,
  program: Effect.Effect<
    A,
    unknown,
    RecoveryAttentionFactStore | AttentionProjectionStore | TransactionPort
  >,
) =>
  Effect.runPromise(Effect.scoped(Effect.provide(program, makeApp(filename))));
