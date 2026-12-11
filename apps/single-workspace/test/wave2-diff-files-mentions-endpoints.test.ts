import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectDirectoryItem } from "@arbor/api-contracts";
import {
  Principal,
  ProjectId,
  parse,
  Revision,
  WorkspaceId,
} from "@arbor/domain";
import { layer as sqliteLayer } from "@arbor/persistence-sqlite";
import { Effect, ManagedRuntime } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import {
  DEFAULT_FOREGROUND_TERMINAL_TIMEOUT_MS,
  makeWorkspaceBackgroundProcessManager,
} from "../src/runtime/background-process-manager.js";
import { makeDaemonWorkspaceDiffProvider } from "../src/runtime/work-diff-provider.js";
import { makeStaticAuthenticator } from "../src/transport/auth.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import type { InvalidationFrame } from "../src/transport/invalidation.js";
import {
  startWebTransport,
  type WebTransportHandle,
} from "../src/transport/server.js";
import {
  collectWorkspaceArchiveFiles,
  readWorkspaceFileForViewer,
} from "../src/transport/v1-workspace-files-io.js";
import { collectWorkspaceMentionCandidates } from "../src/transport/v1-workspace-mentions.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000a251");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000a252");
const RETIRED_WS = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-00000000a253",
);
const WORK_ID = "wrk_01950000-0000-7000-8000-00000000a254";
const EXEC_ID = "exe_01950000-0000-7000-8000-00000000a255";
const SESSION_ID = "ses_01950000-0000-7000-8000-00000000a256";
const BLOCKER_ID = "f".repeat(64);

const tempDirs: string[] = [];
const handles: WebTransportHandle[] = [];
let dbFactory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;
const activeFixtures: Array<{ readonly cleanup: () => void }> = [];

beforeAll(async () => {
  dbFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".arbor-wave2-http-",
  });
}, 120_000);

const makeTempDir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
};

const makeTempDb = (): string => {
  if (dbFactory === undefined) {
    throw new Error("Schema factory is not initialized");
  }
  const fixture = dbFactory.create();
  activeFixtures.push(fixture);
  return fixture.databaseFilename;
};

const git = (cwd: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();

afterEach(async () => {
  for (const h of handles.splice(0)) {
    await h.close();
  }
  for (const fixture of activeFixtures.splice(0)) {
    fixture.cleanup();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  dbFactory?.cleanup();
  dbFactory = undefined;
});

describe("Wave 2 diff filtering, mentions hygiene, file safety, terminal timeout, project enrichment & blocker dismiss", () => {
  it("excludes noisy local/test/build dirs and bounds untracked file scans & reads in workspace diff", async () => {
    const repoDir = makeTempDir("arbor-wave2-diff-");
    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.email", "test@arbor.dev"]);
    git(repoDir, ["config", "user.name", "Arbor Test"]);
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src/index.ts"), "export const a = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    // Modify tracked file
    writeFileSync(join(repoDir, "src/index.ts"), "export const a = 2;\n");

    // Seed every noisy directory that must be excluded
    const noisyDirs = [
      ".arbor",
      ".arbor-data",
      ".dev-data",
      ".ci-tmp",
      ".test-results",
      ".functional-test-results",
      ".tooling",
      "corepack",
      "pnpm-home",
      "pnpm-store",
      "node_modules",
      "dist",
      ".next",
      ".turbo",
      "coverage",
    ];
    for (const dirName of noisyDirs) {
      mkdirSync(join(repoDir, dirName), { recursive: true });
      writeFileSync(join(repoDir, dirName, "junk.txt"), "ignore me\n");
    }

    // Seed 120 untracked files + 1 oversized untracked file to test bounding
    mkdirSync(join(repoDir, "extra"), { recursive: true });
    for (let i = 0; i < 120; i += 1) {
      writeFileSync(
        join(repoDir, "extra", `file-${String(i).padStart(3, "0")}.txt`),
        `line ${i}\n`,
      );
    }
    writeFileSync(join(repoDir, "extra", "big.txt"), "x".repeat(256 * 1024));

    const fakeSql = {
      unsafe: () =>
        Effect.succeed([
          {
            workspace_id: ROOT_WS,
            project_id: PROJECT_ID,
            revision: 3,
            resource_boundary: JSON.stringify({
              isolationRoot: {
                _tag: "ProjectRootDirect",
                hostRealPath: repoDir,
              },
              addresses: [{ _tag: "FileTree", path: repoDir }],
            }),
            root_resource_boundary: null,
          },
        ]),
    } as unknown as SqlClient;

    const provider = makeDaemonWorkspaceDiffProvider(fakeSql);
    const diff = await provider(ROOT_WS);
    expect(diff).not.toBeNull();
    const paths = (diff?.files ?? []).map((f) => f.path);

    // Tracked modification is NEVER dropped
    expect(paths).toContain("src/index.ts");
    // No noisy directory leaks into diff
    for (const dirName of noisyDirs) {
      expect(paths.some((p) => p.startsWith(`${dirName}/`))).toBe(false);
    }
    // Untracked files are bounded and marked truncated
    expect(diff?.truncated).toBe(true);
    expect(paths.length).toBeLessThanOrEqual(101);
  });

  it("raises default foreground terminal timeout to 120_000ms", async () => {
    expect(DEFAULT_FOREGROUND_TERMINAL_TIMEOUT_MS).toBe(120_000);
    const manager = makeWorkspaceBackgroundProcessManager();
    let observedTimeout: number | undefined;
    const result = await manager.runCommand({
      workspaceId: ROOT_WS,
      command: "echo ok",
      runner: (req) => {
        observedTimeout = req.requestedTimeoutMs;
        return Effect.succeed({
          _tag: "Completed" as const,
          exitCode: 0,
          stdout: "ok\n",
          stderr: "",
          truncated: false,
          timedOut: false,
        });
      },
    });
    expect(result.exitCode).toBe(0);
    expect(observedTimeout).toBe(120_000);
  });

  it("filters noisy dirs and dot-entries in workspace mentions unless query explicitly starts with '.'", () => {
    const root = makeTempDir("arbor-wave2-mentions-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src/app.ts"), "export {};\n");
    writeFileSync(join(root, ".env.example"), "FOO=bar\n");
    mkdirSync(join(root, ".github"), { recursive: true });
    writeFileSync(join(root, ".github/ci.yml"), "name: CI\n");

    for (const noisy of [
      ".arbor",
      ".arbor-tmp",
      ".dev-data",
      ".ci-tmp",
      ".test-results",
      ".functional-test-results",
      ".tooling",
      "corepack",
      "pnpm-home",
      "pnpm-store",
    ]) {
      mkdirSync(join(root, noisy), { recursive: true });
      writeFileSync(join(root, noisy, "secret.txt"), "noise\n");
    }

    const defaultPaths = collectWorkspaceMentionCandidates(root, "")
      .map((c) => c.path)
      .filter((p): p is string => p !== undefined);
    expect(defaultPaths).toContain("src/app.ts");
    expect(defaultPaths).not.toContain(".env.example");
    expect(defaultPaths).not.toContain(".github");
    expect(defaultPaths.some((p) => p.includes(".arbor"))).toBe(false);
    expect(defaultPaths.some((p) => p.includes("pnpm-store"))).toBe(false);
    expect(defaultPaths.some((p) => p.includes("corepack"))).toBe(false);

    // Explicit dot query reveals normal dot-entries but STILL blocks .arbor* & noisy dirs
    const dotPaths = collectWorkspaceMentionCandidates(root, ".")
      .map((c) => c.path)
      .filter((p): p is string => p !== undefined);
    expect(dotPaths).toContain(".env.example");
    expect(dotPaths).toContain(".github");
    expect(dotPaths.some((p) => p.includes(".arbor"))).toBe(false);
    expect(dotPaths.some((p) => p.includes(".dev-data"))).toBe(false);
    expect(dotPaths.some((p) => p.includes(".ci-tmp"))).toBe(false);
  });

  it("sniffs binary files by NUL byte and extension in readWorkspaceFileForViewer and tracks archive truncation metadata", () => {
    const root = makeTempDir("arbor-wave2-files-");
    writeFileSync(join(root, "plain.txt"), "hello utf8\n");
    writeFileSync(
      join(root, "mystery.dat"),
      Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44]),
    );
    writeFileSync(join(root, "archive.zip"), "PK\x03\x04not-utf8");
    writeFileSync(join(root, "module.wasm"), "wasm-stub");
    writeFileSync(join(root, "local.sqlite"), "SQLite format 3");

    expect(
      readWorkspaceFileForViewer(ROOT_WS, root, "plain.txt")?.encoding,
    ).toBe("utf8");
    expect(
      readWorkspaceFileForViewer(ROOT_WS, root, "mystery.dat")?.encoding,
    ).toBe("base64");
    expect(
      readWorkspaceFileForViewer(ROOT_WS, root, "archive.zip")?.encoding,
    ).toBe("base64");
    expect(
      readWorkspaceFileForViewer(ROOT_WS, root, "module.wasm")?.encoding,
    ).toBe("base64");
    expect(
      readWorkspaceFileForViewer(ROOT_WS, root, "local.sqlite")?.encoding,
    ).toBe("base64");

    const small = collectWorkspaceArchiveFiles(root, root, { maxFiles: 10 });
    expect(small.truncated).toBe(false);
    expect(small.includedFiles).toBe(5);

    const capped = collectWorkspaceArchiveFiles(root, root, { maxFiles: 2 });
    expect(capped.truncated).toBe(true);
    expect(capped.includedFiles).toBe(2);
  });

  it("enforces retired-workspace 409 + POSIX mode preservation on files/write, archive headers, project enrichment, and blocker dismissal", async () => {
    const dir = makeTempDir("arbor-wave2-http-");
    const dbPath = makeTempDb();
    const repoDir = join(dir, "repo");
    const retiredDir = join(dir, "retired-repo");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(retiredDir, { recursive: true });

    const scriptPath = join(repoDir, "run.sh");
    writeFileSync(scriptPath, "#!/bin/sh\necho old\n");
    chmodSync(scriptPath, 0o755);

    // Seed real Schema 59 SQLite DB and keep SqlClient alive for the HTTP server
    const now = "2026-12-11T12:00:00.000Z";
    const eventAt = "2026-12-11T12:15:00.000Z";
    const runtime = ManagedRuntime.make(sqliteLayer({ filename: dbPath }));
    let handle: WebTransportHandle | undefined;
    try {
      const sqlClient = await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* sql.unsafe("PRAGMA foreign_keys = OFF");
          yield* sql.unsafe(
            `INSERT INTO projects (
               project_id, name, root_workspace_id, project_policy,
               project_policy_revision, default_configuration, environment_ref,
               lifecycle, revision, created_at, updated_at
             ) VALUES (?, 'Enriched Project', ?, '{}', 0, '{}', 'env:local', 'Open', 1, ?, ?)`,
            [PROJECT_ID, ROOT_WS, now, now],
          );
          yield* sql.unsafe(
            `INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at)
             VALUES (?, 'WorkspacePrimary', ?, NULL, 0, ?)`,
            [SESSION_ID, ROOT_WS, now],
          );
          yield* sql.unsafe(
            `INSERT INTO workspaces (
               workspace_id, project_id, parent_workspace_id, name,
               responsibility_definition, responsibility_revision,
               resource_boundary, resource_boundary_revision,
               agent_binding, primary_session_id, current_work_id,
               workspace_policy, workspace_policy_revision, revision, lifecycle,
               created_at, updated_at
             ) VALUES
               (?, ?, NULL, 'Active Root', '{"purpose":"root"}', 1, ?, 1, '{"_tag":"Default"}', ?, NULL, '{}', 0, 1, 'Active', ?, ?),
               (?, ?, ?, 'Retired Child', '{"purpose":"old"}', 1, ?, 1, '{"_tag":"Default"}', ?, NULL, '{}', 0, 1, 'Retired', ?, ?)`,
            [
              ROOT_WS,
              PROJECT_ID,
              JSON.stringify({
                addresses: [{ _tag: "FileTree", path: repoDir }],
              }),
              SESSION_ID,
              now,
              now,
              RETIRED_WS,
              PROJECT_ID,
              ROOT_WS,
              JSON.stringify({
                addresses: [{ _tag: "FileTree", path: retiredDir }],
              }),
              SESSION_ID,
              now,
              now,
            ],
          );
          yield* sql.unsafe(
            `INSERT INTO domain_events (
               event_id, project_id, sequence, event_type, event_version,
               occurred_at, aggregate_ref, actor, payload_json
             ) VALUES ('evt_1', ?, 1, 'ProjectCreated', 1, ?, ?, 'user:local', '{}')`,
            [PROJECT_ID, eventAt, PROJECT_ID],
          );
          yield* sql.unsafe(
            `INSERT INTO works (
               work_id, project_id, workspace_id, objective, why, constraints,
               completion_expectation, verification_mission, provenance,
               lifecycle, revision, created_at, updated_at
             ) VALUES (?, ?, ?, 'Obj', 'Why', '[]', 'Done', '{}', '{}', 'Open', 1, ?, ?)`,
            [WORK_ID, PROJECT_ID, ROOT_WS, now, now],
          );
          yield* sql.unsafe(
            `INSERT INTO executions (
               execution_id, project_id, binding_kind, workspace_id,
               episode_kind, episode_ref, episode_revision,
               parent_execution_id, mission, session_id, admitted_at
             ) VALUES (?, ?, 'workspace', ?, 'WorkEpisode', ?, 1, NULL, NULL, ?, ?)`,
            [EXEC_ID, PROJECT_ID, ROOT_WS, WORK_ID, SESSION_ID, now],
          );
          yield* sql.unsafe(
            `INSERT INTO work_blockers (
               blocker_id, project_id, workspace_id, work_id, target_work_revision,
               failure_fingerprint, state, open_cycle_id, latest_request_ref,
               failed_action_refs_json, revision
             ) VALUES (?, ?, ?, ?, 1, ?, 'Open', ?, 'Blocked on resource', '[{"actionIndex":0}]', 0)`,
            [BLOCKER_ID, PROJECT_ID, ROOT_WS, WORK_ID, BLOCKER_ID, EXEC_ID],
          );
          yield* sql.unsafe(
            `INSERT INTO inbox_entries (
               workspace_id, entry_key, kind, summary, correlation_id,
               admitted_at, consumed_at, revision, updated_at
             ) VALUES (?, 'gov:fpr_1:1', 'Governance', 'Pending approval', NULL, ?, NULL, 1, ?)`,
            [ROOT_WS, now, now],
          );
          yield* sql.unsafe("PRAGMA foreign_keys = ON");
          return sql;
        }),
      );

      const authenticator = makeStaticAuthenticator({
        "secret-token": parse(Principal)("user:local"),
      });
      const core = makeTransportCore({
        views: {
          query: () =>
            Effect.succeed({ value: {}, watermark: 1, lag: 0 } as never),
        } as never,
        authenticator,
        submission: {
          submit: () =>
            Effect.succeed({ ok: true, status: 200, body: {} } as never),
        } as never,
      });
      handle = await startWebTransport({
        http: makeHttpShell(core),
        webSocket: makeWebSocketShell(core),
        authenticator,
        authenticatorConfigured: true,
        sql: sqlClient,
        projectDirectory: {
          list: () =>
            Effect.succeed([
              {
                projectId: PROJECT_ID,
                name: "Enriched Project",
                lifecycle: "Open" as const,
                rootWorkspaceId: ROOT_WS,
                revision: parse(Revision)(1),
                updatedAt: now,
                resourceSource: { _tag: "ConversationOnly" as const },
              },
            ]),
        },
        port: 0,
        host: "127.0.0.1",
        pollIntervalMs: 60_000,
      });
      handles.push(handle);

      const base = `http://127.0.0.1:${handle.port}`;
      const authHeaders = { Authorization: "Bearer secret-token" };

      // 1. handleFilesWrite preserves +x (0o755) on existing executable script
      const writeOk = await fetch(
        `${base}/api/v1/workspaces/${ROOT_WS}/files/write`,
        {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({
            path: "run.sh",
            content: "#!/bin/sh\necho updated\n",
          }),
        },
      );
      expect(writeOk.status).toBe(200);
      if (process.platform !== "win32") {
        expect(statSync(scriptPath).mode & 0o777).toBe(0o755);
      }

      // 2. handleFilesWrite rejects Retired workspace with 409 workspace/not-active
      const writeRetired = await fetch(
        `${base}/api/v1/workspaces/${RETIRED_WS}/files/write`,
        {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ path: "notes.txt", content: "blocked" }),
        },
      );
      expect(writeRetired.status).toBe(409);
      const retiredJson = (await writeRetired.json()) as {
        readonly problem?: { readonly code?: string };
      };
      expect(retiredJson.problem?.code).toBe("workspace/not-active");

      // 3. handleFilesArchive exposes X-Arbor-Archive-Truncated & X-Arbor-Archive-Included-Files
      const archiveRes = await fetch(
        `${base}/api/v1/workspaces/${ROOT_WS}/files/archive`,
        { headers: authHeaders },
      );
      expect(archiveRes.status).toBe(200);
      expect(archiveRes.headers.get("x-arbor-archive-truncated")).toBe("false");
      expect(archiveRes.headers.get("x-arbor-archive-included-files")).toBe(
        "1",
      );

      // 4. Project Directory Enrichment on BOTH /projects and /api/v1/projects
      for (const url of [`${base}/projects`, `${base}/api/v1/projects`]) {
        const projRes = await fetch(url, { headers: authHeaders });
        expect(projRes.status).toBe(200);
        const projBody = (await projRes.json()) as {
          readonly ok: boolean;
          readonly body: {
            readonly projects: ReadonlyArray<ProjectDirectoryItem>;
          };
        };
        expect(projBody.ok).toBe(true);
        expect(projBody.body.projects).toHaveLength(1);
        expect(projBody.body.projects[0]?.lastActivityAt).toBe(eventAt);
        expect(projBody.body.projects[0]?.activeWorkspaceCount).toBe(1);
        // 1 open work_blocker + 1 unconsumed Governance inbox entry = 2
        expect(projBody.body.projects[0]?.pendingAttentionCount).toBe(2);
      }

      // 5. Blocker dismissal endpoint: auth check, validation, DB update, live invalidation, idempotency
      const unauthDismiss = await fetch(
        `${base}/api/v1/workspaces/${ROOT_WS}/blockers/${BLOCKER_ID}/dismiss`,
        { method: "POST" },
      );
      expect(unauthDismiss.status).toBe(401);

      const invalidDismiss = await fetch(
        `${base}/api/v1/workspaces/not-a-ws/blockers/${BLOCKER_ID}/dismiss`,
        { method: "POST", headers: authHeaders },
      );
      expect(invalidDismiss.status).toBe(400);

      const invalidations: InvalidationFrame[] = [];
      const unsubscribe = handle.fanout.subscribe((frame) => {
        invalidations.push(frame);
      });
      const dismissRes = await fetch(
        `${base}/api/v1/workspaces/${ROOT_WS}/blockers/${BLOCKER_ID}/dismiss`,
        { method: "POST", headers: authHeaders },
      );
      unsubscribe();
      expect(dismissRes.status).toBe(200);
      const dismissJson = (await dismissRes.json()) as {
        readonly ok: boolean;
        readonly body: {
          readonly dismissed: boolean;
          readonly workspaceId: string;
          readonly blockerId: string;
        };
      };
      expect(dismissJson).toEqual({
        ok: true,
        status: 200,
        body: {
          dismissed: true,
          workspaceId: ROOT_WS,
          blockerId: BLOCKER_ID,
        },
      });
      expect(
        invalidations.some(
          (f) => f.view === "attention" && f.workspaceId === ROOT_WS,
        ),
      ).toBe(true);

      // Verify DB row moved to Resolved with revision incremented (Schema 59 CHECK compliant)
      const blockerRows = await Effect.runPromise(
        sqlClient.unsafe<{ readonly state: string; readonly revision: number }>(
          "SELECT state, revision FROM work_blockers WHERE blocker_id = ?",
          [BLOCKER_ID],
        ),
      );
      expect(blockerRows).toEqual([{ state: "Resolved", revision: 1 }]);

      // Verify pendingAttentionCount dropped from 2 -> 1 immediately
      const projAfter = await fetch(`${base}/api/v1/projects`, {
        headers: authHeaders,
      });
      const projAfterBody = (await projAfter.json()) as {
        readonly body: {
          readonly projects: ReadonlyArray<ProjectDirectoryItem>;
        };
      };
      expect(projAfterBody.body.projects[0]?.pendingAttentionCount).toBe(1);

      // Second dismissal is cleanly idempotent (dismissed: false)
      const dismissAgain = await fetch(
        `${base}/api/v1/workspaces/${ROOT_WS}/blockers/${BLOCKER_ID}/dismiss`,
        { method: "POST", headers: authHeaders },
      );
      expect(dismissAgain.status).toBe(200);
      expect((await dismissAgain.json()) as unknown).toEqual({
        ok: true,
        status: 200,
        body: {
          dismissed: false,
          workspaceId: ROOT_WS,
          blockerId: BLOCKER_ID,
        },
      });
    } finally {
      if (handle !== undefined) {
        const idx = handles.indexOf(handle);
        if (idx >= 0) handles.splice(idx, 1);
        await handle.close();
      }
      await runtime.dispose();
    }
  });
});
