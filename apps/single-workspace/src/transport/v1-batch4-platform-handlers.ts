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
import { Effect } from "effect";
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
import { queryGlobalSearch } from "./search.js";
import { readJsonBody, sendJson, type V1TransportConfig } from "./v1-routes.js";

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
  try {
    const rows = await Effect.runPromise(
      config.sql.unsafe<{ readonly resource_boundary: string }>(
        "SELECT resource_boundary FROM workspaces WHERE workspace_id = ? LIMIT 1",
        [workspaceId],
      ),
    );
    const raw = rows[0]?.resource_boundary;
    if (typeof raw !== "string") return null;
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
  const body = (await readJsonBody(request)) as
    | {
        readonly action?: "list" | "create" | "restore" | "branch";
        readonly workspaceId?: string;
        readonly label?: string;
        readonly filePaths?: ReadonlyArray<string>;
        readonly checkpointId?: string;
        readonly branchName?: string;
      }
    | null
    | undefined;
  const workspaceId = body?.workspaceId ?? "";
  if (workspaceId.length === 0) {
    sendJson(response, 400, {
      ok: false,
      problem: makeProblem(
        "transport/invalid-request",
        "validation",
        "non-retryable",
      ),
    });
    return true;
  }
  if (body?.action === "create") {
    const root = await resolveWorkspaceRoot(config, workspaceId);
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
    const root = await resolveWorkspaceRoot(config, workspaceId);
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
  const body = (await readJsonBody(request)) as
    | {
        readonly action?: "get" | "update";
        readonly workspaceId?: string;
        readonly activeFile?: string;
        readonly selectionText?: string;
        readonly cursorLine?: number;
        readonly openFiles?: ReadonlyArray<string>;
      }
    | null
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

const handleMemoryRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hostDir: string,
): Promise<boolean> => {
  const memoryStore = makeProjectMemoryStore(hostDir);
  if (method === "POST") {
    const body = (await readJsonBody(request)) as
      | {
          readonly action?: "upsert" | "remove" | "list";
          readonly id?: string;
          readonly category?: ProjectMemoryEntryDto["category"];
          readonly title?: string;
          readonly content?: string;
        }
      | null
      | undefined;
    if (body?.action === "remove" && typeof body.id === "string") {
      memoryStore.remove(body.id);
    } else if (body?.action === "upsert" && typeof body.content === "string") {
      memoryStore.upsert({
        ...(typeof body.id === "string" ? { id: body.id } : {}),
        category: body.category ?? "convention",
        title: body.title ?? "Learned guidance",
        content: body.content,
      });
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
  if (method === "POST") {
    const body = (await readJsonBody(request)) as
      | Partial<ModelRoutingConfigDto>
      | null
      | undefined;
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
    const body = (await readJsonBody(request)) as
      | {
          readonly action?: "upsert" | "remove";
          readonly id?: string;
          readonly name?: string;
          readonly workspaceId?: string;
          readonly cronExpression?: string;
          readonly prompt?: string;
          readonly enabled?: boolean;
        }
      | null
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
  const body = (await readJsonBody(request)) as
    | {
        readonly owner?: string;
        readonly repo?: string;
        readonly title?: string;
        readonly body?: string;
        readonly head?: string;
        readonly base?: string;
        readonly token?: string;
      }
    | null
    | undefined;
  if (
    !body?.owner ||
    !body.repo ||
    !body.title ||
    !body.head ||
    !body.base ||
    !body.token
  ) {
    sendJson(response, 400, {
      ok: false,
      problem: makeProblem(
        "transport/invalid-request",
        "validation",
        "non-retryable",
      ),
    });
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
  } catch (error) {
    sendJson(response, 502, {
      ok: false,
      problem: makeProblem("git/pr-failed", "unavailable", "retryable", {
        detail: error instanceof Error ? error.message : String(error),
      }),
    });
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
  BATCH4_PATHS.has(path);

export const handleBatch4PlatformRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const hostDir = resolveHostConfigDir(config);

  if (
    path === "/host-workspace/global-search" ||
    path === "/api/v1/global-search"
  ) {
    const body =
      method === "POST"
        ? ((await readJsonBody(request)) as
            | { readonly query?: string; readonly projectId?: string }
            | null
            | undefined)
        : undefined;
    const result = await queryGlobalSearch(config.sql, body?.query ?? "", {
      ...(typeof body?.projectId === "string"
        ? { projectId: body.projectId }
        : {}),
    });
    sendJson(response, 200, { ok: true, status: 200, body: result });
    return true;
  }

  if (path === "/host-workspace/checkpoints" && method === "POST") {
    return handleCheckpointsRoute(request, response, config);
  }
  if (path === "/host-workspace/ide-bridge" && method === "POST") {
    return handleIdeBridgeRoute(request, response);
  }
  if (path === "/host-config/memory" || path === "/api/v1/settings/memory") {
    return handleMemoryRoute(request, response, method, hostDir);
  }
  if (
    (path === "/host-config/migrate" || path === "/api/v1/settings/migrate") &&
    method === "POST"
  ) {
    const body = (await readJsonBody(request)) as
      | { readonly workspaceId?: string }
      | null
      | undefined;
    const root =
      typeof body?.workspaceId === "string"
        ? ((await resolveWorkspaceRoot(config, body.workspaceId)) ?? hostDir)
        : hostDir;
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: migrateExternalAgentConfigs(root),
    });
    return true;
  }
  if (path === "/host-config/routing" || path === "/api/v1/settings/routing") {
    return handleRoutingRoute(request, response, method, hostDir);
  }
  if (path === "/host-config/ollama" || path === "/api/v1/settings/ollama") {
    const baseUrl = makeModelRoutingStore(hostDir).read().ollamaBaseUrl;
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: await discoverOllamaModels(baseUrl),
    });
    return true;
  }
  if (
    path === "/host-config/schedules" ||
    path === "/api/v1/settings/schedules"
  ) {
    return handleSchedulesRoute(request, response, method, hostDir);
  }
  if (path === "/host-workspace/git-pr" && method === "POST") {
    return handleGitPrRoute(request, response);
  }
  if (path === "/host-workspace/arena" && method === "POST") {
    const body = (await readJsonBody(request)) as
      | { readonly candidates?: ReadonlyArray<ArenaCandidateInput> }
      | null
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
  if (path === "/host-workspace/evals" && method === "POST") {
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
