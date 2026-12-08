import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type ArenaCandidateInput,
  programCaseRunner,
  rankArenaCandidates,
  runRealTaskEvalSuite,
  V3_EVAL_SUITES,
} from "@arbor/model-context";
import { createGitHubPullRequest } from "../runtime/cron-and-git-pr.js";
import { makeWorkspaceCheckpointAndBridgeManager } from "../runtime/step-checkpoints.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import { queryGlobalSearch } from "./v1-global-search.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  runSerializedSqlRead,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

const sharedCheckpointMgr = makeWorkspaceCheckpointAndBridgeManager();
export const MAX_PLATFORM_BODY_BYTES = 1024 * 1024;

export const resolveWorkspaceRoot = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<string | null> => {
  if (config.sql === undefined) return null;
  const rows = await runSerializedSqlRead(
    config.sql,
    config.sql.unsafe<{ readonly resource_boundary: string }>(
      "SELECT resource_boundary FROM workspaces WHERE workspace_id = ? LIMIT 1",
      [workspaceId],
    ),
  );
  const raw = rows[0]?.resource_boundary;
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as {
      readonly addresses?: ReadonlyArray<{
        readonly _tag?: string;
        readonly path?: string;
      }>;
    };
    const found = parsed.addresses?.find(
      (a) =>
        (a._tag === "FileTree" || a._tag === "GitWorktree") &&
        typeof a.path === "string" &&
        a.path.length > 0,
    );
    return found?.path ?? null;
  } catch {
    return null;
  }
};

export const readPlatformJsonObject = async (
  request: IncomingMessage,
  response: ServerResponse,
): Promise<
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false }
> => {
  const read = await readStrictJsonBody(
    request,
    response,
    MAX_PLATFORM_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return { ok: false };
  if (read.body === undefined) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "JSON object body is required",
      }),
    );
    return { ok: false };
  }
  return { ok: true, body: read.body as Record<string, unknown> };
};

export const handleGlobalSearchRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  parsedUrl: URL,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (method !== "GET" && method !== "POST") {
    sendMethodNotAllowed(response, ["GET", "POST"]);
    return true;
  }
  let body:
    | { readonly query?: string; readonly projectId?: string }
    | undefined;
  if (method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      MAX_PLATFORM_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    body = read.body as
      | { readonly query?: string; readonly projectId?: string }
      | undefined;
  }
  const queryText =
    typeof body?.query === "string"
      ? body.query
      : (parsedUrl.searchParams.get("q") ??
        parsedUrl.searchParams.get("query") ??
        "");
  const projectId =
    typeof body?.projectId === "string"
      ? body.projectId
      : (parsedUrl.searchParams.get("projectId") ?? undefined);
  try {
    const result = await queryGlobalSearch(config.sql, queryText, {
      ...(typeof projectId === "string" && projectId.length > 0
        ? { projectId }
        : {}),
    });
    sendJson(response, 200, { ok: true, status: 200, body: result });
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "global search failed",
      }),
    );
  }
  return true;
};

export const handleCheckpointsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: V1TransportConfig,
): Promise<boolean> => {
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as
    | {
        readonly action?: "list" | "create" | "restore" | "branch";
        readonly workspaceId?: string;
        readonly label?: string;
        readonly filePaths?: ReadonlyArray<string>;
        readonly checkpointId?: string;
        readonly branchName?: string;
      }
    | undefined;
  const workspaceId = body?.workspaceId ?? "";
  if (workspaceId.length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable"),
    );
    return true;
  }
  if (body?.action === "create") {
    let root: string | null;
    try {
      root = await resolveWorkspaceRoot(config, workspaceId);
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to resolve workspace root",
        }),
      );
      return true;
    }
    const created =
      root !== null
        ? sharedCheckpointMgr.createCheckpoint({
            workspaceId,
            workspaceRoot: root,
            label: body.label ?? "Step checkpoint",
            filePaths: Array.isArray(body.filePaths) ? body.filePaths : [],
          })
        : null;
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        checkpoint: created,
        checkpoints: sharedCheckpointMgr.listCheckpoints(workspaceId),
        branches: sharedCheckpointMgr.listBranches(workspaceId),
      },
    });
    return true;
  }
  if (body?.action === "restore" && typeof body.checkpointId === "string") {
    let root: string | null;
    try {
      root = await resolveWorkspaceRoot(config, workspaceId);
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to resolve workspace root",
        }),
      );
      return true;
    }
    const restored =
      root !== null
        ? sharedCheckpointMgr.restoreCheckpoint({
            workspaceId,
            workspaceRoot: root,
            checkpointId: body.checkpointId,
          })
        : { restored: false, restoredFiles: [] };
    sendJson(response, 200, { ok: true, status: 200, body: restored });
    return true;
  }
  if (body?.action === "branch") {
    const branch = sharedCheckpointMgr.createBranch({
      workspaceId,
      name: body.branchName ?? "branch",
      ...(typeof body.checkpointId === "string"
        ? { parentCheckpointId: body.checkpointId }
        : {}),
    });
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        branch,
        branches: sharedCheckpointMgr.listBranches(workspaceId),
      },
    });
    return true;
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      checkpoints: sharedCheckpointMgr.listCheckpoints(workspaceId),
      branches: sharedCheckpointMgr.listBranches(workspaceId),
    },
  });
  return true;
};

export const handleIdeBridgeRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> => {
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as
    | {
        readonly action?: "get" | "update";
        readonly workspaceId?: string;
        readonly activeFile?: string;
        readonly selectionText?: string;
        readonly cursorLine?: number;
        readonly openFiles?: ReadonlyArray<string>;
      }
    | undefined;
  const workspaceId = body?.workspaceId ?? "";
  if (body?.action === "update" && workspaceId.length > 0) {
    const updated = sharedCheckpointMgr.updateIdeContext({
      workspaceId,
      ...(typeof body.activeFile === "string"
        ? { activeFile: body.activeFile }
        : {}),
      ...(typeof body.selectionText === "string"
        ? { selectionText: body.selectionText }
        : {}),
      ...(typeof body.cursorLine === "number"
        ? { cursorLine: body.cursorLine }
        : {}),
      openFiles: Array.isArray(body.openFiles) ? body.openFiles : [],
    });
    sendJson(response, 200, { ok: true, status: 200, body: updated });
    return true;
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: sharedCheckpointMgr.getIdeContext(workspaceId),
  });
  return true;
};

export const handleGitPrRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> => {
  const read = await readStrictJsonBody(
    request,
    response,
    MAX_PLATFORM_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as
    | {
        readonly owner?: string;
        readonly repo?: string;
        readonly title?: string;
        readonly body?: string;
        readonly head?: string;
        readonly base?: string;
        readonly token?: string;
      }
    | undefined;
  if (
    !body?.owner ||
    !body.repo ||
    !body.title ||
    !body.head ||
    !body.base ||
    !body.token
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable"),
    );
    return true;
  }
  try {
    const pr = await createGitHubPullRequest({
      owner: body.owner,
      repo: body.repo,
      title: body.title,
      body: body.body ?? "",
      head: body.head,
      base: body.base,
      token: body.token,
    });
    sendJson(response, 200, { ok: true, status: 200, body: pr });
  } catch {
    sendProblem(
      response,
      makeProblem("git/pr-failed", "unavailable", "retryable", {
        detail: "GitHub pull request creation failed",
      }),
    );
  }
  return true;
};

export const handleArenaRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> => {
  const read = await readStrictJsonBody(
    request,
    response,
    MAX_PLATFORM_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as
    | { readonly candidates?: ReadonlyArray<ArenaCandidateInput> }
    | undefined;
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      ranked: rankArenaCandidates(
        Array.isArray(body?.candidates) ? body.candidates : [],
      ),
    },
  });
  return true;
};

export const handleEvalsRoute = async (
  response: ServerResponse,
): Promise<boolean> => {
  const combinedSuite = {
    suiteId: "arbor-v3-core-evals",
    programRefs: V3_EVAL_SUITES.flatMap((s) => s.programRefs),
    cases: V3_EVAL_SUITES.flatMap((s) => s.cases),
    acceptance: { minPassRate: 1 },
  };
  const scorecard = await runRealTaskEvalSuite(
    combinedSuite,
    async (evalCase) => ({
      passed: programCaseRunner(evalCase),
      tokensUsed: 120,
      notes: `Verified contract ${evalCase.program.programId}@r${evalCase.program.revision}`,
    }),
  );
  sendJson(response, 200, { ok: true, status: 200, body: scorecard });
  return true;
};
