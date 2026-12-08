import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { layer as sqliteLayer } from "@arbor/persistence-sqlite";
import { matchesHookPattern } from "@arbor/tool-runtime";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import { makeExternalServiceSettings } from "../src/settings/external-service-settings.js";
import { makeStaticAuthenticator } from "../src/transport/auth.js";
import { makeTransportCore } from "../src/transport/core.js";
import { statusForCategory } from "../src/transport/errors.js";
import { makeHttpShell } from "../src/transport/http.js";
import { startWebTransport } from "../src/transport/server.js";
import { queryGlobalSearch } from "../src/transport/v1-global-search.js";
import { readWorkspaceFileForViewer } from "../src/transport/v1-workspace-files-io.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

describe("Round 3 transport, SQL, and safety regression suite", () => {
  let factory: CurrentSchemaTestDatabaseFactory;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: "arbor-round3-sql-",
    });
  }, 120_000);

  afterAll(() => {
    factory?.cleanup();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("queries real SQLite columns in streamConversationProgress and queryGlobalSearch", async () => {
    const dbFixture = factory.create();
    try {
      const db = new DatabaseSync(dbFixture.databaseFilename);
      try {
        db.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
        db.prepare(
          `INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at)
           VALUES ('prj_r3', 'Round3 Project', 'ws_r3_root', '{}', 0, '{}', 'local', 'Open', 0, 't', 't')`,
        ).run();
        db.prepare(
          `INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at)
           VALUES ('ws_r3_root', 'prj_r3', NULL, 'Root', '{}', 0, '{}', 0, '{}', 'ses_r3', NULL, '{}', 0, 0, 'Active', 't', 't')`,
        ).run();
        db.prepare(
          `INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at)
           VALUES ('ses_r3', 'WorkspacePrimary', 'ws_r3_root', NULL, 0, 't')`,
        ).run();
        db.prepare(
          `INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id, episode_kind, episode_ref, episode_revision, parent_execution_id, mission, session_id, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at)
           VALUES ('exe_r3_done', 'prj_r3', 'execution_bound', 'ws_r3_root', NULL, NULL, NULL, NULL, 'done', 'ses_r3', 't', NULL, NULL, NULL, NULL),
                  ('exe_r3_cancel', 'prj_r3', 'execution_bound', 'ws_r3_root', NULL, NULL, NULL, NULL, 'cancel', 'ses_r3', 't', NULL, NULL, NULL, NULL)`,
        ).run();
        db.prepare(
          `INSERT INTO human_messages (message_id, project_id, root_workspace_id, human_principal, body_ref, command_id, fingerprint, state, created_at, response_body)
           VALUES ('msg_r3_ans', 'prj_r3', 'ws_r3_root', 'user:local', 'blob:sha256:aaa', 'cmd_r3_1', 'fp_1', 'Answered', '2026-12-08T00:00:00Z', 'Round3 search hit body'),
                  ('msg_r3_cancel', 'prj_r3', 'ws_r3_root', 'user:local', 'blob:sha256:bbb', 'cmd_r3_2', 'fp_2', 'Declined', '2026-12-08T00:01:00Z', 'Cancelled message')`,
        ).run();
        db.prepare(
          `INSERT INTO conversation_response_jobs (message_id, project_id, root_workspace_id, state, active_execution_id, next_attempt_no, policy_version, response_execution_id, revision, created_at, updated_at)
           VALUES ('msg_r3_ans', 'prj_r3', 'ws_r3_root', 'Answered', NULL, 0, 'v1', 'exe_r3_done', 1, 't', 't'),
                  ('msg_r3_cancel', 'prj_r3', 'ws_r3_root', 'Cancelled', 'exe_r3_cancel', 0, 'v1', NULL, 1, 't', 't')`,
        ).run();
        db.exec("COMMIT");
      } finally {
        db.close();
      }

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            const searchHits = yield* Effect.promise(() =>
              queryGlobalSearch(sql, "Round3 search hit", {
                projectId: "prj_r3",
              }),
            );
            expect(
              searchHits.hits.some(
                (h) =>
                  h.kind === "message" &&
                  h.id === "msg_r3_ans" &&
                  h.workspaceId === "ws_r3_root",
              ),
            ).toBe(true);

            const core = makeTransportCore({
              views: {
                query: () =>
                  Effect.succeed({
                    data: { nodes: [] },
                    watermark: 1,
                    freshness: "Fresh" as const,
                  }),
              } as never,
              authenticator: makeStaticAuthenticator({
                "tok-local": "user:local" as never,
              }),
              submission: { submit: () => Effect.void } as never,
            });
            const handle = yield* Effect.promise(() =>
              startWebTransport({
                http: makeHttpShell(core),
                webSocket: makeWebSocketShell(core),
                authenticator: makeStaticAuthenticator({
                  "tok-local": "user:local" as never,
                }),
                authenticatorConfigured: true,
                host: "127.0.0.1",
                port: 0,
                databaseFile: dbFixture.databaseFilename,
                sql,
                projectDirectory: { list: () => Effect.succeed([]) },
              }),
            );
            try {
              const base = `http://127.0.0.1:${handle.port}`;
              const settledRes = yield* Effect.promise(() =>
                fetch(`${base}/conversation-progress/msg_r3_ans`, {
                  headers: { authorization: "Bearer tok-local" },
                }),
              );
              expect(settledRes.status).toBe(200);
              const settledText = yield* Effect.promise(() =>
                settledRes.text(),
              );
              expect(settledText).toContain('"type":"settled"');
              expect(settledText).toContain('"executionId":"exe_r3_done"');

              const cancelledRes = yield* Effect.promise(() =>
                fetch(`${base}/conversation-progress/msg_r3_cancel`, {
                  headers: { authorization: "Bearer tok-local" },
                }),
              );
              expect(cancelledRes.status).toBe(200);
              const cancelledText = yield* Effect.promise(() =>
                cancelledRes.text(),
              );
              expect(cancelledText).toContain('"type":"interrupted"');
              expect(cancelledText).toContain('"executionId":"exe_r3_cancel"');
            } finally {
              yield* Effect.promise(() => handle.close());
            }
          }).pipe(
            Effect.provide(
              sqliteLayer({ filename: dbFixture.databaseFilename }),
            ),
          ),
        ),
      );
    } finally {
      dbFixture.cleanup();
    }
  }, 60_000);

  it("caps readWorkspaceFileForViewer reads and persists model label + lastCheckStatus", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arbor-r3-files-"));
    tempDirs.push(dir);
    const wsRoot = join(dir, "ws");
    mkdirSync(wsRoot, { recursive: true });
    const bigSize = 600 * 1024;
    writeFileSync(join(wsRoot, "big.txt"), "A".repeat(bigSize), "utf8");

    const viewed = readWorkspaceFileForViewer("ws_1", wsRoot, "big.txt");
    expect(viewed).not.toBeNull();
    expect(viewed?.truncated).toBe(true);
    expect(viewed?.byteSize).toBe(bigSize);
    expect(Buffer.byteLength(viewed?.content ?? "", "utf8")).toBe(512 * 1024);

    const settings = makeExternalServiceSettings({
      configPath: join(dir, "config.json"),
      probeConnection: async () => ({
        ok: true,
        qualificationBadge: "Verified",
        bindingFingerprint: "fp_1",
        checkedAt: "2026-12-08T00:00:00Z",
      }),
    });
    const core = makeTransportCore({
      views: { query: () => Effect.void } as never,
      authenticator: makeStaticAuthenticator({
        "tok-local": "user:local" as never,
      }),
      submission: { submit: () => Effect.void } as never,
    });
    const handle = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator: makeStaticAuthenticator({
        "tok-local": "user:local" as never,
      }),
      authenticatorConfigured: true,
      host: "127.0.0.1",
      port: 0,
      databaseFile: join(dir, "arbor.db"),
      sql: {} as SqlClient,
      projectDirectory: { list: () => Effect.succeed([]) },
      externalServiceSettings: settings,
    });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const upsert = await fetch(`${base}/host-config/models`, {
        method: "POST",
        headers: {
          authorization: "Bearer tok-local",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "upsert",
          label: "Work Primary",
          protocol: "openai-responses",
          endpoint: "http://127.0.0.1:11434/v1",
          model: "gpt-5",
          setAsDefault: true,
        }),
      });
      expect(upsert.status).toBe(200);
      const listBefore = (await (
        await fetch(`${base}/host-config/models`, {
          headers: { authorization: "Bearer tok-local" },
        })
      ).json()) as {
        body: {
          deployments: Array<{
            deploymentId: string;
            label: string | null;
            lastCheckStatus: string;
          }>;
        };
      };
      expect(listBefore.body.deployments[0]?.label).toBe("Work Primary");
      expect(listBefore.body.deployments[0]?.lastCheckStatus).toBe("untested");

      const depId = listBefore.body.deployments[0]?.deploymentId ?? "";
      const checkRes = await fetch(`${base}/host-config/models`, {
        method: "POST",
        headers: {
          authorization: "Bearer tok-local",
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "check", deploymentId: depId }),
      });
      expect(checkRes.status).toBe(200);

      const listAfter = (await (
        await fetch(`${base}/host-config/models`, {
          headers: { authorization: "Bearer tok-local" },
        })
      ).json()) as {
        body: {
          deployments: Array<{
            label: string | null;
            lastCheckStatus: string;
          }>;
        };
      };
      expect(listAfter.body.deployments[0]?.label).toBe("Work Primary");
      expect(listAfter.body.deployments[0]?.lastCheckStatus).toBe("ok");
    } finally {
      await handle.close();
    }
  });

  it("avoids ReDoS in matchesHookPattern and maps internal-error to HTTP 500", () => {
    expect(statusForCategory("internal-error")).toBe(500);
    const start = Date.now();
    const matched = matchesHookPattern("*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b", {
      workspaceId: "ws_1",
      event: "PreToolUse",
      toolName: `${"a".repeat(200)}c`,
    });
    expect(matched).toBe(false);
    expect(Date.now() - start).toBeLessThan(100);
    expect(
      matchesHookPattern("edit*foo", {
        workspaceId: "ws_1",
        event: "PostToolUse",
        toolName: "edit",
        targetPath: "src/foo.ts",
      }),
    ).toBe(true);
  });
});
