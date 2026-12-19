import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { AttentionRow } from "@arbor/api-contracts";
import type { CommandGatewayService } from "@arbor/application";
import {
  Principal,
  ProjectId,
  parse,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { startNotificationWebhookDispatcher } from "../src/runtime/daemon-automation-runners.js";
import { makeWorkspaceCheckpointAndBridgeManager } from "../src/runtime/step-checkpoints.js";
import {
  commitWorkspaceChanges,
  createWorkspaceBranch,
  getGitHubPullRequestFeedback,
  getWorkspaceGitStatus,
  isValidGitBranchName,
  listGitHubPullRequests,
  parseGitHubRemote,
  pushWorkspaceBranch,
} from "../src/runtime/workspace-git-workflow.js";
import { makeNotificationSettingsStore } from "../src/settings/notification-settings.js";
import { LOCAL_PRINCIPAL } from "../src/transport/auth.js";
import type { TransportCore } from "../src/transport/core.js";
import { allowedMethodsForKnownV1Path } from "../src/transport/http-standards.js";
import type { V1TransportConfig } from "../src/transport/v1-transport-common.js";
import { handleWorkspaceCheckpointOrGitRoute } from "../src/transport/v1-workspace-git-pr-handlers.js";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

type RouteReq = Parameters<typeof handleWorkspaceCheckpointOrGitRoute>[0];
type RouteRes = Parameters<typeof handleWorkspaceCheckpointOrGitRoute>[1];

const createFakeReq = (
  method: string,
  url: string,
  body?: unknown,
): RouteReq => {
  const payload =
    body !== undefined ? [Buffer.from(JSON.stringify(body), "utf8")] : [];
  const stream = Readable.from(payload) as Readable & {
    method: string;
    url: string;
    headers: Record<string, string>;
    complete: boolean;
  };
  stream.method = method;
  stream.url = url;
  stream.headers =
    body !== undefined ? { "content-type": "application/json" } : {};
  stream.complete = true;
  return stream as unknown as RouteReq;
};

const createFakeRes = (): {
  readonly res: RouteRes;
  readonly getResult: () => {
    readonly status: number;
    readonly json: unknown;
  };
} => {
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    headersSent: false,
    setHeader: () => undefined,
    writeHead: (code: number) => {
      status = code;
      res.headersSent = true;
      return res;
    },
    end: (chunk?: string | Buffer) => {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    },
  };
  return {
    res: res as unknown as RouteRes,
    getResult: () => ({
      status,
      json:
        chunks.length > 0
          ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
          : null,
    }),
  };
};

const seedProjectAndWorkspace = (params: {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly projectName: string;
  readonly boundaryJson: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(
          "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [
            params.projectId,
            params.projectName,
            params.workspaceId,
            "{}",
            0,
            "{}",
            "local",
            "Open",
            0,
            "2026-12-19T00:00:00.000Z",
            "2026-12-19T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
          [
            params.sessionId,
            "WorkspacePrimary",
            params.workspaceId,
            0,
            "2026-12-19T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
          [
            params.workspaceId,
            params.projectId,
            "root",
            "{}",
            0,
            params.boundaryJson,
            0,
            "{}",
            params.sessionId,
            "{}",
            0,
            0,
            "Active",
            "2026-12-19T00:00:00.000Z",
            "2026-12-19T00:00:00.000Z",
          ],
        );
      }),
    );
  });

describe("Pillar 1A — Notification Webhook Dispatcher", () => {
  it("queries canonical attention view and concluded verifications, deduplicates, and retries transient errors", async () => {
    const dir = makeTempDir("arbor-webhook-");
    const dbFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-p1-webhook-",
    });
    cleanups.push(() => dbFactory.cleanup());
    const dbFixture = dbFactory.create();
    const dbFile = dbFixture.databaseFilename;
    const projectId = parse(ProjectId)(
      "prj_01930000-0000-7000-8000-000000000101",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01930000-0000-7000-8000-000000000102",
    );
    const sessionId = parse(SessionId)(
      "ses_01930000-0000-7000-8000-000000000103",
    );

    const store = makeNotificationSettingsStore(dir);
    store.update({
      browserNotificationsEnabled: false,
      tabBadgeEnabled: true,
      soundEnabled: false,
      webhookUrl: "https://hooks.example.test/arbor",
      webhookEvents: ["ActionRequired", "VerificationReady"],
    });

    const delivered: Array<Record<string, unknown>> = [];
    let failFirstAttempts = 1;
    const fakeFetch: typeof fetch = (async (_url, init) => {
      if (failFirstAttempts > 0) {
        failFirstAttempts -= 1;
        return new Response("temporary error", { status: 503 });
      }
      delivered.push(
        JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      );
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    let currentAttentionRows: AttentionRow[] = [];
    const fakeCore: Pick<TransportCore, "queryView"> = {
      queryView: () =>
        Effect.succeed({
          ok: true as const,
          status: 200,
          body: {
            value: {
              projectId,
              rows: currentAttentionRows,
            },
            watermark: 1,
            lag: 0,
          },
        } as never),
    };

    const layer = buildSingleWorkspaceLayer({
      databaseFile: dbFile,
      projectId,
      requireRealProvider: false,
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedProjectAndWorkspace({
            projectId,
            workspaceId,
            sessionId,
            projectName: "Webhook Test Project",
            boundaryJson: JSON.stringify({ addresses: [] }),
          });

          const dispatcher = startNotificationWebhookDispatcher(
            {
              dataDir: dir,
              sql,
              core: fakeCore as TransportCore,
              fetchImpl: fakeFetch,
            },
            { enableTimer: false, seedOnStart: true },
          );

          // First poll seeds existing state without sending.
          yield* Effect.promise(() => dispatcher.pollNow());
          expect(delivered).toHaveLength(0);

          // New ActionRequired row: first attempt fails 503, second succeeds.
          currentAttentionRows = [
            {
              dedupKey: "approval:apr_1",
              source: "ExecutableApproval",
              severity: "ActionRequired",
              targetWorkspaceId: workspaceId,
              summaryRef: "Command needs approval",
              firstSeenAt: "2026-12-19T00:01:00.000Z",
              lastSeenAt: "2026-12-19T00:01:00.000Z",
              occurrences: 1,
            } as unknown as AttentionRow,
          ];
          yield* Effect.promise(() => dispatcher.pollNow());
          expect(delivered).toHaveLength(0);

          yield* Effect.promise(() => dispatcher.pollNow());
          expect(delivered).toHaveLength(1);
          expect(delivered[0]?.event).toBe("ActionRequired");
          expect(delivered[0]?.summary).toBe("Command needs approval");

          // Polling again must deduplicate and not re-send.
          yield* Effect.promise(() => dispatcher.pollNow());
          expect(delivered).toHaveLength(1);

          // Insert a newly concluded verification and verify VerificationReady fires.
          yield* sql.unsafe(
            `INSERT INTO verifications (
               verification_id, project_id, work_id, target_work_revision,
               owner_workspace_id, mission_snapshot, target_deliverables,
               target_artifact_versions, environment_snapshot_ref,
               verification_execution_ids, state, verdict, summary_ref,
               criteria_results, snapshot_status, created_at, updated_at
             ) VALUES (?, ?, NULL, 0, ?, '{}', '[]', '[]', 'snap_test_1', '[]', 'Concluded', 'Pass', 'All tests passed', '[]', 'Available', ?, ?)`,
            [
              "ver_01930000-0000-7000-8000-000000000110",
              projectId,
              workspaceId,
              "2026-12-19T00:02:00.000Z",
              "2026-12-19T00:02:05.000Z",
            ],
          );
          yield* Effect.promise(() => dispatcher.pollNow());
          expect(delivered).toHaveLength(2);
          expect(delivered[1]?.event).toBe("VerificationReady");
          expect(delivered[1]?.summary).toBe("All tests passed");

          dispatcher.stop();
        }).pipe(Effect.provide(layer)),
      ),
    );
  });
});

describe("Pillar 1B — Durable Turn Checkpoints & Safe Rewind", () => {
  it("persists content-addressed snapshots across restarts, deduplicates auto-turn captures, previews diffs, and supports undo-rewind", () => {
    const dataDir = makeTempDir("arbor-chk-data-");
    const wsRoot = makeTempDir("arbor-chk-ws-");
    mkdirSync(join(wsRoot, "src"), { recursive: true });
    writeFileSync(join(wsRoot, "src/app.ts"), "export const v = 1;\n", "utf8");
    writeFileSync(join(wsRoot, "README.md"), "# v1\n", "utf8");

    const mgr1 = makeWorkspaceCheckpointAndBridgeManager({ dataDir });
    const auto1 = mgr1.captureAutoTurnCheckpoint({
      workspaceId: "wks_demo",
      workspaceRoot: wsRoot,
      executionId: "exe_turn_1",
      toolName: "edit",
    });
    expect(auto1).not.toBeNull();
    expect(auto1?.kind).toBe("auto-turn");
    expect(auto1?.fileCount).toBe(2);

    // Same executionId is deduplicated.
    const autoDup = mgr1.captureAutoTurnCheckpoint({
      workspaceId: "wks_demo",
      workspaceRoot: wsRoot,
      executionId: "exe_turn_1",
      toolName: "shell",
    });
    expect(autoDup).toBeNull();

    // Mutate workspace: modify one file, delete one, add one.
    writeFileSync(join(wsRoot, "src/app.ts"), "export const v = 2;\n", "utf8");
    unlinkSync(join(wsRoot, "README.md"));
    writeFileSync(
      join(wsRoot, "src/extra.ts"),
      "export const x = 9;\n",
      "utf8",
    );

    // Simulate daemon restart with a brand-new manager on same dataDir.
    const mgr2 = makeWorkspaceCheckpointAndBridgeManager({ dataDir });
    const listed = mgr2.listCheckpoints("wks_demo");
    expect(listed).toHaveLength(1);
    const checkpointId = listed[0]?.checkpointId ?? "";

    const preview = mgr2.previewRestore({
      workspaceId: "wks_demo",
      workspaceRoot: wsRoot,
      checkpointId,
    });
    expect(preview).not.toBeNull();
    expect(preview?.willRestore).toEqual(["README.md", "src/app.ts"]);
    expect(preview?.willDelete).toEqual(["src/extra.ts"]);

    const rewound = mgr2.restoreCheckpoint({
      workspaceId: "wks_demo",
      workspaceRoot: wsRoot,
      checkpointId,
      createSafetyBackup: true,
    });
    expect(rewound.restored).toBe(true);
    expect(rewound.safetyCheckpointId).toBeDefined();
    expect(readFileSync(join(wsRoot, "src/app.ts"), "utf8")).toBe(
      "export const v = 1;\n",
    );
    expect(readFileSync(join(wsRoot, "README.md"), "utf8")).toBe("# v1\n");
    expect(existsSync(join(wsRoot, "src/extra.ts"))).toBe(false);

    // Undo rewind using the automatic safety backup!
    const undone = mgr2.restoreCheckpoint({
      workspaceId: "wks_demo",
      workspaceRoot: wsRoot,
      checkpointId: rewound.safetyCheckpointId ?? "",
      createSafetyBackup: false,
    });
    expect(undone.restored).toBe(true);
    expect(readFileSync(join(wsRoot, "src/app.ts"), "utf8")).toBe(
      "export const v = 2;\n",
    );
    expect(existsSync(join(wsRoot, "README.md"))).toBe(false);
    expect(readFileSync(join(wsRoot, "src/extra.ts"), "utf8")).toBe(
      "export const x = 9;\n",
    );
  });

  it("blocks rewind with 409 Conflict when workspace has an active unsettled execution", async () => {
    const dir = makeTempDir("arbor-chk-http-");
    const wsRoot = join(dir, "repo");
    mkdirSync(wsRoot, { recursive: true });
    writeFileSync(join(wsRoot, "a.txt"), "initial\n", "utf8");

    const dbFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-p1-rewind-",
    });
    cleanups.push(() => dbFactory.cleanup());
    const dbFixture = dbFactory.create();
    const dbFile = dbFixture.databaseFilename;
    const projectId = parse(ProjectId)(
      "prj_01930000-0000-7000-8000-000000000201",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01930000-0000-7000-8000-000000000202",
    );
    const sessionId = parse(SessionId)(
      "ses_01930000-0000-7000-8000-000000000203",
    );
    const mgr = makeWorkspaceCheckpointAndBridgeManager({ dataDir: dir });
    const chk = mgr.createCheckpoint({
      workspaceId,
      workspaceRoot: wsRoot,
      label: "Before edit",
      snapshotWorkspace: true,
      kind: "manual",
    });

    const layer = buildSingleWorkspaceLayer({
      databaseFile: dbFile,
      projectId,
      requireRealProvider: false,
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedProjectAndWorkspace({
            projectId,
            workspaceId,
            sessionId,
            projectName: "Rewind Guard Project",
            boundaryJson: JSON.stringify({
              isolationRoot: {
                _tag: "ProjectRootDirect",
                hostRealPath: wsRoot,
              },
              addresses: [{ _tag: "FileTree", path: wsRoot }],
            }),
          });
          yield* sql.unsafe(
            `INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id, episode_kind, episode_ref, episode_revision, session_id, admitted_at, settlement_kind)
             VALUES (?, ?, 'workspace', ?, 'ConversationResponseEpisode', 'msg_active_1', 0, ?, ?, NULL)`,
            [
              "exe_01930000-0000-7000-8000-000000000205",
              projectId,
              workspaceId,
              sessionId,
              "2026-12-19T00:01:00.000Z",
            ],
          );

          const config: V1TransportConfig = {
            authenticatorConfigured: false,
            sql,
            checkpointManager: mgr,
          };
          const path = `/api/v1/workspaces/${workspaceId}/checkpoints/${chk.checkpointId}/rewind`;
          expect(allowedMethodsForKnownV1Path(path)).toEqual(["POST"]);

          const fakeRes = createFakeRes();
          yield* Effect.promise(() =>
            handleWorkspaceCheckpointOrGitRoute(
              createFakeReq("POST", path, {}),
              fakeRes.res,
              path,
              "POST",
              parse(Principal)(LOCAL_PRINCIPAL),
              config,
            ),
          );
          const out = fakeRes.getResult();
          expect(out.status).toBe(409);
        }).pipe(Effect.provide(layer)),
      ),
    );
  });
});

describe("Pillar 1C — Git & GitHub PR End-to-End Workflow", () => {
  it("parses GitHub remotes, validates branch names, and performs status/branch/commit/push on a real git repo", async () => {
    expect(parseGitHubRemote("git@github.com:marcas-G/Arbor.git")).toEqual({
      host: "github.com",
      owner: "marcas-G",
      repo: "Arbor",
    });
    expect(parseGitHubRemote("https://github.com/marcas-G/Arbor.git")).toEqual({
      host: "github.com",
      owner: "marcas-G",
      repo: "Arbor",
    });
    expect(isValidGitBranchName("feat/my-branch_1")).toBe(true);
    expect(isValidGitBranchName("../escape")).toBe(false);
    expect(isValidGitBranchName("bad..branch")).toBe(false);

    const root = makeTempDir("arbor-git-test-");
    const bareRemote = join(root, "origin.git");
    const repoDir = join(root, "work");
    mkdirSync(bareRemote, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    execFileSync("git", ["init", "--bare", bareRemote]);
    execFileSync("git", ["init", "-b", "main", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Arbor Test"]);
    execFileSync("git", [
      "-C",
      repoDir,
      "config",
      "user.email",
      "test@arbor.dev",
    ]);
    execFileSync("git", ["-C", repoDir, "remote", "add", "origin", bareRemote]);
    writeFileSync(join(repoDir, "hello.txt"), "hello\n", "utf8");
    execFileSync("git", ["-C", repoDir, "add", "-A"]);
    execFileSync("git", ["-C", repoDir, "commit", "-m", "initial commit"]);

    const branchCreated = await createWorkspaceBranch(
      repoDir,
      "feat/pillar1-check",
    );
    expect(branchCreated.branch).toBe("feat/pillar1-check");

    writeFileSync(join(repoDir, "hello.txt"), "hello world\n", "utf8");
    writeFileSync(join(repoDir, "new.txt"), "brand new\n", "utf8");

    const dirtyStatus = await getWorkspaceGitStatus(repoDir);
    expect(dirtyStatus.isGitRepo).toBe(true);
    expect(dirtyStatus.branch).toBe("feat/pillar1-check");
    expect(dirtyStatus.unstaged.map((f) => f.path)).toContain("hello.txt");
    expect(dirtyStatus.untracked).toContain("new.txt");

    const committed = await commitWorkspaceChanges(repoDir, {
      message: "feat: add greeting update",
    });
    expect(committed.branch).toBe("feat/pillar1-check");
    expect(committed.sha.length).toBeGreaterThanOrEqual(7);

    const pushed = await pushWorkspaceBranch(repoDir, {
      remote: "origin",
      branch: "feat/pillar1-check",
    });
    expect(pushed.pushed).toBe(true);

    const remoteHeads = execFileSync("git", [
      "--git-dir",
      bareRemote,
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads",
    ]).toString("utf8");
    expect(remoteHeads).toContain("feat/pillar1-check");
  });

  it("fetches GitHub PR list/feedback and submits formatted PR review comments through CommandGateway", async () => {
    const dir = makeTempDir("arbor-gh-pr-");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main", repoDir]);
    execFileSync("git", [
      "-C",
      repoDir,
      "remote",
      "add",
      "origin",
      "git@github.com:acme/demo.git",
    ]);

    const mockFetch = async (url: string) => {
      if (url.includes("/pulls?")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([
              {
                number: 42,
                title: "Fix webhook delivery",
                state: "open",
                html_url: "https://github.com/acme/demo/pull/42",
                head: { ref: "feat/fix", sha: "abc1234" },
                base: { ref: "main" },
              },
            ]),
        };
      }
      if (url.endsWith("/pulls/42")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              number: 42,
              head: { sha: "abc1234" },
            }),
        };
      }
      if (url.includes("/issues/42/comments")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([
              {
                id: 101,
                user: { login: "reviewer1" },
                body: "Please handle retry backoff.",
                created_at: "2026-12-19T01:00:00Z",
              },
            ]),
        };
      }
      if (url.includes("/pulls/42/comments")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([
              {
                id: 202,
                user: { login: "reviewer2" },
                body: "Avoid leaking token in error string.",
                path: "src/git.ts",
                line: 88,
                created_at: "2026-12-19T01:05:00Z",
              },
            ]),
        };
      }
      if (url.includes("/pulls/42/reviews")) {
        return { ok: true, status: 200, text: async () => "[]" };
      }
      if (url.includes("/check-runs")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              check_runs: [
                {
                  name: "CI / test",
                  status: "completed",
                  conclusion: "failure",
                  html_url: "https://github.com/acme/demo/runs/9",
                },
                {
                  name: "CI / lint",
                  status: "completed",
                  conclusion: "success",
                },
              ],
            }),
        };
      }
      return { ok: false, status: 404, text: async () => "not found" };
    };

    const prs = await listGitHubPullRequests({
      owner: "acme",
      repo: "demo",
      fetchImpl: mockFetch,
    });
    expect(prs).toHaveLength(1);
    expect(prs[0]?.number).toBe(42);

    const feedback = await getGitHubPullRequestFeedback({
      owner: "acme",
      repo: "demo",
      prNumber: 42,
      fetchImpl: mockFetch,
    });
    expect(feedback.comments).toHaveLength(2);
    expect(feedback.checks.failed).toBe(1);
    expect(feedback.checks.passed).toBe(1);

    // Exercise POST /api/v1/workspaces/:id/git/prs/42/address-comments through handler + CommandGateway
    const dbFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-p1-ghpr-",
    });
    cleanups.push(() => dbFactory.cleanup());
    const dbFixture = dbFactory.create();
    const dbFile = dbFixture.databaseFilename;
    const projectId = parse(ProjectId)(
      "prj_01930000-0000-7000-8000-000000000301",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01930000-0000-7000-8000-000000000302",
    );
    const sessionId = parse(SessionId)(
      "ses_01930000-0000-7000-8000-000000000303",
    );

    const submittedPayloads: Array<{
      readonly commandType: string;
      readonly bodyRef: string;
    }> = [];
    const stubGateway: Pick<CommandGatewayService, "execute"> = {
      execute: (cmd) => {
        const p = cmd.payload as { readonly bodyRef?: string };
        submittedPayloads.push({
          commandType: cmd.commandType,
          bodyRef: p.bodyRef ?? "",
        });
        return Effect.succeed({
          resolution: { _tag: "Committed" as const, result: {} },
        } as never);
      },
    };

    const layer = buildSingleWorkspaceLayer({
      databaseFile: dbFile,
      projectId,
      requireRealProvider: false,
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* seedProjectAndWorkspace({
            projectId,
            workspaceId,
            sessionId,
            projectName: "GitHub PR Project",
            boundaryJson: JSON.stringify({
              isolationRoot: {
                _tag: "ProjectRootDirect",
                hostRealPath: repoDir,
              },
              addresses: [{ _tag: "FileTree", path: repoDir }],
            }),
          });

          const path = `/api/v1/workspaces/${workspaceId}/git/prs/42/address-comments`;
          expect(allowedMethodsForKnownV1Path(path)).toEqual(["POST"]);
          const fakeRes = createFakeRes();
          yield* Effect.promise(() =>
            handleWorkspaceCheckpointOrGitRoute(
              createFakeReq("POST", path, {
                note: "Prioritize CI failure first.",
              }),
              fakeRes.res,
              path,
              "POST",
              parse(Principal)(LOCAL_PRINCIPAL),
              {
                authenticatorConfigured: false,
                sql,
                gateway: stubGateway as CommandGatewayService,
              },
              { githubFetch: mockFetch },
            ),
          );
          const out = fakeRes.getResult();
          expect(out.status).toBe(200);
          expect(submittedPayloads).toHaveLength(1);
          expect(submittedPayloads[0]?.commandType).toBe("SubmitHumanMessage");
          expect(submittedPayloads[0]?.bodyRef).toContain("CI / test");
          expect(submittedPayloads[0]?.bodyRef).toContain("src/git.ts:88");
          expect(submittedPayloads[0]?.bodyRef).toContain(
            "Prioritize CI failure first.",
          );
        }).pipe(Effect.provide(layer)),
      ),
    );
  });
});
