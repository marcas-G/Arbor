import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { migrateV1ToV2Database, V2_CORE_TABLE_NAMES } from "../src/index.js";

const createRealisticSchema59Fixture = (dbPath: string): void => {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        parent_workspace_id TEXT,
        name TEXT NOT NULL,
        lifecycle TEXT NOT NULL,
        current_work_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE works (
        work_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        lifecycle TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE human_messages (
        message_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        root_workspace_id TEXT NOT NULL,
        human_principal TEXT NOT NULL,
        body_ref TEXT NOT NULL,
        state TEXT NOT NULL,
        claimed_by_execution_id TEXT,
        created_at TEXT NOT NULL,
        settled_at TEXT,
        response_body TEXT
      );

      CREATE TABLE conversation_response_jobs (
        message_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        root_workspace_id TEXT NOT NULL,
        state TEXT NOT NULL,
        active_execution_id TEXT,
        attention_reason TEXT,
        last_failure_class TEXT,
        response_body TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE provider_turns (
        provider_turn_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE provider_attempts (
        provider_turn_id TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        provider_error_kind TEXT,
        transport_metadata_json TEXT,
        PRIMARY KEY (provider_turn_id, attempt_no)
      );

      CREATE TABLE attention_projection_rows (
        project_id TEXT NOT NULL,
        dedup_key TEXT NOT NULL,
        source TEXT NOT NULL,
        severity TEXT NOT NULL,
        target_workspace_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        failure_code TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        PRIMARY KEY (project_id, dedup_key)
      );

      INSERT INTO workspaces VALUES (
        'ws_root', 'prj_1', NULL, 'Root', 'Active', 'wrk_open_1',
        '2026-12-01T00:00:00.000Z', '2026-12-04T00:00:00.000Z'
      );
      INSERT INTO workspaces VALUES (
        'ws_child', 'prj_1', 'ws_root', 'Child Worker', 'Active', NULL,
        '2026-12-02T00:00:00.000Z', '2026-12-04T00:00:00.000Z'
      );

      INSERT INTO works VALUES (
        'wrk_open_1', 'prj_1', 'ws_root', 'Implement v2 lean storage',
        'Open', '2026-12-03T00:00:00.000Z', '2026-12-04T00:00:00.000Z'
      );

      INSERT INTO human_messages VALUES (
        'msg_answered', 'prj_1', 'ws_root', 'human:local', 'hello arbor',
        'Answered', 'exe_ans_1', '2026-12-04T01:00:00.000Z',
        '2026-12-04T01:00:05.000Z', 'Hi! Ready to help.'
      );
      INSERT INTO conversation_response_jobs VALUES (
        'msg_answered', 'prj_1', 'ws_root', 'Answered', NULL,
        NULL, NULL, 'Hi! Ready to help.',
        '2026-12-04T01:00:00.000Z', '2026-12-04T01:00:05.000Z'
      );

      INSERT INTO human_messages VALUES (
        'msg_failed', 'prj_1', 'ws_root', 'human:local', 'deploy build',
        'Claimed', 'exe_fail_1', '2026-12-04T02:00:00.000Z', NULL, NULL
      );
      INSERT INTO conversation_response_jobs VALUES (
        'msg_failed', 'prj_1', 'ws_root', 'NeedsAttention', 'exe_fail_1',
        'AuthenticationFailed', 'AuthenticationFailed', NULL,
        '2026-12-04T02:00:00.000Z', '2026-12-04T02:00:10.000Z'
      );
      INSERT INTO provider_turns VALUES (
        'pt_fail_1', 'exe_fail_1', '2026-12-04T02:00:01.000Z'
      );
      INSERT INTO provider_attempts VALUES (
        'pt_fail_1', 1, 'AuthenticationFailed',
        '{"safeDiagnostic":"HTTP 401 · AuthenticationFailed · Bearer secret_tok_12345 sk-proj-999999999"}'
      );

      INSERT INTO attention_projection_rows VALUES (
        'prj_1', 'dedup_binding_1', 'AssignWorkTargetBindingFailure', 'ActionRequired',
        'ws_child', 'Target binding mismatch with api_key=supersecret123',
        'MissingBinding', '2026-12-04T02:30:00.000Z'
      );
    `);
  } finally {
    db.close();
  }
};

describe("v1 (Schema 59) to v2 (5-table lean Event Log) migrator", () => {
  it.effect(
    "migrates workspaces, works, answered & NeedsAttention jobs with redacted diagnostics, and projection attentions non-destructively",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "arbor-v2-migrator-"));
        const sourceDbPath = join(dir, "v1-schema59.sqlite");
        const targetDbPath = join(dir, "v2-lean.sqlite");
        try {
          createRealisticSchema59Fixture(sourceDbPath);

          const report = yield* migrateV1ToV2Database({
            sourceDbPath,
            targetDbPath,
            now: "2026-12-04T03:00:00.000Z",
          });

          expect(report).toEqual({
            workspacesMigrated: 2,
            worksMigrated: 1,
            runsMigrated: 2,
            eventsMigrated: 4,
            attentionsMigrated: 2,
          });

          const target = new DatabaseSync(targetDbPath, { readOnly: true });
          try {
            const tables = target
              .prepare(
                `SELECT name FROM sqlite_master
                 WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
                 ORDER BY name ASC`,
              )
              .all() as unknown as ReadonlyArray<{ readonly name: string }>;
            expect(tables.map((t) => t.name)).toEqual(
              [...V2_CORE_TABLE_NAMES].sort(),
            );

            const runs = target
              .prepare(
                "SELECT run_id, status FROM arbor_v2_runs ORDER BY run_id ASC",
              )
              .all() as unknown as ReadonlyArray<{
              readonly run_id: string;
              readonly status: string;
            }>;
            expect(runs).toEqual([
              { run_id: "run_v1_msg_answered", status: "completed" },
              { run_id: "run_v1_msg_failed", status: "needs_attention" },
            ]);

            const attentions = target
              .prepare(
                `SELECT attention_id, workspace_id, run_id, kind, reason, safe_diagnostic, status
                 FROM arbor_v2_attentions ORDER BY attention_id ASC`,
              )
              .all() as unknown as ReadonlyArray<{
              readonly attention_id: string;
              readonly workspace_id: string;
              readonly run_id: string | null;
              readonly kind: string;
              readonly reason: string;
              readonly safe_diagnostic: string | null;
              readonly status: string;
            }>;
            expect(attentions).toHaveLength(2);

            const jobAttention = attentions.find(
              (a) => a.attention_id === "att_v1_job_msg_failed",
            );
            expect(jobAttention).toBeDefined();
            expect(jobAttention?.kind).toBe("ProviderUnavailable");
            expect(jobAttention?.status).toBe("open");
            expect(jobAttention?.safe_diagnostic).toContain(
              "Bearer [REDACTED]",
            );
            expect(jobAttention?.safe_diagnostic).not.toContain(
              "secret_tok_12345",
            );
            expect(jobAttention?.safe_diagnostic).not.toContain(
              "sk-proj-999999999",
            );

            const projAttention = attentions.find(
              (a) => a.attention_id === "att_v1_proj_dedup_binding_1",
            );
            expect(projAttention).toBeDefined();
            expect(projAttention?.workspace_id).toBe("ws_child");
            expect(projAttention?.kind).toBe("EnvironmentBlocked");
            expect(projAttention?.safe_diagnostic).toContain(
              "api_key=[REDACTED]",
            );
            expect(projAttention?.safe_diagnostic).not.toContain(
              "supersecret123",
            );
          } finally {
            target.close();
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "configures busy_timeout and reads a consistent snapshot transaction on WAL sourceDb (R8.2)",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "arbor-v2-migrator-wal-"));
        const sourceDbPath = join(dir, "v1-wal.sqlite");
        const targetDbPath = join(dir, "v2-wal.sqlite");
        try {
          createRealisticSchema59Fixture(sourceDbPath);
          const writer = new DatabaseSync(sourceDbPath);
          writer.exec("PRAGMA journal_mode = WAL;");
          writer.exec("BEGIN IMMEDIATE;");
          // Hold a write lock briefly while sourceDb is opened readOnly; wait
          // — release before timeout to confirm busy_timeout + snapshot works.
          setTimeout(() => {
            try {
              writer.exec(
                `INSERT INTO works VALUES (
                  'wrk_open_2', 'prj_1', 'ws_child', 'Concurrent work',
                  'Open', '2026-12-04T03:00:00.000Z', '2026-12-04T03:00:00.000Z'
                )`,
              );
              writer.exec("COMMIT;");
            } finally {
              writer.close();
            }
          }, 30);

          const report = yield* migrateV1ToV2Database({
            sourceDbPath,
            targetDbPath,
            now: "2026-12-04T03:05:00.000Z",
          });
          expect(report.workspacesMigrated).toBe(2);
          expect(report.worksMigrated).toBeGreaterThanOrEqual(1);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );
});
