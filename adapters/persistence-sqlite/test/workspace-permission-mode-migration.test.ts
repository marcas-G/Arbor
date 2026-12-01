import { DatabaseSync } from "node:sqlite";
import {
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  OutcomeUnknownDispositionStore,
  TransactionPort,
  WorkReadmissionGateStore,
  WorkspacePermissionStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createSchema42TestDatabaseFactory,
  type Schema44TestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import {
  CURRENT_MIGRATIONS,
  CURRENT_SCHEMA_VERSION,
  DomainEventJournalLive,
  IdGeneratorLive,
  layer,
  makeTransactionPortLive,
  OutcomeUnknownDispositionStoreLive,
  runMigrations,
  SandboxProviderUnavailableStoreLive,
  V58_WORKSPACE_PERMISSION_MODE_MIGRATION,
  WorkReadmissionGateStoreLive,
  WorkspacePermissionStoreLive,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789d1");
const rootWsId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789d2");
const childWsId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789d3");
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789d4");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789d5",
);
const commandId = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789d6");
const human = parse(Principal)("user:alice");

let schema57Factory: Schema44TestDatabaseFactory | undefined;

beforeAll(async () => {
  schema57Factory = await createSchema42TestDatabaseFactory({
    targetSchemaVersion: 57,
  });
}, 180_000);

afterAll(() => {
  schema57Factory?.cleanup();
  schema57Factory = undefined;
}, 120_000);

const makeStoresLayer = (filename: string) => {
  const base = Layer.mergeAll(layer({ filename }), IdGeneratorLive);
  const tx = Layer.provide(makeTransactionPortLive(), base);
  const journal = Layer.provide(DomainEventJournalLive, base);
  const unavailable = Layer.provide(
    SandboxProviderUnavailableStoreLive,
    Layer.mergeAll(base, journal),
  );
  const permStore = Layer.provide(WorkspacePermissionStoreLive, base);
  const dispositionStore = Layer.provide(
    OutcomeUnknownDispositionStoreLive,
    base,
  );
  const gate = Layer.provide(
    WorkReadmissionGateStoreLive,
    Layer.mergeAll(base, unavailable),
  );
  return Layer.mergeAll(base, tx, journal, permStore, dispositionStore, gate);
};

describe("Schema 58 workspace permission mode, rules, and OutcomeUnknown disposition", () => {
  it("registers v58 migration cleanly and creates FK-checked tables", async () => {
    expect(V58_WORKSPACE_PERMISSION_MODE_MIGRATION).toMatchObject({
      id: 58,
      requiresUserVersion: 57,
      offlineOnly: true,
    });
    expect(CURRENT_SCHEMA_VERSION).toBe(58);
    expect(CURRENT_MIGRATIONS.at(-1)?.id).toBe(58);

    if (schema57Factory === undefined) throw new Error("factory not ready");
    const fixture = schema57Factory.create();
    try {
      const migrated = await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            runMigrations(CURRENT_MIGRATIONS, { allowOfflineOnly: true }),
            layer({ filename: fixture.databaseFilename }),
          ),
        ),
      );
      expect(migrated).toBe(1);

      const db = new DatabaseSync(fixture.databaseFilename, { readOnly: true });
      try {
        expect(
          (db.prepare("PRAGMA user_version").get() as { user_version: number })
            .user_version,
        ).toBe(58);
        const tables = db
          .prepare(
            `SELECT name FROM sqlite_schema
             WHERE type = 'table' AND name IN (
               'workspace_permission_modes',
               'workspace_permission_rules',
               'outcome_unknown_dispositions'
             ) ORDER BY name`,
          )
          .all() as Array<{ name: string }>;
        expect(tables.map((row) => row.name)).toEqual([
          "outcome_unknown_dispositions",
          "workspace_permission_modes",
          "workspace_permission_rules",
        ]);
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("persists workspace permission mode, rules, and lifts OutcomeUnknown readmission holds only after explicit disposition", async () => {
    if (schema57Factory === undefined) throw new Error("factory not ready");
    const fixture = schema57Factory.create();
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            runMigrations(CURRENT_MIGRATIONS, { allowOfflineOnly: true }),
            layer({ filename: fixture.databaseFilename }),
          ),
        ),
      );

      const db = new DatabaseSync(fixture.databaseFilename);
      try {
        db.exec("PRAGMA foreign_keys = ON");
        db.exec("BEGIN");
        db.prepare(
          `INSERT INTO projects (
             project_id, name, root_workspace_id, project_policy,
             project_policy_revision, default_configuration, environment_ref,
             lifecycle, revision, created_at, updated_at
           ) VALUES (?, 'Test', ?, '{}', 0, '{}', 'env:local', 'Open', 0, '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`,
        ).run(projectId, rootWsId);
        db.prepare(
          `INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at)
           VALUES ('ses_root', 'WorkspacePrimary', ?, NULL, 0, '2026-11-29T00:00:00.000Z'),
                  ('ses_child', 'WorkspacePrimary', ?, NULL, 0, '2026-11-29T00:00:00.000Z')`,
        ).run(rootWsId, childWsId);
        db.prepare(
          `INSERT INTO workspaces (
             workspace_id, project_id, parent_workspace_id, name,
             responsibility_definition, responsibility_revision,
             resource_boundary, resource_boundary_revision, agent_binding,
             primary_session_id, current_work_id, workspace_policy,
             workspace_policy_revision, revision, lifecycle, created_at, updated_at
           ) VALUES (?, ?, NULL, 'root', '{}', 0, '{"addresses":[]}', 0, '{}', 'ses_root', ?, '{}', 0, 0, 'Active', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z'),
                  (?, ?, ?, 'child', '{}', 0, '{"addresses":[]}', 0, '{}', 'ses_child', NULL, '{}', 0, 0, 'Active', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`,
        ).run(rootWsId, projectId, workId, childWsId, projectId, rootWsId);
        db.prepare(
          `INSERT INTO works (
             work_id, project_id, workspace_id, objective, why, constraints,
             completion_expectation, verification_mission, provenance,
             lifecycle, revision, created_at, updated_at
           ) VALUES (?, ?, ?, 'obj', 'why', '[]', 'done', '{"goal":"g","criteria":[],"riskRequirements":[]}', '{"predecessorWorkId":null,"reason":"root"}', 'Open', 0, '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`,
        ).run(workId, projectId, rootWsId);
        const episodeJson = JSON.stringify({
          _tag: "WorkEpisode",
          workId,
          targetWorkRevision: 0,
        });
        const settlementJson = JSON.stringify({
          _tag: "OutcomeUnknown",
          reconciliation: {
            _tag: "ReconciliationRequired",
            invocationRefs: ["tin_timeout_1"],
          },
        });
        db.prepare(
          `INSERT INTO executions (
             execution_id, project_id, binding_kind, workspace_id,
             episode_kind, episode_ref, episode_revision, parent_execution_id,
             mission, session_id, admitted_at, stop_requested_at,
             settlement_kind, settlement_json, settled_at
           ) VALUES (?, ?, 'workspace', ?, 'WorkEpisode', ?, 0, NULL, NULL, 'ses_root', '2026-11-29T00:00:00.000Z', NULL, 'OutcomeUnknown', ?, '2026-11-29T00:01:00.000Z')`,
        ).run(executionId, projectId, rootWsId, workId, settlementJson);
        db.prepare(
          `INSERT INTO agent_execution_state (
             execution_id, episode_json, wake_reason, current_mode,
             active_skill_refs_json, turn_no, recent_directive_refs_json,
             recent_action_fingerprints_json, updated_at
           ) VALUES (?, ?, 'Initial', NULL, '[]', 0, '[]', '[]', '2026-11-29T00:00:00.000Z')`,
        ).run(executionId, episodeJson);
        db.prepare(
          `INSERT INTO domain_events (
             event_id, project_id, sequence, event_type, event_version,
             occurred_at, aggregate_ref, actor, payload_json
           ) VALUES ('evt_reconcile_1', ?, 1, 'ReconciliationEscalated', 1, '2026-11-29T00:01:00.000Z', ?, 'system:recovery', ?)`,
        ).run(
          projectId,
          executionId,
          JSON.stringify({
            executionId,
            invocationRefsFingerprint: "tin_timeout_1",
            refs: ["tin_timeout_1"],
          }),
        );
        db.exec("COMMIT");
      } finally {
        db.close();
      }

      const appLayer = makeStoresLayer(fixture.databaseFilename);
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const tx = yield* TransactionPort;
              const perms = yield* WorkspacePermissionStore;
              const dispositions = yield* OutcomeUnknownDispositionStore;
              const gate = yield* WorkReadmissionGateStore;

              // Even if workspace mode is Bypass, unresolved OutcomeUnknown MUST remain blocked
              const updated = yield* tx.transact(
                perms.setMode({
                  record: {
                    workspaceId: rootWsId,
                    projectId,
                    mode: "Bypass",
                    humanLocked: false,
                    revision: 1,
                    updatedAt: "2026-11-29T00:02:00.000Z",
                    updatedBy: human,
                    reason: "test bypass",
                  },
                  expectedRevision: 0,
                }),
              );
              expect(Option.isSome(updated)).toBe(true);
              const mode = yield* tx.transact(perms.getMode(rootWsId));
              expect(Option.isSome(mode)).toBe(true);
              if (Option.isSome(mode)) {
                expect(mode.value.mode).toBe("Bypass");
              }

              const rule = yield* tx.transact(
                perms.putRule({
                  ruleId: "wpr_1",
                  workspaceId: rootWsId,
                  projectId,
                  toolName: "shell",
                  commandPattern: "git push origin main",
                  createdAt: "2026-11-29T00:02:00.000Z",
                  createdBy: human,
                  revokedAt: null,
                  revokedBy: null,
                }),
              );
              expect(rule.ruleId).toBe("wpr_1");
              expect(
                yield* tx.transact(perms.listRules(rootWsId)),
              ).toHaveLength(1);

              const blocked = yield* tx.transact(
                gate.hasBlockingSource({
                  projectId,
                  workspaceId: rootWsId,
                  workId,
                  workRevision: 0 as never,
                }),
              );
              expect(Option.isSome(blocked)).toBe(true);
              if (Option.isSome(blocked)) {
                expect(blocked.value.sourceKind).toBe(
                  "OutcomeUnknownSettlement",
                );
              }

              // Record human resolution disposition
              yield* tx.transact(
                dispositions.record({
                  dispositionId: "oud_1",
                  projectId,
                  workspaceId: rootWsId,
                  workId,
                  executionId,
                  actionId: "tin_timeout_1",
                  disposition: "ReExecute",
                  note: "Verified remote side effect did not land",
                  decidedAt: "2026-11-29T00:03:00.000Z",
                  decidedBy: human,
                  commandId,
                }),
              );

              const afterResolution = yield* tx.transact(
                gate.hasBlockingSource({
                  projectId,
                  workspaceId: rootWsId,
                  workId,
                  workRevision: 0 as never,
                }),
              );
              expect(Option.isNone(afterResolution)).toBe(true);

              // Revoke rule cleanly
              const revoked = yield* tx.transact(
                perms.revokeRule({
                  ruleId: "wpr_1",
                  workspaceId: rootWsId,
                  revokedAt: "2026-11-29T00:04:00.000Z",
                  revokedBy: human,
                }),
              );
              expect(Option.isSome(revoked)).toBe(true);
              expect(
                yield* tx.transact(perms.listRules(rootWsId)),
              ).toHaveLength(0);
            }),
            appLayer,
          ),
        ),
      );
    } finally {
      fixture.cleanup();
    }
  });
});
