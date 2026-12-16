import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { WorkspaceIdSchema } from "@arbor/api-contracts";
import { newUuid7 } from "@arbor/application";
import {
  ExecutionId,
  parse,
  VerificationId,
  WorkId,
  WorkRevision,
  type WorkspaceId,
} from "@arbor/domain";
import {
  ClockLive,
  makeTransactionPortLive,
  WorkspaceRepositoryLive,
} from "@arbor/persistence-sqlite";
import {
  TransactionPort,
  type TransactionPortService,
  WorkspaceRepository,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { createVerificationInputCopy } from "@arbor/sandbox-local";
import { Effect, Exit, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { makeDaemonWorkspaceDiffProvider } from "../runtime/work-diff-provider.js";
import { loadAncestorWorkspaceTreePaths } from "../sandbox/dependency-overlays.js";
import {
  ensureVerificationRuntimeParentDirectory,
  registerActiveVerificationRun,
  resolveVerificationRuntimeDirectory,
  unregisterActiveVerificationRun,
} from "../sandbox/verification-runtime-directory.js";
import {
  computeChildChangesetForWorkspace,
  resolveWorkspaceTreePath,
} from "../sandbox/workspace-isolation-materializer.js";
import { mergeChildWorkspaceToParent } from "../sandbox/workspace-merge-service.js";
import type {
  WorkspaceVerifyAgentResult,
  WorkspaceVerifyAgentRunner,
  WorkspaceVerifySummaryCode,
} from "../sandbox/workspace-verify-agent.js";
import {
  loadWorkspaceVerifyReport,
  saveWorkspaceVerifyReport,
  type WorkspaceVerifyReport,
} from "../sandbox/workspace-verify-report-store.js";
import { resolveVerificationRuntimeDirectory as resolveRuntimeContextVerificationDir } from "../settings/runtime-context.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  authorizeV1,
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import {
  runCommandInSandboxCopy,
  type WorkspaceVerifyCommandResult,
  type WorkspaceVerifyCommandRunner,
} from "./v1-workspace-verify-sandbox.js";

export type {
  WorkspaceVerifyAgentResult,
  WorkspaceVerifyAgentRunner,
  WorkspaceVerifyCommandResult,
  WorkspaceVerifyCommandRunner,
  WorkspaceVerifyReport,
  WorkspaceVerifySummaryCode,
};

const MERGE_TO_PARENT_PATTERN =
  /^\/api\/v1\/workspaces\/([^/]+)\/merge-to-parent$/u;
const WORKSPACE_VERIFY_PATTERN = /^\/api\/v1\/workspaces\/([^/]+)\/verify$/u;

export const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;
export const DEFAULT_AGENT_VERIFY_TIMEOUT_MS = 480_000;
export const MAX_VERIFY_TIMEOUT_MS = 600_000;
const MAX_VERIFY_COMMAND_LENGTH = 2000;
const MAX_VERIFY_OUTPUT_CHARS = 16_000;

const clipOutput = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_VERIFY_OUTPUT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_VERIFY_OUTPUT_CHARS)}\n...[output truncated]`;
};

const loadVerifyReport = (
  workspaceId: WorkspaceId,
  config: V1TransportConfig,
): WorkspaceVerifyReport | undefined =>
  loadWorkspaceVerifyReport(workspaceId, {
    databaseFile: config.databaseFile,
    cache: config.workspaceVerifyCache,
  });

const saveVerifyReport = (
  workspaceId: WorkspaceId,
  report: WorkspaceVerifyReport,
  config: V1TransportConfig,
): void => {
  saveWorkspaceVerifyReport(workspaceId, report, {
    databaseFile: config.databaseFile,
    cache: config.workspaceVerifyCache,
  });
};

export const isWorkspaceMergeToParentRoute = (path: string): boolean =>
  MERGE_TO_PARENT_PATTERN.test(path);

export const isWorkspaceVerifyRoute = (path: string): boolean =>
  WORKSPACE_VERIFY_PATTERN.test(path);

const resolveRepoAndTx = async (
  config: V1TransportConfig,
): Promise<{
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly tx: TransactionPortService;
} | null> => {
  if (config.workspaces !== undefined && config.tx !== undefined) {
    return { workspaces: config.workspaces, tx: config.tx };
  }
  if (config.sql === undefined) return null;
  const baseLayer = Layer.merge(
    Layer.succeed(SqlClient, config.sql),
    ClockLive,
  );
  const txLayer = Layer.provide(makeTransactionPortLive(), baseLayer);
  const wsLayer = Layer.provide(WorkspaceRepositoryLive, baseLayer);
  return await Effect.runPromise(
    Effect.gen(function* () {
      const tx = yield* TransactionPort;
      const workspaces = yield* WorkspaceRepository;
      return { workspaces, tx };
    }).pipe(Effect.provide(Layer.merge(txLayer, wsLayer))),
  );
};

const handleMergeToParent = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: WorkspaceId,
  config: V1TransportConfig,
): Promise<void> => {
  const bodyRead = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!bodyRead.ok) return;
  const body = (bodyRead.body ?? {}) as { readonly allowOutOfScope?: unknown };
  const allowOutOfScope = body.allowOutOfScope === true;

  const deps = await resolveRepoAndTx(config);
  if (deps === null) {
    sendProblem(
      response,
      makeProblem("transport/unavailable", "unavailable", "retryable", {
        detail: "Workspace persistence unavailable",
      }),
    );
    return;
  }

  const outcome = await mergeChildWorkspaceToParent({
    childWorkspaceId: workspaceId,
    allowOutOfScope,
    workspaces: deps.workspaces,
    tx: deps.tx,
    blobs: config.blobs,
    sql: config.sql,
  });

  if (!outcome.ok) {
    switch (outcome.error._tag) {
      case "NotFound":
        sendProblem(
          response,
          makeProblem("workspace/not-found", "not-found", "non-retryable", {
            workspaceId,
          }),
        );
        return;
      case "NotActive":
        sendProblem(
          response,
          makeProblem("workspace/not-active", "conflict", "non-retryable", {
            workspaceId,
            lifecycle: outcome.error.lifecycle,
          }),
        );
        return;
      case "NotChild":
      case "NotDirectChild":
        sendProblem(
          response,
          makeProblem(
            "workspace/not-child",
            "invalid-request",
            "non-retryable",
            {
              workspaceId,
              detail: "Root Workspace cannot merge to a parent Workspace",
            },
          ),
        );
        return;
      case "NotIsolated":
        sendProblem(
          response,
          makeProblem("workspace/not-isolated", "conflict", "non-retryable", {
            workspaceId,
            detail: "Child Workspace does not have an isolated execution root",
          }),
        );
        return;
    }
  }

  sendJson(response, 200, { ok: true, status: 200, body: outcome.result });
};

const resolveVerifyRuntimeDir = (config: V1TransportConfig): string => {
  if (
    typeof config.verificationRuntimeDirectory === "string" &&
    config.verificationRuntimeDirectory.trim().length > 0
  ) {
    return config.verificationRuntimeDirectory;
  }
  if (
    typeof config.databaseFile === "string" &&
    config.databaseFile.trim().length > 0 &&
    config.databaseFile !== ":memory:"
  ) {
    return resolveRuntimeContextVerificationDir(config.databaseFile);
  }
  return resolveVerificationRuntimeDirectory();
};

const handleReadWorkspaceCheckReport = async (
  response: ServerResponse,
  workspaceId: WorkspaceId,
  config: V1TransportConfig,
): Promise<void> => {
  const deps = await resolveRepoAndTx(config);
  if (deps !== null) {
    const wsOpt = await Effect.runPromise(
      deps.tx.transact(deps.workspaces.findById(workspaceId)),
    );
    if (Option.isNone(wsOpt)) {
      sendProblem(
        response,
        makeProblem("workspace/not-found", "not-found", "non-retryable", {
          workspaceId,
        }),
      );
      return;
    }
  }
  const cached = loadVerifyReport(workspaceId, config);
  const body: WorkspaceVerifyReport = cached ?? {
    workspaceId,
    status: "Unknown",
    summaryCode: "NotRun",
    command: null,
    exitCode: null,
    summary: "No verification has been run for this workspace yet.",
    output: "",
    changedPaths: [],
    checkedAt: null,
  };
  sendJson(response, 200, { ok: true, status: 200, body });
};

const handleRunWorkspaceCheck = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: WorkspaceId,
  config: V1TransportConfig,
): Promise<void> => {
  const bodyRead = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!bodyRead.ok) return;
  const rawBody = (bodyRead.body ?? {}) as {
    readonly command?: unknown;
    readonly mode?: unknown;
    readonly timeoutMs?: unknown;
  };
  let requestedMode: "agent" | "command" | undefined;
  if (rawBody.mode !== undefined && rawBody.mode !== null) {
    if (rawBody.mode !== "agent" && rawBody.mode !== "command") {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: 'mode must be "agent" or "command"',
          },
        ),
      );
      return;
    }
    requestedMode = rawBody.mode;
  }
  let requestedCommand: string | null = null;
  if (rawBody.command !== undefined && rawBody.command !== null) {
    if (
      typeof rawBody.command !== "string" ||
      rawBody.command.trim().length === 0 ||
      rawBody.command.length > MAX_VERIFY_COMMAND_LENGTH
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "command must be a non-empty string up to 2000 characters",
          },
        ),
      );
      return;
    }
    requestedCommand = rawBody.command.trim();
  }
  const effectiveMode: "agent" | "command" =
    requestedMode === "agent"
      ? "agent"
      : requestedCommand !== null
        ? "command"
        : "agent";
  const defaultTimeoutMs =
    effectiveMode === "agent"
      ? DEFAULT_AGENT_VERIFY_TIMEOUT_MS
      : DEFAULT_VERIFY_TIMEOUT_MS;
  const timeoutMs =
    typeof rawBody.timeoutMs === "number" &&
    Number.isFinite(rawBody.timeoutMs) &&
    rawBody.timeoutMs >= 1_000
      ? Math.min(Math.floor(rawBody.timeoutMs), MAX_VERIFY_TIMEOUT_MS)
      : defaultTimeoutMs;

  const deps = await resolveRepoAndTx(config);
  if (deps === null) {
    sendProblem(
      response,
      makeProblem("transport/unavailable", "unavailable", "retryable", {
        detail: "Workspace persistence unavailable",
      }),
    );
    return;
  }

  const wsOpt = await Effect.runPromise(
    deps.tx.transact(deps.workspaces.findById(workspaceId)),
  );
  if (Option.isNone(wsOpt)) {
    sendProblem(
      response,
      makeProblem("workspace/not-found", "not-found", "non-retryable", {
        workspaceId,
      }),
    );
    return;
  }
  const workspace = wsOpt.value;
  if (workspace.lifecycle !== "Active") {
    sendProblem(
      response,
      makeProblem("workspace/not-active", "conflict", "non-retryable", {
        workspaceId,
        lifecycle: workspace.lifecycle,
      }),
    );
    return;
  }
  const treePath = resolveWorkspaceTreePath(workspace);
  if (treePath === null || !existsSync(treePath)) {
    sendProblem(
      response,
      makeProblem("workspace/tree-unavailable", "conflict", "non-retryable", {
        workspaceId,
      }),
    );
    return;
  }

  let changedPaths: ReadonlyArray<string> = [];
  if (workspace.parentWorkspaceId !== null) {
    const cs = await Effect.runPromise(
      computeChildChangesetForWorkspace({ childWorkspace: workspace }),
    );
    changedPaths = cs?.changedPaths ?? [];
  } else if (config.sql !== undefined) {
    const diff = await (
      config.workspaceDiffProvider ??
      makeDaemonWorkspaceDiffProvider(config.sql)
    )(workspaceId);
    changedPaths = diff?.files.map((f) => f.path) ?? [];
  }

  const ancestorSourceRoots =
    workspace.parentWorkspaceId !== null
      ? await Effect.runPromise(
          deps.tx
            .transact(
              loadAncestorWorkspaceTreePaths(deps.workspaces, workspace),
            )
            .pipe(
              Effect.catchTag("TransactionOperationalFailure", () =>
                Effect.succeed([]),
              ),
            ),
        )
      : [];
  const sourceRoots = [treePath, ...ancestorSourceRoots];

  const runtimeDirectory = resolveVerifyRuntimeDir(config);
  ensureVerificationRuntimeParentDirectory(runtimeDirectory);
  const runSeed = `${workspaceId}:${randomUUID()}`;
  const binding = {
    verificationId: parse(VerificationId)(
      `ver_${newUuid7("workspace-verify", runSeed)}`,
    ),
    executionId: parse(ExecutionId)(
      `exe_${newUuid7("workspace-verify-exec", runSeed)}`,
    ),
    projectId: workspace.projectId,
    workspaceId,
    // Ephemeral binding identifier only; never persisted to `works`.
    workId: parse(WorkId)(
      `wrk_${newUuid7("workspace-verify-ephemeral", runSeed)}`,
    ),
    targetWorkRevision: parse(WorkRevision)(0),
  };

  const checkedAt = new Date().toISOString();
  const verificationRunId = String(binding.verificationId);
  let report: WorkspaceVerifyReport;
  let copy: Awaited<ReturnType<typeof createVerificationInputCopy>> | undefined;
  registerActiveVerificationRun(verificationRunId);
  try {
    copy = await createVerificationInputCopy({
      sourceDirectory: treePath,
      runtimeDirectory,
      binding,
    });

    if (effectiveMode === "agent") {
      const agentResult =
        config.workspaceVerifyAgentRunner !== undefined
          ? await config.workspaceVerifyAgentRunner({
              workspaceId,
              workspaceName: workspace.name,
              purpose: workspace.responsibilityDefinition.purpose,
              copyRootPath: copy.rootPath,
              sourceRoots,
              changedPaths,
              timeoutMs,
            })
          : null;
      if (agentResult !== null) {
        report = {
          workspaceId,
          status: agentResult.status,
          summaryCode: agentResult.summaryCode,
          mode: "agent",
          command: null,
          exitCode: agentResult.exitCode ?? null,
          summary: agentResult.summary,
          output: clipOutput(agentResult.output),
          changedPaths,
          checkedAt,
        };
      } else {
        report = {
          workspaceId,
          status: "Unknown",
          summaryCode: "NoCheckConfigured",
          mode: "agent",
          command: null,
          exitCode: null,
          summary:
            "No verification command or independent verifier agent is configured; no checks were executed.",
          output: clipOutput(
            [
              `Snapshot digest: ${copy.inputDigest}`,
              changedPaths.length === 0
                ? "Changed files: none"
                : `Changed files (${changedPaths.length}):\n${changedPaths.map((p) => `- ${p}`).join("\n")}`,
            ].join("\n"),
          ),
          changedPaths,
          checkedAt,
        };
      }
    } else {
      const command = requestedCommand as string;
      const runResult: WorkspaceVerifyCommandResult =
        config.workspaceVerifyCommandRunner !== undefined
          ? await config.workspaceVerifyCommandRunner({
              workspaceId,
              copyRootPath: copy.rootPath,
              command,
              timeoutMs,
              sourceRoots,
            })
          : config.sandboxProcessPort !== undefined
            ? await runCommandInSandboxCopy({
                sandboxProcessPort: config.sandboxProcessPort,
                workspaceId,
                copyRootPath: copy.rootPath,
                command,
                timeoutMs,
                sourceRoots,
              })
            : {
                status: "Unavailable",
                exitCode: null,
                timedOut: false,
                stdout: "",
                stderr: "",
                reason:
                  "Isolated sandbox command runner is unavailable on this host",
              };

      const combinedOutput = clipOutput(
        [runResult.stdout, runResult.stderr]
          .filter((part) => part.trim().length > 0)
          .join("\n"),
      );
      if (runResult.status === "Unavailable") {
        report = {
          workspaceId,
          status: "Unknown",
          summaryCode: "Unavailable",
          mode: "command",
          command,
          exitCode: null,
          summary:
            runResult.reason ??
            "Isolated sandbox verification runner unavailable.",
          output: combinedOutput,
          changedPaths,
          checkedAt,
        };
      } else if (runResult.timedOut) {
        report = {
          workspaceId,
          status: "Fail",
          summaryCode: "Timeout",
          mode: "command",
          command,
          exitCode: runResult.exitCode,
          summary: `Verification command timed out after ${timeoutMs}ms.`,
          output: combinedOutput,
          changedPaths,
          checkedAt,
        };
      } else if (runResult.exitCode === 0) {
        report = {
          workspaceId,
          status: "Pass",
          summaryCode: "Passed",
          mode: "command",
          command,
          exitCode: 0,
          summary: `Verification command passed in isolated temporary copy (${changedPaths.length} changed file(s)).`,
          output: combinedOutput,
          changedPaths,
          checkedAt,
        };
      } else {
        report = {
          workspaceId,
          status: "Fail",
          summaryCode: "Failed",
          mode: "command",
          command,
          exitCode: runResult.exitCode,
          summary: `Verification command failed with exit code ${String(runResult.exitCode)}.`,
          output: combinedOutput,
          changedPaths,
          checkedAt,
        };
      }
    }
  } catch (error) {
    report = {
      workspaceId,
      status: "Unknown",
      summaryCode: "PreparationFailed",
      mode: effectiveMode,
      command: requestedCommand,
      exitCode: null,
      summary: `Isolated temporary-copy preparation failed: ${error instanceof Error ? error.message : String(error)}`,
      output: "",
      changedPaths,
      checkedAt,
    };
  } finally {
    if (copy !== undefined) {
      await copy.dispose().catch(() => undefined);
    }
    unregisterActiveVerificationRun(verificationRunId);
  }

  saveVerifyReport(workspaceId, report, config);
  sendJson(response, 200, { ok: true, status: 200, body: report });
};

const resolveRouteWorkspaceId = async (
  rawWorkspaceId: string,
  request: IncomingMessage,
  response: ServerResponse,
  config: V1TransportConfig,
  options?: { readonly alreadyAuthorized?: boolean },
): Promise<WorkspaceId | null> => {
  if (options?.alreadyAuthorized !== true) {
    const principal = await authorizeV1(request, response, config);
    if (principal === null) return null;
  }

  const decodedId = safeDecodePathSegment(rawWorkspaceId);
  if (
    decodedId === null ||
    !Exit.isSuccess(Schema.decodeUnknownExit(WorkspaceIdSchema)(decodedId))
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
      }),
    );
    return null;
  }
  return decodedId as WorkspaceId;
};

export const handleWorkspaceMergeToParentRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
  options?: { readonly alreadyAuthorized?: boolean },
): Promise<boolean> => {
  const match = MERGE_TO_PARENT_PATTERN.exec(path);
  if (match === null) return false;

  const workspaceId = await resolveRouteWorkspaceId(
    match[1] ?? "",
    request,
    response,
    config,
    options,
  );
  if (workspaceId === null) return true;

  if (method.toUpperCase() !== "POST") {
    sendMethodNotAllowed(response, ["POST"]);
    return true;
  }
  await handleMergeToParent(request, response, workspaceId, config);
  return true;
};

export const handleWorkspaceVerifyRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
  options?: { readonly alreadyAuthorized?: boolean },
): Promise<boolean> => {
  const match = WORKSPACE_VERIFY_PATTERN.exec(path);
  if (match === null) return false;

  const workspaceId = await resolveRouteWorkspaceId(
    match[1] ?? "",
    request,
    response,
    config,
    options,
  );
  if (workspaceId === null) return true;

  const m = method.toUpperCase();
  if (m === "GET") {
    await handleReadWorkspaceCheckReport(response, workspaceId, config);
    return true;
  }
  if (m === "POST") {
    await handleRunWorkspaceCheck(request, response, workspaceId, config);
    return true;
  }
  sendMethodNotAllowed(response, ["GET", "POST"]);
  return true;
};
