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
import type { WorkspaceVerifyRes } from "@arbor/api-contracts";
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
import { makeDaemonWorkspaceDiffProvider } from "../src/runtime/work-diff-provider.js";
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
  type WorkspaceVerifyCommandRunner,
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
  const verifyCache = new Map<string, WorkspaceVerifyRes>();
  const verifyRunnerCalls: Array<{
    readonly copyRootPath: string;
    readonly command: string;
  }> = [];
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
    }) => {
      verifyRunnerCalls.push({ copyRootPath, command });
      return {
        status: "Completed",
        exitCode: nextVerifyExitCode,
        timedOut: false,
        stdout: nextVerifyExitCode === 0 ? "all tests passed" : "",
        stderr: nextVerifyExitCode === 0 ? "" : "1 test failed",
      };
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

    // 1. No-command baseline verification -> Pass
    const baselineRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/verify`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(baselineRes.status).toBe(200);
    const baselineJson = (await baselineRes.json()) as {
      readonly ok: boolean;
      readonly body: WorkspaceVerifyRes;
    };
    expect(baselineJson.body.status).toBe("Pass");
    expect(baselineJson.body.changedPaths).toContain("src/backend/service.ts");
    expect(readdirSync(verificationRuntimeDir)).toEqual([]);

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
      readonly body: WorkspaceVerifyRes;
    };
    expect(passJson.body).toMatchObject({
      workspaceId: CHILD_WS,
      status: "Pass",
      command: "pnpm test:unit",
      exitCode: 0,
    });
    const lastCall = verifyRunnerCalls.at(-1);
    expect(lastCall?.copyRootPath.startsWith(verificationRuntimeDir)).toBe(
      true,
    );
    expect(lastCall?.copyRootPath).not.toBe(childWorktreeDir);
    // Temp copy disposed in finally
    expect(existsSync(lastCall?.copyRootPath ?? "")).toBe(false);
    expect(readdirSync(verificationRuntimeDir)).toEqual([]);

    // 3. Explicit command Fail + GET returns cached Fail report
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
      readonly body: WorkspaceVerifyRes;
    };
    expect(failJson.body).toMatchObject({ status: "Fail", exitCode: 1 });

    const cachedRes = await fetch(
      `${base}/api/v1/workspaces/${CHILD_WS}/verify`,
      { headers },
    );
    expect(cachedRes.status).toBe(200);
    const cachedJson = (await cachedRes.json()) as {
      readonly ok: boolean;
      readonly body: WorkspaceVerifyRes;
    };
    expect(cachedJson.body).toMatchObject({
      status: "Fail",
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
});
