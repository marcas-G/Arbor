import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectId, parse, SessionId, WorkspaceId } from "@arbor/domain";
import { Clock } from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import { ensureLegacyProjectResourceSourceFixture } from "../../../tests/support/legacy-project-resource-source.js";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { runProductionDaemon } from "../src/main/daemon.js";
import { makeCronScheduleStore } from "../src/runtime/cron-and-git-pr.js";
import type { ModelSetup } from "../src/settings/model-setup.js";

const makeControlledClock = (initialIso: string) => {
  let currentIso = initialIso;
  return {
    setNow: (iso: string) => {
      currentIso = iso;
    },
    layer: Layer.succeed(Clock, {
      now: () => Effect.sync(() => currentIso),
    }),
  };
};

const seedWorkspacesSql = (params: {
  readonly projectId: ProjectId;
  readonly rootWorkspaceId: WorkspaceId;
  readonly rootSessionId: SessionId;
  readonly childWorkspaceId: WorkspaceId;
  readonly childSessionId: SessionId;
  readonly archivedWorkspaceId: WorkspaceId;
  readonly archivedSessionId: SessionId;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const responsibility = JSON.stringify({
      purpose: "Cron schedule daemon verification.",
      ownedResponsibilities: [],
      obligations: [],
      includes: [],
      excludes: [],
      interfaces: [],
    });
    const boundary = JSON.stringify({ addresses: [] });
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(
          "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [
            params.projectId,
            "Cron Daemon Project",
            params.rootWorkspaceId,
            "{}",
            0,
            "{}",
            "local",
            "Open",
            0,
            "2026-12-03T09:00:00.000Z",
            "2026-12-03T09:00:00.000Z",
          ],
        );
        for (const ws of [
          {
            id: params.rootWorkspaceId,
            sessionId: params.rootSessionId,
            parentId: null,
            name: "root",
            lifecycle: "Active",
          },
          {
            id: params.childWorkspaceId,
            sessionId: params.childSessionId,
            parentId: params.rootWorkspaceId,
            name: "child-active",
            lifecycle: "Active",
          },
          {
            id: params.archivedWorkspaceId,
            sessionId: params.archivedSessionId,
            parentId: params.rootWorkspaceId,
            name: "child-retired",
            lifecycle: "Retired",
          },
        ]) {
          yield* sql.unsafe(
            "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
            [
              ws.sessionId,
              "WorkspacePrimary",
              ws.id,
              0,
              "2026-12-03T09:00:00.000Z",
            ],
          );
          yield* sql.unsafe(
            "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
            [
              ws.id,
              params.projectId,
              ws.parentId,
              ws.name,
              responsibility,
              0,
              boundary,
              0,
              "{}",
              ws.sessionId,
              "{}",
              0,
              0,
              ws.lifecycle,
              "2026-12-03T09:00:00.000Z",
              "2026-12-03T09:00:00.000Z",
            ],
          );
        }
      }),
    );
    yield* ensureLegacyProjectResourceSourceFixture();
  });

describe("Cron schedule daemon execution, minute-bucket dedup, and fail-closed gates (#351)", () => {
  const dirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates dueAt and claimDue within the same UTC minute and advances on the next matching minute", () => {
    const hostDir = makeTempDir("arbor-cron-store-");
    const store = makeCronScheduleStore(hostDir);
    const rule = store.upsert({
      name: "Five-minute check",
      workspaceId: "root",
      cronExpression: "*/5 * * * *",
      prompt: "Run status check",
    });

    const t0 = new Date("2026-12-03T09:15:02.000Z");
    const tSameMinute = new Date("2026-12-03T09:15:48.000Z");
    const tNextMatch = new Date("2026-12-03T09:20:01.000Z");

    expect(store.dueAt(t0).map((r) => r.id)).toEqual([rule.id]);
    const claimed = store.claimDue(t0);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.lastRunAt).toBe(t0.toISOString());

    // Same UTC minute: both dueAt and claimDue must return empty.
    expect(store.dueAt(tSameMinute)).toEqual([]);
    expect(store.claimDue(tSameMinute)).toEqual([]);

    // Next matching UTC minute: rule becomes due again.
    expect(store.dueAt(tNextMatch).map((r) => r.id)).toEqual([rule.id]);
    const claimedNext = store.claimDue(tNextMatch);
    expect(claimedNext).toHaveLength(1);
    expect(claimedNext[0]?.lastRunAt).toBe(tNextMatch.toISOString());
  });

  it("executes due root and explicit active child schedules exactly once per minute through runProductionDaemon, recovers idempotently, and skips inactive/missing targets", async () => {
    const configDir = makeTempDir("arbor-cron-daemon-");
    const configPath = join(configDir, "config.json");
    writeFileSync(configPath, "{}\n", { mode: 0o600 });

    const dbFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-cron-daemon-db-",
    });
    const dbFixture = dbFactory.create();

    const projectId = parse(ProjectId)(
      "prj_01960000-0000-7000-8000-00000000c351",
    );
    const rootWorkspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-00000000c351",
    );
    const rootSessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000c351",
    );
    const childWorkspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-00000000c352",
    );
    const childSessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000c352",
    );
    const archivedWorkspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-00000000c353",
    );
    const archivedSessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000c353",
    );

    const store = makeCronScheduleStore(configDir);
    const rootRule = store.upsert({
      name: "Root minute audit",
      workspaceId: "root",
      cronExpression: "* * * * *",
      prompt: "Inspect root workspace status",
    });
    const childRule = store.upsert({
      name: "Child minute audit",
      workspaceId: childWorkspaceId,
      cronExpression: "* * * * *",
      prompt: "Inspect child workspace status",
    });
    const archivedRule = store.upsert({
      name: "Archived workspace rule",
      workspaceId: archivedWorkspaceId,
      cronExpression: "* * * * *",
      prompt: "Must not dispatch to archived workspace",
    });
    const missingRule = store.upsert({
      name: "Missing workspace rule",
      workspaceId: "ws_01960000-0000-7000-8000-00000000dead",
      cronExpression: "* * * * *",
      prompt: "Must not dispatch to missing workspace",
    });

    const controlledClock = makeControlledClock("2026-12-03T10:00:05.000Z");

    try {
      const app = Layer.merge(
        buildSingleWorkspaceLayer({
          databaseFile: dbFixture.databaseFilename,
          explicitConfigPath: configPath,
          projectId,
        }),
        controlledClock.layer,
      );

      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* seedWorkspacesSql({
              projectId,
              rootWorkspaceId,
              rootSessionId,
              childWorkspaceId,
              childSessionId,
              archivedWorkspaceId,
              archivedSessionId,
            });
            const daemon = yield* runProductionDaemon({
              databaseFile: dbFixture.databaseFilename,
              explicitConfigPath: configPath,
              projectId,
              workspaceId: rootWorkspaceId,
            });

            // 3 ticks within the same UTC minute (10:00) must dispatch each active rule exactly once.
            yield* daemon.cronTick;
            controlledClock.setNow("2026-12-03T10:00:25.000Z");
            yield* daemon.cronTick;
            controlledClock.setNow("2026-12-03T10:00:45.000Z");
            yield* daemon.cronTick;

            const sql = yield* SqlClient;
            const afterFirstMinute = yield* sql.unsafe<{
              readonly root_workspace_id: string;
              readonly body_ref: string;
              readonly human_principal: string;
            }>(
              "SELECT root_workspace_id, body_ref, human_principal FROM human_messages ORDER BY created_at ASC",
            );

            // Simulate crash between CommandGateway commit and cron-schedules.json markRan
            // within the same UTC minute: deterministic commandId/messageId must deduplicate.
            const schedulesBeforeReplay = store.list();
            writeFileSync(
              join(configDir, "cron-schedules.json"),
              `${JSON.stringify(
                {
                  schedules: schedulesBeforeReplay.map((s) =>
                    s.id === rootRule.id ? { ...s, lastRunAt: null } : s,
                  ),
                },
                null,
                2,
              )}\n`,
              { mode: 0o600 },
            );
            controlledClock.setNow("2026-12-03T10:00:55.000Z");
            yield* daemon.cronTick;

            const afterCrashReplay = yield* sql.unsafe<{
              readonly count: number;
            }>("SELECT COUNT(*) AS count FROM human_messages");

            // Advance to next UTC minute (10:01): active rules fire once more.
            controlledClock.setNow("2026-12-03T10:01:04.000Z");
            yield* daemon.cronTick;
            controlledClock.setNow("2026-12-03T10:01:30.000Z");
            yield* daemon.cronTick;

            const afterSecondMinute = yield* sql.unsafe<{
              readonly root_workspace_id: string;
              readonly body_ref: string;
            }>(
              "SELECT root_workspace_id, body_ref FROM human_messages ORDER BY created_at ASC",
            );

            return {
              afterFirstMinute,
              afterCrashReplayCount: Number(afterCrashReplay[0]?.count ?? 0),
              afterSecondMinute,
              finalSchedules: store.list(),
            };
          }),
        ).pipe(Effect.provide(app)),
      );

      expect(result.afterFirstMinute).toHaveLength(2);
      expect(
        result.afterFirstMinute.map((r) => r.root_workspace_id).sort(),
      ).toEqual([rootWorkspaceId, childWorkspaceId].sort());
      expect(
        result.afterFirstMinute.every(
          (r) => r.human_principal === "user:local",
        ),
      ).toBe(true);
      expect(
        result.afterFirstMinute.some((r) =>
          r.body_ref.includes("[Scheduled: Root minute audit]"),
        ),
      ).toBe(true);
      expect(
        result.afterFirstMinute.some((r) =>
          r.body_ref.includes("[Scheduled: Child minute audit]"),
        ),
      ).toBe(true);

      // Crash replay inside the same minute must NOT create a duplicate message.
      expect(result.afterCrashReplayCount).toBe(2);

      // Next minute dispatches root + active child once more (total 4).
      expect(result.afterSecondMinute).toHaveLength(4);

      const byId = new Map(result.finalSchedules.map((s) => [s.id, s]));
      expect(byId.get(rootRule.id)?.lastRunAt).toBe("2026-12-03T10:01:04.000Z");
      expect(byId.get(childRule.id)?.lastRunAt).toBe(
        "2026-12-03T10:01:04.000Z",
      );
      expect(byId.get(archivedRule.id)?.lastRunAt).toBeNull();
      expect(byId.get(missingRule.id)?.lastRunAt).toBeNull();
    } finally {
      dbFixture.cleanup();
      dbFactory.cleanup();
    }
  }, 60_000);

  it("fails closed without dispatching or advancing lastRunAt when modelSetup.configured is false, then dispatches once configured", async () => {
    const configDir = makeTempDir("arbor-cron-unconfigured-");
    const configPath = join(configDir, "config.json");
    writeFileSync(configPath, "{}\n", { mode: 0o600 });

    const dbFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-cron-unconfigured-db-",
    });
    const dbFixture = dbFactory.create();

    const projectId = parse(ProjectId)(
      "prj_01960000-0000-7000-8000-00000000c361",
    );
    const rootWorkspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-00000000c361",
    );
    const rootSessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000c361",
    );
    const childWorkspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-00000000c362",
    );
    const childSessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000c362",
    );
    const archivedWorkspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-00000000c363",
    );
    const archivedSessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000c363",
    );

    const store = makeCronScheduleStore(configDir);
    const rule = store.upsert({
      name: "Model-gated job",
      workspaceId: "root",
      cronExpression: "* * * * *",
      prompt: "Must wait for real model configuration",
    });

    let configured = false;
    const modelSetup: ModelSetup = {
      get configured() {
        return configured;
      },
      configPath,
      status: () => ({
        configured,
        model: configured ? "gpt-5" : null,
      }),
      save: async () => undefined,
      requestRestart: () => undefined,
    };

    const controlledClock = makeControlledClock("2026-12-03T11:00:05.000Z");

    try {
      const app = Layer.merge(
        buildSingleWorkspaceLayer({
          databaseFile: dbFixture.databaseFilename,
          explicitConfigPath: configPath,
          projectId,
        }),
        controlledClock.layer,
      );

      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* seedWorkspacesSql({
              projectId,
              rootWorkspaceId,
              rootSessionId,
              childWorkspaceId,
              childSessionId,
              archivedWorkspaceId,
              archivedSessionId,
            });
            const daemon = yield* runProductionDaemon({
              databaseFile: dbFixture.databaseFilename,
              explicitConfigPath: configPath,
              projectId,
              workspaceId: rootWorkspaceId,
              modelSetup,
            });

            // Model not configured: fail-closed, 0 dispatches, lastRunAt untouched.
            yield* daemon.cronTick;
            controlledClock.setNow("2026-12-03T11:00:20.000Z");
            yield* daemon.cronTick;

            const sql = yield* SqlClient;
            const beforeCountRows = yield* sql.unsafe<{
              readonly count: number;
            }>("SELECT COUNT(*) AS count FROM human_messages");
            const lastRunBefore =
              store.list().find((s) => s.id === rule.id)?.lastRunAt ?? null;

            // Transition to configured: next tick dispatches once cleanly.
            configured = true;
            controlledClock.setNow("2026-12-03T11:00:35.000Z");
            yield* daemon.cronTick;
            const afterCountRows = yield* sql.unsafe<{
              readonly count: number;
            }>("SELECT COUNT(*) AS count FROM human_messages");
            const lastRunAfter =
              store.list().find((s) => s.id === rule.id)?.lastRunAt ?? null;

            return {
              beforeCount: Number(beforeCountRows[0]?.count ?? 0),
              lastRunBefore,
              afterCount: Number(afterCountRows[0]?.count ?? 0),
              lastRunAfter,
            };
          }),
        ).pipe(Effect.provide(app)),
      );

      expect(result.beforeCount).toBe(0);
      expect(result.lastRunBefore).toBeNull();
      expect(result.afterCount).toBe(1);
      expect(result.lastRunAfter).toBe("2026-12-03T11:00:35.000Z");
    } finally {
      dbFixture.cleanup();
      dbFactory.cleanup();
    }
  }, 60_000);
});
