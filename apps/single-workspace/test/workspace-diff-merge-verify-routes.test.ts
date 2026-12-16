import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBootVerifyProviderSelection } from "../src/main/daemon.js";
import { SUBAGENT_EXECUTION_TIMEOUT_MS } from "../src/runtime/control-actions/spawn-agent.js";
import { makeDaemonWorkspaceDiffProvider } from "../src/runtime/work-diff-provider.js";
import { MAX_VERIFIER_TURNS } from "../src/sandbox/workspace-verify-agent.js";
import { INLINE_SECRET_REF } from "../src/settings/provider-config.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import {
  startWebTransport,
  type WebTransportHandle,
} from "../src/transport/server.js";
import {
  handleWorkspaceMergeToParentRoute,
  handleWorkspaceVerifyRoute,
  isWorkspaceMergeToParentRoute,
  isWorkspaceVerifyRoute,
  type WorkspaceVerifyAgentRunner,
  type WorkspaceVerifyCommandRunner,
  type WorkspaceVerifyReport,
} from "../src/transport/v1-workspace-merge-verify-handlers.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000f001");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000f002");
const CHILD_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000f003");
const PARENT_DELEGATED_MSG_ID = "msg_01950000-0000-7000-8000-00000000f010";

const git = (cwd: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();

describe("Workspace-level Diff, Merge-to-Parent, Verify, and Parent-Delegated SSE Routes", () => {
  let tempDir: string;
  let parentRepoDir: string;
  let childWorktreeDir: string;
  let verificationRuntimeDir: string;
  let baseCommitSha: string;
  let handle: WebTransportHandle;
  let rootWorkspace: Workspace;
  let childWorkspace: Workspace;
  const verifyCache = new Map<string, WorkspaceVerifyReport>();
  const verifyRunnerCalls: Array<{
    readonly copyRootPath: string;
    readonly command: string;
    readonly sourceRoots?: ReadonlyArray<string>;
  }> = [];
  const verifyAgentCalls: Array<{
    readonly copyRootPath: string;
    readonly sourceRoots: ReadonlyArray<string>;
    readonly changedPaths: ReadonlyArray<string>;
  }> = [];
  let activeVerifyAgentRunner: WorkspaceVerifyAgentRunner | undefined;
  let nextVerifyExitCode = 0;

  beforeAll(async () => {
    tempDir = realpathSync(
      mkdtempSync(join(tmpdir(), "arbor-ws-diff-merge-verify-")),
    );
    parentRepoDir = join(tempDir, "repo");
    childWorktreeDir = join(tempDir, "wt-child");
    verificationRuntimeDir = join(tempDir, "verification-runs");
    mkdirSync(parentRepoDir, { recursive: true });

    git(parentRepoDir, ["init"]);
    git(parentRepoDir, ["config", "user.email", "test@arbor.dev"]);
    git(parentRepoDir, ["config", "user.name", "Arbor Test"]);
    mkdirSync(join(parentRepoDir, "src/backend"), { recursive: true });
    mkdirSync(join(parentRepoDir, "src/frontend"), { recursive: true });
    writeFileSync(
      join(parentRepoDir, "src/backend/service.ts"),
      "export const version = 1;\n",
    );
    writeFileSync(
      join(parentRepoDir, "src/frontend/app.ts"),
      "export const ui = 1;\n",
    );
    git(parentRepoDir, ["add", "."]);
    git(parentRepoDir, ["commit", "-m", "initial"]);
    baseCommitSha = git(parentRepoDir, ["rev-parse", "HEAD"]);

    git(parentRepoDir, [
      "worktree",
      "add",
      "-b",
      "arbor/child-backend",
      childWorktreeDir,
      baseCommitSha,
    ]);

    rootWorkspace = {
      workspaceId: ROOT_WS,
      projectId: PROJECT_ID,
      parentWorkspaceId: null,
      name: "root-ws",
      responsibilityDefinition: {
        purpose: "Root coordination",
        ownedResponsibilities: ["all"],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: parentRepoDir }],
      },
      isolationRoot: {
        _tag: "ProjectRootDirect",
        hostRealPath: parentRepoDir,
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: responsibilityBound(ROOT_WS),
      primarySessionId: parse(SessionId)(
        "ses_01950000-0000-7000-8000-00000000f002",
      ),
      currentWorkId: null,
      lifecycle: "Active",
      workspacePolicy: makeWorkspacePolicy({}),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
    };

    childWorkspace = {
      workspaceId: CHILD_WS,
      projectId: PROJECT_ID,
      parentWorkspaceId: ROOT_WS,
      name: "backend-child",
      responsibilityDefinition: {
        purpose: "Backend service",
        ownedResponsibilities: ["backend"],
        obligations: [],
        includes: ["src/backend/**"],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: childWorktreeDir }],
      },
      responsibilityScope: {
        allowedWriteGlobs: ["src/backend/**"],
      },
      isolationRoot: {
        _tag: "IsolatedGitWorktree",
        worktreePath: childWorktreeDir,
        branchName: "arbor/child-backend",
        baseCommitSha,
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: responsibilityBound(CHILD_WS),
      primarySessionId: parse(SessionId)(
        "ses_01950000-0000-7000-8000-00000000f003",
      ),
      currentWorkId: null,
      lifecycle: "Active",
      workspacePolicy: makeWorkspacePolicy({}),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
    };

    const authenticator = {
      authenticate: (credential: { readonly token: string } | null) =>
        credential?.token === "tok-local"
          ? Effect.succeed("user:local" as never)
          : Effect.succeed(null),
    } as never;

    const core = makeTransportCore({
      views: {
        query: () =>
          Effect.succeed({
            data: {},
            watermark: 1,
            freshness: "Fresh" as const,
          }),
      } as never,
      authenticator,
      submission: {
        submit: () =>
          Effect.succeed({
            ok: true as const,
            status: 200,
            body: {
              commandId: "cmd_01950000-0000-7000-8000-00000000f099",
              resolution: "Committed" as const,
              result: {},
            },
          }),
      } as never,
    });

    const sql = {
      unsafe: (query: string, params: ReadonlyArray<unknown> = []) => {
        if (
          query.includes("UPDATE workspaces") &&
          query.includes("SET resource_boundary")
        ) {
          const updatedJson = String(params[0] ?? "");
          const targetId = String(params[2] ?? params[1] ?? "");
          if (targetId === CHILD_WS) {
            const parsed = JSON.parse(updatedJson) as {
              isolationRoot?: Workspace["isolationRoot"];
            };
            if (parsed.isolationRoot !== undefined) {
              childWorkspace = {
                ...childWorkspace,
                isolationRoot: parsed.isolationRoot,
              };
            }
          }
          return Effect.succeed([]);
        }
        if (
          query.includes("SELECT resource_boundary FROM workspaces") &&
          query.includes("WHERE workspace_id = ?")
        ) {
          const targetId = String(params[0] ?? "");
          const ws = targetId === CHILD_WS ? childWorkspace : rootWorkspace;
          return Effect.succeed([
            {
              resource_boundary: JSON.stringify({
                ...ws.resourceBoundary,
                isolationRoot: ws.isolationRoot,
              }),
            },
          ]);
        }
        if (
          query.includes("FROM workspaces w") &&
          query.includes("JOIN workspaces rw")
        ) {
          const targetId = String(params[0] ?? "");
          const ws = targetId === CHILD_WS ? childWorkspace : rootWorkspace;
          return Effect.succeed([
            {
              workspace_id: ws.workspaceId,
              project_id: ws.projectId,
              revision: ws.revision,
              resource_boundary: JSON.stringify({
                ...ws.resourceBoundary,
                isolationRoot: ws.isolationRoot,
              }),
              root_resource_boundary: JSON.stringify({
                ...rootWorkspace.resourceBoundary,
                isolationRoot: rootWorkspace.isolationRoot,
              }),
            },
          ]);
        }
        if (query.includes("FROM human_messages hm")) {
          return Effect.succeed([
            {
              message_id: PARENT_DELEGATED_MSG_ID,
              human_principal: `workspace:${ROOT_WS}`,
              job_status: "Answered",
              response_body: "Done!",
              attention_reason: null,
            },
          ]);
        }
        return Effect.succeed([]);
      },
    } as never;

    const verifyRunner: WorkspaceVerifyCommandRunner = async ({
      copyRootPath,
      command,
      sourceRoots,
    }) => {
      verifyRunnerCalls.push({
        copyRootPath,
        command,
        ...(sourceRoots === undefined ? {} : { sourceRoots }),
      });
      return {
        status: "Completed",
        exitCode: nextVerifyExitCode,
        timedOut: false,
        stdout: nextVerifyExitCode === 0 ? "all tests passed" : "",
        stderr: nextVerifyExitCode === 0 ? "" : "1 test failed",
      };
    };

    const verifyAgentProxy: WorkspaceVerifyAgentRunner = async (input) => {
      if (activeVerifyAgentRunner === undefined) return null;
      verifyAgentCalls.push({
        copyRootPath: input.copyRootPath,
        sourceRoots: input.sourceRoots,
        changedPaths: input.changedPaths,
      });
      return await activeVerifyAgentRunner(input);
    };

    handle = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator,
      authenticatorConfigured: true,
      host: "127.0.0.1",
      port: 0,
      databaseFile: join(tempDir, "arbor.db"),
      sql,
      workspaceDiffProvider: makeDaemonWorkspaceDiffProvider(sql),
      workspaces: {
        findById: (id) =>
          Effect.succeed(
            id === CHILD_WS
              ? Option.some(childWorkspace)
              : id === ROOT_WS
                ? Option.some(rootWorkspace)
                : Option.none(),
          ),
      },
      tx: {
        transact: <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
          Effect.provideService(eff, TransactionScope, {
            session: { id: "tx-http" },
          } as never),
      } as never,
      verificationRuntimeDirectory: verificationRuntimeDir,
      workspaceVerifyCommandRunner: verifyRunner,
      workspaceVerifyAgentRunner: verifyAgentProxy,
      workspaceVerifyCache: verifyCache,
      projectDirectory: { list: () => Effect.succeed([]) } as never,
    });
  });

  afterAll(async () => {
    await handle?.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const headers = {
    authorization: "Bearer tok-local",
    "content-type": "application/json",
  };

  it("returns Empty on merge-to-parent when child has no changes, and Unknown on GET verify before first run", async () => {
    const base = `http://127.0.0.1:${handle.port}`;

    const mergeRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/merge-to-parent`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(mergeRes.status).toBe(200);
    const mergeJson = (await mergeRes.json()) as {
      readonly ok: boolean;
      readonly body: Record<string, unknown>;
    };
    expect(mergeJson.ok).toBe(true);
    expect(mergeJson.body).toMatchObject({
      status: "Empty",
      changedPaths: [],
    });

    const getVerify = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/verify`,
      { headers },
    );
    expect(getVerify.status).toBe(200);
    const verifyJson = (await getVerify.json()) as {
      readonly ok: boolean;
      readonly body: Record<string, unknown>;
    };
    expect(verifyJson.ok).toBe(true);
    expect(verifyJson.body).toMatchObject({
      workspaceId: CHILD_WS,
      status: "Unknown",
    });
  });

  it("shows both committed-in-worktree and uncommitted changes in GET /api/v1/workspaces/:id/diff using baseCommitSha", async () => {
    // 1. Committed change inside child worktree (above baseCommitSha)
    writeFileSync(
      join(childWorktreeDir, "src/backend/service.ts"),
      "export const version = 2;\n",
    );
    git(childWorktreeDir, ["add", "src/backend/service.ts"]);
    git(childWorktreeDir, ["commit", "-m", "bump version"]);

    // 2. Uncommitted new file inside child worktree
    writeFileSync(
      join(childWorktreeDir, "src/backend/helper.ts"),
      "export const helper = true;\n",
    );

    const base = `http://127.0.0.1:${handle.port}`;
    const res = await fetch(`${base}/api/v1/workspaces/${CHILD_WS}/diff`, {
      headers,
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      readonly ok: boolean;
      readonly body: {
        readonly workspaceId: string;
        readonly files: ReadonlyArray<{ readonly path: string }>;
      };
    };
    expect(json.ok).toBe(true);
    expect(json.body.workspaceId).toBe(CHILD_WS);
    const paths = json.body.files.map((f) => f.path).sort();
    expect(paths).toEqual(["src/backend/helper.ts", "src/backend/service.ts"]);
  });

  it("runs POST/GET /api/v1/workspaces/:id/verify in an isolated temp copy under verification-runs, cleans up in finally, and caches latest report", async () => {
    const base = `http://127.0.0.1:${handle.port}`;

    // 1. No-command & no verifier agent configured -> Unknown (NEVER fake Pass!)
    activeVerifyAgentRunner = undefined;
    const baselineRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/verify`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(baselineRes.status).toBe(200);
    const baselineJson = (await baselineRes.json()) as {
      readonly ok: boolean;
      readonly body: WorkspaceVerifyReport;
    };
    expect(baselineJson.body.status).toBe("Unknown");
    expect(baselineJson.body.summaryCode).toBe("NoCheckConfigured");
    expect(baselineJson.body.mode).toBe("agent");
    expect(baselineJson.body.changedPaths).toContain("src/backend/service.ts");
    expect(readdirSync(verificationRuntimeDir)).toEqual([]);

    // 1b. Independent verifier agent configured -> runs on isolated temp copy & returns Pass
    activeVerifyAgentRunner = async ({ copyRootPath, sourceRoots }) => {
      expect(existsSync(join(copyRootPath, "src/backend/service.ts"))).toBe(
        true,
      );
      expect(sourceRoots).toContain(childWorktreeDir);
      expect(sourceRoots).toContain(parentRepoDir);
      return {
        status: "Pass",
        summaryCode: "Passed",
        summary: "Independent verifier executed unit tests and passed.",
        output: "$ pnpm test\nPASS",
        exitCode: 0,
      };
    };
    const agentRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/verify`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(agentRes.status).toBe(200);
    const agentJson = (await agentRes.json()) as {
      readonly ok: boolean;
      readonly body: WorkspaceVerifyReport;
    };
    expect(agentJson.body).toMatchObject({
      workspaceId: CHILD_WS,
      status: "Pass",
      summaryCode: "Passed",
      mode: "agent",
      exitCode: 0,
    });
    expect(verifyAgentCalls.length).toBe(1);
    expect(
      verifyAgentCalls[0]?.copyRootPath.startsWith(verificationRuntimeDir),
    ).toBe(true);
    expect(readdirSync(verificationRuntimeDir)).toEqual([]);
    activeVerifyAgentRunner = undefined;

    // 2. Explicit command Pass -> runner executed inside verification-runs copy (never live worktree)
    nextVerifyExitCode = 0;
    const passRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/verify`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "pnpm test:unit" }),
      },
    );
    expect(passRes.status).toBe(200);
    const passJson = (await passRes.json()) as {
      readonly ok: boolean;
      readonly body: WorkspaceVerifyReport;
    };
    expect(passJson.body).toMatchObject({
      workspaceId: CHILD_WS,
      status: "Pass",
      summaryCode: "Passed",
      mode: "command",
      command: "pnpm test:unit",
      exitCode: 0,
    });
    const lastCall = verifyRunnerCalls.at(-1);
    expect(lastCall?.copyRootPath.startsWith(verificationRuntimeDir)).toBe(
      true,
    );
    expect(lastCall?.copyRootPath).not.toBe(childWorktreeDir);
    expect(lastCall?.sourceRoots).toContain(childWorktreeDir);
    expect(lastCall?.sourceRoots).toContain(parentRepoDir);
    // Temp copy disposed in finally
    expect(existsSync(lastCall?.copyRootPath ?? "")).toBe(false);
    expect(readdirSync(verificationRuntimeDir)).toEqual([]);

    // 3. Explicit command Fail + GET returns persisted Fail report even after cache clear (daemon restart)
    nextVerifyExitCode = 1;
    const failRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/verify`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "pnpm test:unit" }),
      },
    );
    expect(failRes.status).toBe(200);
    const failJson = (await failRes.json()) as {
      readonly ok: boolean;
      readonly body: WorkspaceVerifyReport;
    };
    expect(failJson.body).toMatchObject({
      status: "Fail",
      summaryCode: "Failed",
      mode: "command",
      exitCode: 1,
    });

    // Clear in-memory cache to simulate daemon restart; report must reload from disk
    verifyCache.clear();
    expect(existsSync(join(tempDir, "workspace-verify-reports.json"))).toBe(
      true,
    );
    const cachedRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/verify`,
      { headers },
    );
    expect(cachedRes.status).toBe(200);
    const cachedJson = (await cachedRes.json()) as {
      readonly ok: boolean;
      readonly body: WorkspaceVerifyReport;
    };
    expect(cachedJson.body).toMatchObject({
      status: "Fail",
      summaryCode: "Failed",
      mode: "command",
      command: "pnpm test:unit",
      exitCode: 1,
    });
  });

  it("enforces scope on POST /api/v1/workspaces/:id/merge-to-parent (OutOfScope -> Merged with allowOutOfScope -> Staged conflict)", async () => {
    const base = `http://127.0.0.1:${handle.port}`;

    // Add out-of-scope frontend change in child worktree
    writeFileSync(
      join(childWorktreeDir, "src/frontend/app.ts"),
      "export const ui = 2;\n",
    );

    const outOfScopeRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/merge-to-parent`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(outOfScopeRes.status).toBe(200);
    const outOfScopeJson = (await outOfScopeRes.json()) as {
      readonly ok: boolean;
      readonly body: Record<string, unknown>;
    };
    expect(outOfScopeJson.body).toMatchObject({
      status: "OutOfScope",
      outOfScopePaths: ["src/frontend/app.ts"],
    });
    // Parent file not mutated on OutOfScope
    expect(
      readFileSync(join(parentRepoDir, "src/frontend/app.ts"), "utf8"),
    ).toBe("export const ui = 1;\n");

    // Allow out-of-scope -> Merged into parent repo
    const mergedRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/merge-to-parent`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ allowOutOfScope: true }),
      },
    );
    expect(mergedRes.status).toBe(200);
    const mergedJson = (await mergedRes.json()) as {
      readonly ok: boolean;
      readonly body: Record<string, unknown>;
    };
    expect(mergedJson.body.status).toBe("Merged");
    expect(
      readFileSync(join(parentRepoDir, "src/backend/service.ts"), "utf8"),
    ).toBe("export const version = 2;\n");
    expect(
      readFileSync(join(parentRepoDir, "src/frontend/app.ts"), "utf8"),
    ).toBe("export const ui = 2;\n");

    // Baseline sync: child isolationRoot.baseCommitSha advanced to child HEAD so
    // immediate /diff and merge-to-parent report 0 unmerged changes (P0-2)
    expect(childWorkspace.isolationRoot?._tag).toBe("IsolatedGitWorktree");
    if (childWorkspace.isolationRoot?._tag === "IsolatedGitWorktree") {
      expect(childWorkspace.isolationRoot.baseCommitSha).not.toBe(
        baseCommitSha,
      );
      expect(childWorkspace.isolationRoot.baseCommitSha).toBe(
        git(childWorktreeDir, ["rev-parse", "HEAD"]),
      );
    }
    const postMergeDiffRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/diff`,
      { headers },
    );
    expect(postMergeDiffRes.status).toBe(200);
    const postMergeDiffJson = (await postMergeDiffRes.json()) as {
      readonly ok: boolean;
      readonly body: {
        readonly files: ReadonlyArray<{ readonly path: string }>;
      };
    };
    expect(postMergeDiffJson.body.files).toEqual([]);

    const postMergeRepeatRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/merge-to-parent`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(postMergeRepeatRes.status).toBe(200);
    const postMergeRepeatJson = (await postMergeRepeatRes.json()) as {
      readonly ok: boolean;
      readonly body: Record<string, unknown>;
    };
    expect(postMergeRepeatJson.body).toMatchObject({
      status: "Empty",
      changedPaths: [],
    });

    // Create a conflict: parent modifies src/backend/service.ts differently from child's base
    writeFileSync(
      join(parentRepoDir, "src/backend/service.ts"),
      "export const version = 999;\n",
    );
    writeFileSync(
      join(childWorktreeDir, "src/backend/service.ts"),
      "export const version = 3;\n",
    );
    const conflictRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/merge-to-parent`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ allowOutOfScope: true }),
      },
    );
    expect(conflictRes.status).toBe(200);
    const conflictJson = (await conflictRes.json()) as {
      readonly ok: boolean;
      readonly body: Record<string, unknown>;
    };
    expect(conflictJson.body.status).toBe("Staged");
    expect(conflictJson.body.stagedConflictPaths).toEqual([
      "src/backend/service.ts",
    ]);
  });

  it("allows authenticated human to stream SSE progress for workspace:<parentId> delegated turns (no 403)", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const res = await fetch(
      `${base}/conversation-progress/${PARENT_DELEGATED_MSG_ID}`,
      { headers: { authorization: "Bearer tok-local" } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain('"type":"settled"');
  });

  it("keeps merge-to-parent and verify route matchers and handlers independent", async () => {
    const mergePath = `/api/v1/workspaces/${CHILD_WS}/merge-to-parent`;
    const verifyPath = `/api/v1/workspaces/${CHILD_WS}/verify`;

    expect(isWorkspaceMergeToParentRoute(mergePath)).toBe(true);
    expect(isWorkspaceMergeToParentRoute(verifyPath)).toBe(false);
    expect(isWorkspaceVerifyRoute(verifyPath)).toBe(true);
    expect(isWorkspaceVerifyRoute(mergePath)).toBe(false);

    const noopReq = {} as never;
    const noopRes = {} as never;
    const noopCfg = {} as never;
    expect(
      await handleWorkspaceMergeToParentRoute(
        noopReq,
        noopRes,
        verifyPath,
        "POST",
        noopCfg,
      ),
    ).toBe(false);
    expect(
      await handleWorkspaceVerifyRoute(
        noopReq,
        noopRes,
        mergePath,
        "GET",
        noopCfg,
      ),
    ).toBe(false);

    const base = `http://127.0.0.1:${handle.port}`;
    const badMergeMethod = await fetch(`${base}${mergePath}`, {
      method: "GET",
      headers,
    });
    expect(badMergeMethod.status).toBe(405);

    const badVerifyMethod = await fetch(`${base}${verifyPath}`, {
      method: "DELETE",
      headers,
    });
    expect(badVerifyMethod.status).toBe(405);
  });

  it("resolves boot-time verify provider modelRef and secretRef from config.json before hot-reload and supports generous subagent timeout", () => {
    const cfgDir = mkdtempSync(join(tmpdir(), "arbor-boot-verify-cfg-"));
    try {
      const cfgPath = join(cfgDir, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          provider: {
            deploymentId: "dep-live",
            protocolFamily: "openai-responses",
            modelRef: "qwen3.8-flash-next",
            endpoint: "http://127.0.0.1:18011/v1",
            secret: { kind: "inline", value: "test-inline-key" },
          },
        }),
      );
      const resolved = resolveBootVerifyProviderSelection({
        databaseFile: join(cfgDir, "arbor.db"),
      });
      expect(resolved.modelRef).toBe("qwen3.8-flash-next");
      expect(resolved.secretRef).toBe(INLINE_SECRET_REF);

      const loopbackDir = mkdtempSync(join(tmpdir(), "arbor-boot-loopback-"));
      try {
        writeFileSync(
          join(loopbackDir, "config.json"),
          JSON.stringify({
            provider: {
              deploymentId: "dep-local",
              protocolFamily: "openai-responses",
              modelRef: "llama3.2",
              endpoint: "http://127.0.0.1:11434/v1",
            },
          }),
        );
        const localResolved = resolveBootVerifyProviderSelection({
          databaseFile: join(loopbackDir, "arbor.db"),
        });
        expect(localResolved.modelRef).toBe("llama3.2");
        expect(localResolved.secretRef).toBeUndefined();
      } finally {
        rmSync(loopbackDir, { recursive: true, force: true });
      }

      expect(SUBAGENT_EXECUTION_TIMEOUT_MS).toBeGreaterThanOrEqual(300_000);
      expect(MAX_VERIFIER_TURNS).toBeGreaterThanOrEqual(24);
    } finally {
      rmSync(cfgDir, { recursive: true, force: true });
    }
  });
});
