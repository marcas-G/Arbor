import { DatabaseSync } from "node:sqlite";
import {
  Actor,
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  DomainEventJournal,
  IdGenerator,
  TransactionPort,
  WorkReadmissionGateStore,
  WorkspacePermissionStore,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  type Schema42TestDatabase,
} from "../../../tests/support/schema44-database.js";
import {
  buildSingleWorkspaceLayer,
  WorkspacePermissionService,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789d1");
const rootWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
const childWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789d2",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789d1");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
const humanPrincipal = parse(Principal)("user:local");
const humanActor = parse(Actor)("user:local");

let factory: Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>;
let dbFixture: Schema42TestDatabase;

const seedWorkspaces = (databaseFilename: string) => {
  const db = new DatabaseSync(databaseFilename);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("BEGIN");
    db.prepare(
      `INSERT INTO projects (
         project_id, name, root_workspace_id, project_policy,
         project_policy_revision, default_configuration, environment_ref,
         lifecycle, revision, created_at, updated_at
       ) VALUES (?, ?, ?, '{}', 0, '{}', 'env:local', 'Open', 0, '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`,
    ).run(projectId, "Perm Service Test", rootWorkspaceId);

    db.prepare(
      `INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at)
       VALUES (?, 'WorkspacePrimary', ?, NULL, 0, '2026-11-29T00:00:00.000Z'),
              (?, 'WorkspacePrimary', ?, NULL, 0, '2026-11-29T00:00:00.000Z')`,
    ).run(
      "ses_018f2b3c-4d5e-7abc-8def-0123456789d1",
      rootWorkspaceId,
      "ses_018f2b3c-4d5e-7abc-8def-0123456789d2",
      childWorkspaceId,
    );

    const wsInsert = db.prepare(
      `INSERT INTO workspaces (
         workspace_id, project_id, parent_workspace_id, name,
         responsibility_definition, responsibility_revision,
         resource_boundary, resource_boundary_revision,
         agent_binding, primary_session_id, current_work_id,
         workspace_policy, workspace_policy_revision, revision, lifecycle,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, '{}', 0, 0, 'Active', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`,
    );
    wsInsert.run(
      rootWorkspaceId,
      projectId,
      null,
      "root",
      JSON.stringify({ purpose: "root", acceptance: [] }),
      JSON.stringify({ addresses: [{ _tag: "GitWorktree", path: "/repo" }] }),
      JSON.stringify({ agentRef: "default" }),
      "ses_018f2b3c-4d5e-7abc-8def-0123456789d1",
      null,
    );
    wsInsert.run(
      childWorkspaceId,
      projectId,
      rootWorkspaceId,
      "child",
      JSON.stringify({ purpose: "child", acceptance: [] }),
      JSON.stringify({ addresses: [{ _tag: "GitWorktree", path: "/repo" }] }),
      JSON.stringify({ agentRef: "default" }),
      "ses_018f2b3c-4d5e-7abc-8def-0123456789d2",
      workId,
    );

    db.prepare(
      `INSERT INTO works (
         work_id, project_id, workspace_id, objective, why,
         constraints, completion_expectation, verification_mission,
         provenance, revision, lifecycle, created_at, updated_at
       ) VALUES (?, ?, ?, 'test obj', 'test why', '[]', 'done', '{"goal":"g","criteria":[],"riskRequirements":[]}', '{"predecessorWorkId":null,"reason":"root"}', 0, 'Open', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`,
    ).run(workId, projectId, childWorkspaceId);

    const episodeJson = JSON.stringify({
      _tag: "WorkEpisode",
      workId,
      targetWorkRevision: 0,
    });
    const settlementJson = JSON.stringify({
      _tag: "OutcomeUnknown",
      reconciliation: {
        _tag: "ReconciliationRequired",
        invocationRefs: ["tin_018f2b3c-4d5e-7abc-8def-0123456789d1"],
      },
    });
    db.prepare(
      `INSERT INTO executions (
         execution_id, project_id, binding_kind, workspace_id, session_id,
         episode_kind, episode_ref, episode_revision, parent_execution_id,
         mission, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at
       ) VALUES (?, ?, 'workspace', ?, ?, 'WorkEpisode', ?, 0, NULL, NULL, '2026-11-29T00:00:00.000Z', NULL, 'OutcomeUnknown', ?, '2026-11-29T00:01:00.000Z')`,
    ).run(
      executionId,
      projectId,
      childWorkspaceId,
      "ses_018f2b3c-4d5e-7abc-8def-0123456789d2",
      workId,
      settlementJson,
    );
    db.prepare(
      `INSERT INTO agent_execution_state (
         execution_id, episode_json, wake_reason, current_mode,
         active_skill_refs_json, turn_no, recent_directive_refs_json,
         recent_action_fingerprints_json, updated_at
       ) VALUES (?, ?, 'Initial', NULL, '[]', 0, '[]', '[]', '2026-11-29T00:00:00.000Z')`,
    ).run(executionId, episodeJson);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
};

beforeAll(async () => {
  factory = await createCurrentSchemaTestDatabaseFactory();
  dbFixture = await factory.create();
  seedWorkspaces(dbFixture.databaseFilename);
}, 180_000);

afterAll(() => {
  dbFixture?.cleanup();
  factory?.cleanup();
});

describe("single-workspace WorkspacePermissionServiceLive", () => {
  it("persists modes, enforces parent ceilings & rule revocation, and lifts OutcomeUnknown holds on human resolution", async () => {
    const layer = buildSingleWorkspaceLayer({
      databaseFile: dbFixture.databaseFilename,
    });

    const initial = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* WorkspacePermissionService;
          return yield* svc.getWorkspacePermissions({
            projectId,
            workspaceId: rootWorkspaceId,
          });
        }).pipe(Effect.provide(layer)),
      ),
    );
    expect(Option.isSome(initial)).toBe(true);
    if (Option.isSome(initial)) {
      expect(initial.value.configuredMode).toBe("Ask");
      expect(initial.value.effectiveMode).toBe("Ask");
      expect(initial.value.revision).toBe(0);
    }

    // Set root mode to Plan as authenticated human -> locks to Plan
    const setRootPlan = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* WorkspacePermissionService;
          return yield* svc.setWorkspacePermissionMode({
            projectId,
            workspaceId: rootWorkspaceId,
            permissionMode: "Plan",
            expectedRevision: 0,
            reason: "plan first",
            principal: humanPrincipal,
            actor: humanActor,
            commandId: parse(CommandId)(
              "cmd_018f2b3c-4d5e-7abc-8def-0123456789d1",
            ),
          });
        }).pipe(Effect.provide(layer)),
      ),
    );
    expect(setRootPlan).toMatchObject({
      _tag: "Committed",
      result: {
        workspaceId: rootWorkspaceId,
        permissionMode: "Plan",
        effectiveMode: "Plan",
        humanLocked: true,
        revision: 1,
      },
    });

    // Rebuild layer to verify persistence across restarts + child ceiling check
    const reloadedLayer = buildSingleWorkspaceLayer({
      databaseFile: dbFixture.databaseFilename,
    });
    const childBlocked = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* WorkspacePermissionService;
          return yield* svc.setWorkspacePermissionMode({
            projectId,
            workspaceId: childWorkspaceId,
            permissionMode: "Bypass",
            expectedRevision: 0,
            principal: humanPrincipal,
            actor: humanActor,
            commandId: parse(CommandId)(
              "cmd_018f2b3c-4d5e-7abc-8def-0123456789d2",
            ),
          });
        }).pipe(Effect.provide(reloadedLayer)),
      ),
    );
    expect(childBlocked._tag).toBe("Denied");

    // Seed a remembered rule and an escalation event, then verify rule revocation + OutcomeUnknown resolution
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const perms = yield* WorkspacePermissionStore;
          const journal = yield* DomainEventJournal;
          const ids = yield* IdGenerator;
          yield* tx.transact(
            Effect.gen(function* () {
              yield* perms.putRule({
                ruleId: "wpr_test_push",
                workspaceId: rootWorkspaceId,
                projectId,
                toolName: "shell",
                commandPattern: "git push origin main",
                createdAt: "2026-11-29T00:00:00.000Z",
                createdBy: humanPrincipal,
                revokedAt: null,
                revokedBy: null,
              });
              yield* journal
                .append([
                  {
                    projectId,
                    eventType: "ReconciliationEscalated",
                    eventVersion: 1,
                    occurredAt: "2026-11-29T00:01:00.000Z",
                    aggregateRef: executionId,
                    actor: humanActor,
                    payload: {
                      executionId,
                      invocationRefsFingerprint:
                        "tin_018f2b3c-4d5e-7abc-8def-0123456789d1",
                      refs: ["tin_018f2b3c-4d5e-7abc-8def-0123456789d1"],
                    },
                  },
                ])
                .pipe(Effect.provideService(IdGenerator, ids));
            }),
          );
        }).pipe(Effect.provide(reloadedLayer)),
      ),
    );

    const rulesAndUnknown = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* WorkspacePermissionService;
          const tx = yield* TransactionPort;
          const gate = yield* WorkReadmissionGateStore;
          const rules = yield* svc.listPermissionRules({
            workspaceId: rootWorkspaceId,
          });
          const pendingUnknown = yield* svc.listOutcomeUnknownActions({
            projectId,
            workId,
          });
          const heldBefore = yield* tx.transact(
            gate.hasBlockingSource({
              projectId,
              workspaceId: childWorkspaceId,
              workId,
              workRevision: 0 as never,
            }),
          );
          return { rules, pendingUnknown, heldBefore };
        }).pipe(Effect.provide(reloadedLayer)),
      ),
    );
    expect(rulesAndUnknown.rules).toHaveLength(1);
    expect(rulesAndUnknown.pendingUnknown).toHaveLength(1);
    expect(Option.isSome(rulesAndUnknown.heldBefore)).toBe(true);

    const revoked = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* WorkspacePermissionService;
          const res = yield* svc.revokePermissionRule({
            projectId,
            workspaceId: rootWorkspaceId,
            ruleId: "wpr_test_push",
            principal: humanPrincipal,
            actor: humanActor,
            commandId: parse(CommandId)(
              "cmd_018f2b3c-4d5e-7abc-8def-0123456789d3",
            ),
          });
          const afterRules = yield* svc.listPermissionRules({
            workspaceId: rootWorkspaceId,
          });
          return { res, afterRules };
        }).pipe(Effect.provide(reloadedLayer)),
      ),
    );
    expect(revoked.res).toMatchObject({ _tag: "Committed" });
    expect(revoked.afterRules).toHaveLength(0);

    const resolved = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* WorkspacePermissionService;
          const tx = yield* TransactionPort;
          const gate = yield* WorkReadmissionGateStore;
          const res = yield* svc.resolveOutcomeUnknownAction({
            projectId,
            workId,
            executionId,
            actionId: "tin_018f2b3c-4d5e-7abc-8def-0123456789d1",
            disposition: "ReExecute",
            note: "safe to retry",
            principal: humanPrincipal,
            actor: humanActor,
            commandId: parse(CommandId)(
              "cmd_018f2b3c-4d5e-7abc-8def-0123456789d4",
            ),
          });
          const heldAfter = yield* tx.transact(
            gate.hasBlockingSource({
              projectId,
              workspaceId: childWorkspaceId,
              workId,
              workRevision: 0 as never,
            }),
          );
          const pendingAfter = yield* svc.listOutcomeUnknownActions({
            projectId,
            workId,
          });
          return { res, heldAfter, pendingAfter };
        }).pipe(Effect.provide(reloadedLayer)),
      ),
    );
    expect(resolved.res).toMatchObject({
      _tag: "Committed",
      result: { disposition: "ReExecute" },
    });
    expect(Option.isNone(resolved.heldAfter)).toBe(true);
    expect(resolved.pendingAfter).toHaveLength(0);
  }, 120_000);
});
