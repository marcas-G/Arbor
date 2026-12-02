import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { expect } from "vitest";
import {
  AttentionPollStoreLive,
  AttentionProjectionStoreLive,
  ClockLive,
  ConsumerDeadLetterStoreLive,
  ConsumerOffsetStoreLive,
  CURRENT_SCHEMA_VERSION,
  DomainEventJournalLive,
  IdGeneratorLive,
  layer,
  makeProjectAttentionProjectionStore,
  makeRecoveryAttentionFactStoreLive,
  ProjectionStoreLive,
  rebuildProjection,
  TransactionPortLive,
  V10_ATTENTION_CONSUMER_ID,
} from "../../../adapters/persistence-sqlite/src/index.js";
import { makeV51ActivationHighwaterFact } from "../../../adapters/persistence-sqlite/src/verification-v2-consumer-reconciliation-migration.js";
import { buildSingleWorkspaceLayer } from "../../../apps/single-workspace/src/index.js";
import type {
  AttentionReq,
  AttentionRes,
  TreeViewReq,
  TreeViewRes,
} from "../../../packages/api-contracts/src/views.js";
import { runAttentionPollOnce } from "../../../packages/application/src/attention-poll-loop.js";
import { pollOnce } from "../../../packages/application/src/consumer-loop.js";
import {
  CommandId,
  ExecutionId,
  ProjectId,
  parse,
  WorkspaceId,
} from "../../../packages/domain/src/index.js";
import {
  AttentionPollStore,
  AttentionProjectionStore,
  Clock,
  ConsumerDeadLetterStore,
  ConsumerOffsetStore,
  DomainEventJournal,
  ProjectionQueryPort,
  ProjectionStore,
  RecoveryAttentionFactStore,
  TransactionPort,
} from "../../../packages/ports/src/index.js";
import type { AttentionReadDeps } from "../../../packages/projection-runtime/src/attention-loader.js";
import { deriveProjectAttention } from "../../../packages/projection-runtime/src/attention-loader.js";
import { projectionReadError } from "../../../packages/projection-runtime/src/errors.js";
import {
  upgradeSchema44TestDatabase,
  upgradeSchema44ToCurrentTestDatabase,
} from "../../support/schema44-database.js";

export const projectId = parse(ProjectId)(
  "prj_018f2b3c-4d5e-7abc-8def-0123456789ac",
);
export const parentWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789ac",
);
export const sessionId = "ses_018f2b3c-4d5e-7abc-8def-0123456789ac";
export const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789ac",
);
export const commandId = parse(CommandId)(
  "cmd_018f2b3c-4d5e-7abc-8def-0123456789ac",
);
export const logicalActionId = "act_018f2b3c-4d5e-7abc-8def-0123456789ac";
export const workId = "wrk_018f2b3c-4d5e-7abc-8def-0123456789ac";
export const consumerId = V10_ATTENTION_CONSUMER_ID;
export const firstFixture = {
  projectId,
  parentWorkspaceId,
  sessionId,
  executionId,
  commandId,
  logicalActionId,
  workId,
};
export const secondFixture = {
  projectId: parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789ad"),
  parentWorkspaceId: parse(WorkspaceId)(
    "ws_018f2b3c-4d5e-7abc-8def-0123456789ad",
  ),
  sessionId: "ses_018f2b3c-4d5e-7abc-8def-0123456789ad",
  executionId: parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789ad"),
  commandId: parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789ad"),
  logicalActionId: "act_018f2b3c-4d5e-7abc-8def-0123456789ad",
  workId: "wrk_018f2b3c-4d5e-7abc-8def-0123456789ad",
};
export const repositoryRoot = join(import.meta.dirname, "..", "..", "..");
export const attentionDaemonChild = join(
  repositoryRoot,
  "tests",
  "functional",
  "support",
  "attention-daemon-child.mjs",
);

export const makeApp = (filename = ":memory:") => {
  const base = layer({ filename });
  const infra = Layer.mergeAll(base, ClockLive, IdGeneratorLive);
  const journal = Layer.provide(DomainEventJournalLive, infra);
  const stores = Layer.mergeAll(
    Layer.provide(TransactionPortLive, infra),
    journal,
    Layer.provide(ConsumerOffsetStoreLive, infra),
    Layer.provide(AttentionPollStoreLive, infra),
    Layer.provide(ConsumerDeadLetterStoreLive, infra),
    Layer.provide(ProjectionStoreLive, infra),
    Layer.provide(AttentionProjectionStoreLive, infra),
    Layer.provide(
      makeRecoveryAttentionFactStoreLive(),
      Layer.mergeAll(infra, journal),
    ),
  );
  return Layer.mergeAll(infra, stores);
};

export const upgradeHistoricalAttentionFixtureToSchema51 = async (
  databaseFile: string,
  directory: string,
) => {
  await upgradeSchema44TestDatabase({
    databaseFilename: databaseFile,
    p39ReportFilename: join(directory, "p39-report.sqlite"),
  });
  const schema44 = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    expect(
      Number(
        (
          schema44.prepare("PRAGMA user_version").get() as {
            user_version: number;
          }
        ).user_version,
      ),
    ).toBe(44);
  } finally {
    schema44.close();
  }

  await upgradeSchema44ToCurrentTestDatabase({
    databaseFilename: databaseFile,
  });
  const currentSchema = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    expect(CURRENT_SCHEMA_VERSION).toBe(59);
    expect(
      Number(
        (
          currentSchema.prepare("PRAGMA user_version").get() as {
            user_version: number;
          }
        ).user_version,
      ),
    ).toBe(59);
    expect(currentSchema.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    const projects = currentSchema
      .prepare(
        `SELECT project.project_id,
                COALESCE(sequence.last_sequence, 0) AS max_event_sequence
           FROM projects AS project
           LEFT JOIN project_event_sequences AS sequence USING (project_id)
          ORDER BY project.project_id`,
      )
      .all() as Array<{ project_id: string; max_event_sequence: number }>;
    const highwaters = currentSchema
      .prepare(
        `SELECT project_id, max_event_sequence, captured_at, fact_digest
           FROM verification_conclusion_v2_activation_highwaters
          ORDER BY project_id`,
      )
      .all() as Array<{
      project_id: string;
      max_event_sequence: number;
      captured_at: string;
      fact_digest: string;
    }>;
    expect(highwaters).toHaveLength(projects.length);
    for (const project of projects) {
      const highwater = highwaters.find(
        (candidate) => candidate.project_id === project.project_id,
      );
      expect(highwater).toBeDefined();
      if (highwater === undefined) continue;
      expect(highwater).toMatchObject({
        max_event_sequence: Number(project.max_event_sequence),
        fact_digest: makeV51ActivationHighwaterFact(
          project.project_id,
          Number(project.max_event_sequence),
          highwater.captured_at,
        ).factDigest,
      });
    }
  } finally {
    currentSchema.close();
  }
};

export const seedSourceOwner = (
  fixture: typeof firstFixture | typeof secondFixture,
) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const sql = yield* SqlClient;
    yield* tx.transact(
      Effect.gen(function* () {
        yield* sql.unsafe(
          `INSERT INTO projects (
            project_id, name, root_workspace_id, project_policy,
            project_policy_revision, default_configuration, environment_ref,
            lifecycle, revision, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          [
            fixture.projectId,
            "Attention materialization fixture",
            fixture.parentWorkspaceId,
            "{}",
            0,
            "{}",
            "environment:test",
            "Open",
            0,
            "t0",
            "t0",
          ],
        );
        yield* sql.unsafe(
          `INSERT INTO sessions (
            session_id, binding_kind, workspace_id, execution_id,
            context_epoch, created_at
          ) VALUES (?, 'WorkspacePrimary', ?, NULL, 0, 't0')`,
          [fixture.sessionId, fixture.parentWorkspaceId],
        );
        yield* sql.unsafe(
          `INSERT INTO workspaces (
            workspace_id, project_id, parent_workspace_id, name,
            responsibility_definition, responsibility_revision,
            resource_boundary, resource_boundary_revision, agent_binding,
            primary_session_id, current_work_id, workspace_policy,
            workspace_policy_revision, revision, lifecycle, created_at, updated_at
          ) VALUES (?, ?, NULL, 'Parent', '{}', 0, '{}', 0, '{}', ?, NULL, '{}', 0, 0, 'Active', 't0', 't0')`,
          [fixture.parentWorkspaceId, fixture.projectId, fixture.sessionId],
        );
        yield* sql.unsafe(
          `INSERT INTO works (
            work_id, project_id, workspace_id, objective, why, constraints,
            completion_expectation, verification_mission, provenance,
            lifecycle, revision, created_at, updated_at
          ) VALUES (?, ?, ?, 'attention source', 'fixture', '[]', 'green', '{}', '{}', 'Open', 0, 't0', 't0')`,
          [fixture.workId, fixture.projectId, fixture.parentWorkspaceId],
        );
        yield* sql.unsafe(
          `INSERT INTO commands (
            command_id, project_id, semantic_request_fingerprint,
            schema_version, fingerprint_algorithm_version, resolution,
            result_json, terminal_error_json, created_at, settled_at
          ) VALUES (?, ?, 'fixture', '1', 1, 'Committed', '{}', NULL, 't0', 't0')`,
          [fixture.commandId, fixture.projectId],
        );
        yield* sql.unsafe(
          `INSERT INTO executions (
            execution_id, project_id, binding_kind, workspace_id,
            episode_kind, episode_ref, episode_revision, parent_execution_id,
            mission, session_id, admitted_at, stop_requested_at,
            settlement_kind, settlement_json, settled_at
          ) VALUES (?, ?, 'workspace', ?, 'WorkEpisode', ?, 0, NULL, NULL, ?, 't0', NULL, NULL, NULL, NULL)`,
          [
            fixture.executionId,
            fixture.projectId,
            fixture.parentWorkspaceId,
            fixture.workId,
            fixture.sessionId,
          ],
        );
        yield* sql.unsafe(
          `INSERT INTO agent_execution_state (
            execution_id, episode_json, wake_reason, current_mode,
            active_skill_refs_json, turn_no, recent_directive_refs_json,
            recent_action_fingerprints_json, updated_at
          ) VALUES (?, ?, 'Seed', NULL, '[]', 0, '[]', '[]', 't0')`,
          [
            fixture.executionId,
            JSON.stringify({
              _tag: "WorkEpisode",
              workId: fixture.workId,
              targetWorkRevision: 0,
            }),
          ],
        );
      }),
    );
  });

export const seedFailureFactAndEvent = (
  fixture: typeof firstFixture | typeof secondFixture,
  targetLogicalActionId = fixture.logicalActionId,
) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const source = yield* RecoveryAttentionFactStore;
    return yield* tx.transact(
      source.recordAssignWorkBindingFailure({
        projectId: fixture.projectId,
        executionId: fixture.executionId,
        targetWorkspaceId: fixture.parentWorkspaceId,
        logicalActionId: targetLogicalActionId,
        committedCommandId: fixture.commandId,
        failureCode: "MissingBinding",
        firstDetectedAt: "2026-10-10T00:00:00.000Z",
      }),
    );
  });

export const seedDeliverReplayFailure = () =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const source = yield* RecoveryAttentionFactStore;
    return yield* tx.transact(
      source.recordDeliverReplayFailure({
        projectId,
        executionId,
        targetWorkspaceId: parentWorkspaceId,
        logicalActionId,
        messageId: "msg_018f2b3c-4d5e-7abc-8def-0123456789ac",
        failureCode: "LegacyMessageMissingEvent",
        firstDetectedAt: "2026-10-10T00:00:00.000Z",
      }),
    );
  });

export const readOffset = (targetProjectId = projectId) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const offsets = yield* ConsumerOffsetStore;
    return yield* tx.transact(offsets.read(consumerId, targetProjectId));
  });

export const readAttentionRows = (targetProjectId = projectId) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const attention = yield* AttentionProjectionStore;
    return yield* tx.transact(
      attention.listAssignWorkBindingFailures(targetProjectId),
    );
  });

export const readDeliverAttentionRows = (targetProjectId = projectId) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const attention = yield* AttentionProjectionStore;
    return yield* tx.transact(
      attention.listDeliverReplayFailures(targetProjectId),
    );
  });

export const readMaterializedAttentionView = (targetProjectId = projectId) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const attention = yield* AttentionProjectionStore;
    const sourceFacts = yield* RecoveryAttentionFactStore;
    const journal = yield* DomainEventJournal;
    const sql = yield* SqlClient;
    const deps: AttentionReadDeps = {
      listWorkspacesByProject: () => Effect.succeed([]),
      listWorksByWorkspace: () => Effect.succeed([]),
      listExecutionSettlementFacts: () => Effect.succeed([]),
      listAttentionSourceExecutionBindings: (targetProjectId, executionIds) =>
        Effect.gen(function* () {
          const bindings = [];
          for (const sourceExecutionId of executionIds) {
            const fixture = [firstFixture, secondFixture].find(
              (candidate) =>
                candidate.executionId === sourceExecutionId &&
                candidate.projectId === targetProjectId,
            );
            if (fixture === undefined) continue;
            const workRows = yield* sql.unsafe<{
              readonly project_id: string;
              readonly workspace_id: string;
              readonly revision: number;
            }>(
              "SELECT project_id, workspace_id, revision FROM works WHERE work_id = ?",
              [fixture.workId],
            );
            const work = workRows[0];
            if (work === undefined) continue;
            bindings.push({
              executionId: sourceExecutionId,
              projectId: targetProjectId,
              workspaceId: fixture.parentWorkspaceId,
              episodeJson: JSON.stringify({
                _tag: "WorkEpisode",
                workId: fixture.workId,
                targetWorkRevision: 0,
              }),
              workId: fixture.workId,
              workProjectId: work.project_id as never,
              workWorkspaceId: work.workspace_id as never,
              workRevision: Number(work.revision),
            });
          }
          return bindings;
        }).pipe(Effect.mapError(projectionReadError)),
      listOpenVerifications: () => Effect.succeed([]),
      listUnsatisfiedDependencies: () => Effect.succeed([]),
      findDependency: () => Effect.succeed(Option.none()),
      readEvents: (projectIdValue) =>
        tx
          .transact(
            Effect.gen(function* () {
              const last = yield* journal.lastSequence(projectIdValue);
              return last === 0
                ? []
                : yield* journal.readAfter(projectIdValue, 0, last);
            }),
          )
          .pipe(Effect.mapError(projectionReadError)),
      findAssignWorkBindingFailure: (attentionFactId) =>
        tx
          .transact(sourceFacts.findAssignWorkBindingFailure(attentionFactId))
          .pipe(Effect.mapError(projectionReadError)),
      listProjectedAssignWorkBindingFailures: (projectIdValue) =>
        tx
          .transact(attention.listAssignWorkBindingFailures(projectIdValue))
          .pipe(Effect.mapError(projectionReadError)),
      listProjectedDeliverReplayFailures: (projectIdValue) =>
        tx
          .transact(attention.listDeliverReplayFailures(projectIdValue))
          .pipe(Effect.mapError(projectionReadError)),
    };
    return yield* deriveProjectAttention(targetProjectId, deps);
  });

export const runDeliverAttentionPoll = () =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const clock = yield* Clock;
    const journal = yield* DomainEventJournal;
    const offsets = yield* ConsumerOffsetStore;
    const deadLetters = yield* ConsumerDeadLetterStore;
    const pollStore = yield* AttentionPollStore;
    const attentionRows = yield* AttentionProjectionStore;
    const sourceFacts = yield* RecoveryAttentionFactStore;
    return yield* runAttentionPollOnce(
      consumerId,
      {
        leaseOwner: "p37-attention-functional-test",
        leaseTtlMs: 30_000,
        eventBatchSize: 10,
        queueBatchSize: 64,
        baseBackoffMs: 1_000,
        maxBackoffMs: 60_000,
        backoffExponentCap: 6,
      },
      {
        tx,
        clock,
        journal,
        offsets,
        deadLetters,
        pollStore,
        recoveryFacts: sourceFacts,
        attentionRows,
        projectionForProject: (projectIdValue) =>
          makeProjectAttentionProjectionStore(
            projectIdValue,
            sourceFacts,
            attentionRows,
          ),
      },
    );
  });

export const runAttentionPoll = (targetProjectId = projectId) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const journal = yield* DomainEventJournal;
    const offsets = yield* ConsumerOffsetStore;
    const deadLetters = yield* ConsumerDeadLetterStore;
    const attentionRows = yield* AttentionProjectionStore;
    const sourceFacts = yield* RecoveryAttentionFactStore;
    return yield* pollOnce(consumerId, targetProjectId, 10, {
      tx,
      journal,
      offsets,
      deadLetters,
      projection: makeProjectAttentionProjectionStore(
        targetProjectId,
        sourceFacts,
        attentionRows,
      ),
      handlers: () => Effect.succeed([]),
    });
  });

export const rebuildAttention = (targetProjectId = projectId) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const journal = yield* DomainEventJournal;
    const offsets = yield* ConsumerOffsetStore;
    const deadLetters = yield* ConsumerDeadLetterStore;
    const sql = yield* SqlClient;
    const attentionRows = yield* AttentionProjectionStore;
    const sourceFacts = yield* RecoveryAttentionFactStore;
    const p10Projection = makeProjectAttentionProjectionStore(
      targetProjectId,
      sourceFacts,
      attentionRows,
    );
    return yield* rebuildProjection(consumerId, targetProjectId).pipe(
      Effect.provideService(TransactionPort, tx),
      Effect.provideService(DomainEventJournal, journal),
      Effect.provideService(ConsumerOffsetStore, offsets),
      Effect.provideService(ConsumerDeadLetterStore, deadLetters),
      Effect.provideService(ProjectionStore, p10Projection),
      Effect.provideService(SqlClient, sql),
    );
  });

export const startDaemonChildUntilMarker = async (
  databaseFile: string,
  targetProjectId: string,
  mode: "hold-before-commit" | "hold-after-poll",
  markerFile: string,
) => {
  const child = spawn(
    process.execPath,
    [attentionDaemonChild, databaseFile, targetProjectId, mode, markerFile],
    { cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  const retainTail = (current: string, chunk: string) =>
    `${current}${chunk}`.slice(-16_384);
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout = retainTail(stdout, chunk);
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr = retainTail(stderr, chunk);
  });
  const closed = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  const startedAt = Date.now();
  while (!existsSync(markerFile)) {
    if (child.exitCode !== null || child.signalCode !== null) {
      const status = await closed;
      throw new Error(
        `daemon child exited before marker (${String(status.code)}/${String(status.signal)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    if (Date.now() - startedAt > 60_000) {
      child.kill("SIGKILL");
      const status = await closed;
      throw new Error(
        `timed out waiting for daemon marker ${markerFile} (exit ${String(status.code)}/${String(status.signal)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { child, marker: readFileSync(markerFile, "utf8") };
};

export const killDaemonChild = async (child: ReturnType<typeof spawn>) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  );
  child.kill("SIGKILL");
  await exited;
};

export const inspectFileProjectionState = (databaseFile: string) => {
  const program = Effect.gen(function* () {
    const sql = yield* SqlClient;
    return {
      firstOffset: yield* readOffset(firstFixture.projectId),
      secondOffset: yield* readOffset(secondFixture.projectId),
      firstRows: yield* readAttentionRows(firstFixture.projectId),
      secondRows: yield* readAttentionRows(secondFixture.projectId),
      secondProjectP1Markers: yield* sql.unsafe<{ sequence: number }>(
        "SELECT sequence FROM projection_state WHERE project_id = ? ORDER BY sequence",
        [secondFixture.projectId],
      ),
    };
  });
  return Effect.runPromise(
    Effect.scoped(Effect.provide(program, makeApp(databaseFile))),
  );
};

export const queryPublicAttentionAndTree = async (databaseFile: string) => {
  const app = buildSingleWorkspaceLayer({
    databaseFile,
    projectId: firstFixture.projectId,
  });
  const program = Effect.gen(function* () {
    const queries = yield* ProjectionQueryPort;
    const firstAttention = yield* queries.query<AttentionReq, AttentionRes>(
      "attention",
      { projectId: firstFixture.projectId },
    );
    const secondAttention = yield* queries.query<AttentionReq, AttentionRes>(
      "attention",
      { projectId: secondFixture.projectId },
    );
    const tree = yield* queries.query<TreeViewReq, TreeViewRes>(
      "responsibility-tree",
      { projectId: firstFixture.projectId },
    );
    return {
      firstAttention: firstAttention.value.rows,
      secondAttention: secondAttention.value.rows,
      treeRoot: tree.value.nodes[0],
    };
  });
  return Effect.runPromise(Effect.scoped(Effect.provide(program, app)));
};

export const queryPublicAttention = async (databaseFile: string) => {
  const app = buildSingleWorkspaceLayer({
    databaseFile,
    projectId: firstFixture.projectId,
  });
  const program = Effect.gen(function* () {
    const queries = yield* ProjectionQueryPort;
    const result = yield* queries.query<AttentionReq, AttentionRes>(
      "attention",
      { projectId: firstFixture.projectId },
    );
    return { rows: result.value.rows };
  });
  return Effect.runPromise(Effect.scoped(Effect.provide(program, app)));
};
