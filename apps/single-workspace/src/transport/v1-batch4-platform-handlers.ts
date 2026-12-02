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

export const isBatch4PlatformRoute = (path: string): boolean =>
  path === "/host-workspace/global-search" ||
  path === "/host-workspace/checkpoints" ||
  path === "/host-workspace/ide-bridge" ||
  path === "/host-workspace/git-pr" ||
  path === "/host-workspace/arena" ||
  path === "/host-workspace/evals" ||
  path === "/host-config/memory" ||
  path === "/host-config/migrate" ||
  path === "/host-config/routing" ||
  path === "/host-config/ollama" ||
  path === "/host-config/schedules" ||
  path === "/api/v1/global-search" ||
  path === "/api/v1/settings/routing" ||
  path === "/api/v1/settings/ollama" ||
  path === "/api/v1/settings/schedules" ||
  path === "/api/v1/settings/memory" ||
  path === "/api/v1/settings/migrate";

export const handleBatch4PlatformRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const hostDir = resolveHostConfigDir(config);
  const routingStore = makeModelRoutingStore(hostDir);
  const scheduleStore = makeCronScheduleStore(hostDir);

  // 1. Global Search (Cmd+K)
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

  // 2. Step Checkpoints (/undo) & Conversation Branching
  if (path === "/host-workspace/checkpoints" && method === "POST") {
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
  }

  // 3. IDE Companion Bridge
  if (path === "/host-workspace/ide-bridge" && method === "POST") {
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
  }

  // 4. Project Memory (/learn)
  if (path === "/host-config/memory" || path === "/api/v1/settings/memory") {
    const memoryStore = makeProjectMemoryStore(hostDir);
    if (method === "GET") {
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
      } else if (
        body?.action === "upsert" &&
        typeof body.content === "string"
      ) {
        memoryStore.upsert({
          ...(typeof body.id === "string" ? { id: body.id } : {}),
          category: body.category ?? "convention",
          title: body.title ?? "Learned guidance",
          content: body.content,
        });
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
    }
  }

  // 5. External Agent Config Migration (.claude/.cursor/.codex -> .arbor)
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
    const result = migrateExternalAgentConfigs(root);
    sendJson(response, 200, { ok: true, status: 200, body: result });
    return true;
  }

  // 6. Role-Based Model Routing
  if (path === "/host-config/routing" || path === "/api/v1/settings/routing") {
    if (method === "GET") {
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: routingStore.read(),
      });
      return true;
    }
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
  }

  // 7. Ollama Local Auto-Discovery
  if (path === "/host-config/ollama" || path === "/api/v1/settings/ollama") {
    const baseUrl = routingStore.read().ollamaBaseUrl;
    const discovered = await discoverOllamaModels(baseUrl);
    sendJson(response, 200, { ok: true, status: 200, body: discovered });
    return true;
  }

  // 8. Cron Schedules
  if (
    path === "/host-config/schedules" ||
    path === "/api/v1/settings/schedules"
  ) {
    if (method === "GET") {
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { schedules: scheduleStore.list() },
      });
      return true;
    }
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
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { schedules: scheduleStore.list() },
      });
      return true;
    }
  }

  // 9. Git/PR Workflow
  if (path === "/host-workspace/git-pr" && method === "POST") {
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
  }

  // 10. Best-of-N Arena Candidate Ranking
  if (path === "/host-workspace/arena" && method === "POST") {
    const body = (await readJsonBody(request)) as
      | { readonly candidates?: ReadonlyArray<ArenaCandidateInput> }
      | null
      | undefined;
    const ranked = rankArenaCandidates(
      Array.isArray(body?.candidates) ? body.candidates : [],
    );
    sendJson(response, 200, { ok: true, status: 200, body: { ranked } });
    return true;
  }

  // 11. Benchmark Eval Harness Runner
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
