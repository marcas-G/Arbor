import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type {
  ModelRoutingConfigDto,
  ProjectMemoryEntryDto,
} from "@arbor/api-contracts";
import {
  type ArenaCandidateInput,
  programCaseRunner,
  rankArenaCandidates,
  runRealTaskEvalSuite,
  V3_EVAL_SUITES,
} from "@arbor/model-context";
import {
  createGitHubPullRequest,
  makeCronScheduleStore,
} from "../runtime/cron-and-git-pr.js";
import { makeWorkspaceCheckpointAndBridgeManager } from "../runtime/step-checkpoints.js";
import {
  discoverOllamaModels,
  makeModelRoutingStore,
} from "../settings/model-routing.js";
import {
  makeProjectMemoryStore,
  migrateExternalAgentConfigs,
} from "../settings/project-memory.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import { queryGlobalSearch } from "./v1-global-search.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  runSerializedSqlRead,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

const sharedCheckpointMgr = makeWorkspaceCheckpointAndBridgeManager();

const resolveHostConfigDir = (config: V1TransportConfig): string => {
  if (config.modelSetup?.configPath !== undefined) {
    return dirname(config.modelSetup.configPath);
  }
  if (config.databaseFile !== undefined) {
    return dirname(config.databaseFile);
  }
  return join(process.cwd(), ".arbor");
};

const resolveWorkspaceRoot = async (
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

const handleCheckpointsRoute = async (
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

const handleIdeBridgeRoute = async (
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

const MAX_PLATFORM_BODY_BYTES = 1024 * 1024;

const readPlatformJsonObject = async (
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

const handleMemoryRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hostDir: string,
): Promise<boolean> => {
  const memoryStore = makeProjectMemoryStore(hostDir);
  if (method === "POST") {
    const read = await readPlatformJsonObject(request, response);
    if (!read.ok) return true;
    const body = read.body as {
      readonly action?: "upsert" | "remove" | "list";
      readonly id?: string;
      readonly category?: ProjectMemoryEntryDto["category"];
      readonly title?: string;
      readonly content?: string;
    };
    if (body.action === "remove" && typeof body.id === "string") {
      memoryStore.remove(body.id);
    } else if (
      (body.action === "upsert" || body.action === undefined) &&
      typeof body.content === "string" &&
      body.content.trim().length > 0
    ) {
      const created = memoryStore.upsert({
        ...(typeof body.id === "string" && body.id.trim().length > 0
          ? { id: body.id.trim() }
          : {}),
        category: body.category ?? "convention",
        title: typeof body.title === "string" ? body.title : "Learned guidance",
        content: body.content,
      });
      if (body.action === undefined) {
        sendJson(
          response,
          201,
          {
            ok: true,
            status: 201,
            body: {
              entry: created,
              entries: memoryStore.list(),
              markdown: memoryStore.renderMarkdown(),
            },
          },
          {
            location: `/api/v1/settings/memory/${encodeURIComponent(created.id)}`,
          },
        );
        return true;
      }
    } else if (body.action !== "list") {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "memory content is required",
          },
        ),
      );
      return true;
    }
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      entries: memoryStore.list(),
      markdown: memoryStore.renderMarkdown(),
    },
  });
  return true;
};

const handleRoutingRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hostDir: string,
): Promise<boolean> => {
  const routingStore = makeModelRoutingStore(hostDir);
  if (method === "POST" || method === "PUT") {
    const read = await readStrictJsonBody(
      request,
      response,
      MAX_PLATFORM_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as Partial<ModelRoutingConfigDto> | undefined;
    const current = routingStore.read();
    const saved = routingStore.save({
      roleBindings: body?.roleBindings ?? current.roleBindings,
      ollamaBaseUrl: body?.ollamaBaseUrl ?? current.ollamaBaseUrl,
      ...(typeof body?.apiKeyHelperCommand === "string"
        ? { apiKeyHelperCommand: body.apiKeyHelperCommand }
        : {}),
    });
    sendJson(response, 200, { ok: true, status: 200, body: saved });
    return true;
  }
  sendJson(response, 200, { ok: true, status: 200, body: routingStore.read() });
  return true;
};

const handleSchedulesRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hostDir: string,
): Promise<boolean> => {
  const scheduleStore = makeCronScheduleStore(hostDir);
  if (method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      MAX_PLATFORM_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          readonly action?: "upsert" | "remove";
          readonly id?: string;
          readonly name?: string;
          readonly workspaceId?: string;
          readonly cronExpression?: string;
          readonly prompt?: string;
          readonly enabled?: boolean;
        }
      | undefined;
    if (body?.action === "remove" && typeof body.id === "string") {
      scheduleStore.remove(body.id);
    } else if (
      typeof body?.cronExpression === "string" &&
      typeof body.prompt === "string"
    ) {
      scheduleStore.upsert({
        ...(typeof body.id === "string" ? { id: body.id } : {}),
        name: body.name ?? "Scheduled task",
        workspaceId: body.workspaceId ?? "root",
        cronExpression: body.cronExpression,
        prompt: body.prompt,
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      });
    }
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: { schedules: scheduleStore.list() },
  });
  return true;
};

const handleGitPrRoute = async (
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

const BATCH4_PATHS = new Set([
  "/host-workspace/global-search",
  "/host-workspace/checkpoints",
  "/host-workspace/ide-bridge",
  "/host-workspace/git-pr",
  "/host-workspace/arena",
  "/host-workspace/evals",
  "/host-config/memory",
  "/host-config/migrate",
  "/host-config/routing",
  "/host-config/ollama",
  "/host-config/schedules",
  "/api/v1/global-search",
  "/api/v1/settings/routing",
  "/api/v1/settings/ollama",
  "/api/v1/settings/schedules",
  "/api/v1/settings/memory",
  "/api/v1/settings/migrate",
]);

export const isBatch4PlatformRoute = (path: string): boolean =>
  BATCH4_PATHS.has(path) ||
  /^\/api\/v1\/settings\/(?:memory|schedules)\/[^/]+$/u.test(path);

export const handleBatch4PlatformRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const hostDir = resolveHostConfigDir(config);
  const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1");

  if (
    path === "/host-workspace/global-search" ||
    path === "/api/v1/global-search"
  ) {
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
  }

  if (path === "/host-workspace/checkpoints") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleCheckpointsRoute(request, response, config);
  }
  if (path === "/host-workspace/ide-bridge") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleIdeBridgeRoute(request, response);
  }
  const memoryItemMatch = /^\/api\/v1\/settings\/memory\/([^/]+)$/u.exec(path);
  if (memoryItemMatch !== null) {
    if (method !== "PUT" && method !== "DELETE") {
      sendMethodNotAllowed(response, ["PUT", "DELETE"]);
      return true;
    }
    const decodedId = safeDecodePathSegment(memoryItemMatch[1] ?? "");
    const id = decodedId?.trim() ?? "";
    if (decodedId === null || id.length === 0) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "memory id is invalid",
          },
        ),
      );
      return true;
    }
    const memoryStore = makeProjectMemoryStore(hostDir);
    if (method === "DELETE") {
      const entries = memoryStore.remove(id);
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: {
          deleted: true,
          id,
          entries,
          markdown: memoryStore.renderMarkdown(),
        },
      });
      return true;
    }
    const read = await readPlatformJsonObject(request, response);
    if (!read.ok) return true;
    const body = read.body as {
      readonly category?: ProjectMemoryEntryDto["category"];
      readonly title?: string;
      readonly content?: string;
    };
    if (typeof body.content !== "string") {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "memory content is required",
          },
        ),
      );
      return true;
    }
    memoryStore.upsert({
      id,
      category: body.category ?? "convention",
      title: body.title ?? "Learned guidance",
      content: body.content,
    });
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        entries: memoryStore.list(),
        markdown: memoryStore.renderMarkdown(),
      },
    });
    return true;
  }
  if (path === "/host-config/memory" || path === "/api/v1/settings/memory") {
    if (method !== "GET" && method !== "POST") {
      sendMethodNotAllowed(response, ["GET", "POST"]);
      return true;
    }
    return handleMemoryRoute(request, response, method, hostDir);
  }
  if (path === "/host-config/migrate" || path === "/api/v1/settings/migrate") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    const read = await readStrictJsonBody(
      request,
      response,
      MAX_PLATFORM_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as { readonly workspaceId?: string } | undefined;
    let root = hostDir;
    if (typeof body?.workspaceId === "string") {
      try {
        root =
          (await resolveWorkspaceRoot(config, body.workspaceId)) ?? hostDir;
      } catch {
        sendProblem(
          response,
          makeProblem("persistence/unavailable", "unavailable", "retryable", {
            detail: "failed to resolve workspace root",
          }),
        );
        return true;
      }
    }
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: migrateExternalAgentConfigs(root),
    });
    return true;
  }
  if (path === "/host-config/routing" || path === "/api/v1/settings/routing") {
    if (method !== "GET" && method !== "POST" && method !== "PUT") {
      sendMethodNotAllowed(response, ["GET", "POST", "PUT"]);
      return true;
    }
    return handleRoutingRoute(request, response, method, hostDir);
  }
  if (path === "/host-config/ollama" || path === "/api/v1/settings/ollama") {
    if (method !== "GET") {
      sendMethodNotAllowed(response, ["GET"]);
      return true;
    }
    const baseUrl = makeModelRoutingStore(hostDir).read().ollamaBaseUrl;
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: await discoverOllamaModels(baseUrl),
    });
    return true;
  }
  const scheduleItemMatch = /^\/api\/v1\/settings\/schedules\/([^/]+)$/u.exec(
    path,
  );
  if (scheduleItemMatch !== null) {
    if (method !== "PUT" && method !== "DELETE") {
      sendMethodNotAllowed(response, ["PUT", "DELETE"]);
      return true;
    }
    const decodedId = safeDecodePathSegment(scheduleItemMatch[1] ?? "");
    const id = decodedId?.trim() ?? "";
    if (decodedId === null || id.length === 0) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "schedule id is invalid",
          },
        ),
      );
      return true;
    }
    const scheduleStore = makeCronScheduleStore(hostDir);
    if (method === "DELETE") {
      const schedules = scheduleStore.remove(id);
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { deleted: true, id, schedules },
      });
      return true;
    }
    const read = await readPlatformJsonObject(request, response);
    if (!read.ok) return true;
    const body = read.body as {
      readonly name?: string;
      readonly workspaceId?: string;
      readonly cronExpression?: string;
      readonly prompt?: string;
      readonly enabled?: boolean;
    };
    if (
      typeof body.cronExpression !== "string" ||
      typeof body.prompt !== "string"
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "cronExpression and prompt are required",
          },
        ),
      );
      return true;
    }
    scheduleStore.upsert({
      id,
      name: body.name ?? "Scheduled task",
      workspaceId: body.workspaceId ?? "root",
      cronExpression: body.cronExpression,
      prompt: body.prompt,
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
    });
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: { schedules: scheduleStore.list() },
    });
    return true;
  }
  if (
    path === "/host-config/schedules" ||
    path === "/api/v1/settings/schedules"
  ) {
    if (method !== "GET" && method !== "POST") {
      sendMethodNotAllowed(response, ["GET", "POST"]);
      return true;
    }
    return handleSchedulesRoute(request, response, method, hostDir);
  }
  if (path === "/host-workspace/git-pr") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleGitPrRoute(request, response);
  }
  if (path === "/host-workspace/arena") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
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
  }
  if (path === "/host-workspace/evals") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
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
  }

  return false;
};
