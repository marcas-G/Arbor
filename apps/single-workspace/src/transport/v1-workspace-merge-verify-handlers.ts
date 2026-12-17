import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { WorkspaceIdSchema } from "@arbor/api-contracts";
import {
  newUuid7,
  type StartWorkspaceVerificationPayload,
  type StartWorkspaceVerificationResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  type Actor,
  type CommandId,
  ExecutionId,
  parse,
  startVerification,
  VerificationId,
  type VerificationMission,
  type VerificationVerdict,
  WorkRevision,
  type WorkspaceId,
} from "@arbor/domain";
import { createVerificationInputCopy } from "@arbor/sandbox-local";
import { Effect, Exit, Option, Schema } from "effect";
import {
  computeWorkspaceChangesetDigest,
  detectSafePreflightCommands,
} from "../production/delivery-gate.js";
import { loadAncestorWorkspaceTreePaths } from "../sandbox/dependency-overlays.js";
import {
  ensureVerificationRuntimeParentDirectory,
  registerActiveVerificationRun,
  unregisterActiveVerificationRun,
} from "../sandbox/verification-runtime-directory.js";
import { resolveWorkspaceTreePath } from "../sandbox/workspace-isolation-materializer.js";
import { mergeChildWorkspaceToParent } from "../sandbox/workspace-merge-service.js";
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
  clipOutput,
  persistCommandVerificationRecord,
  projectVerificationToDto,
  readChangedPathsForWorkspace,
  resolveVerifyDeps,
  resolveVerifyRuntimeDir,
} from "./v1-workspace-verify-helpers.js";
import {
  runCommandInSandboxCopy,
  type WorkspaceVerifyCommandResult,
  type WorkspaceVerifyCommandRunner,
} from "./v1-workspace-verify-sandbox.js";

export type { WorkspaceVerifyCommandResult, WorkspaceVerifyCommandRunner };

const MERGE_TO_PARENT_PATTERN =
  /^\/api\/v1\/workspaces\/([^/]+)\/merge-to-parent$/u;
const WORKSPACE_VERIFY_PATTERN = /^\/api\/v1\/workspaces\/([^/]+)\/verify$/u;

export const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;
export const DEFAULT_AGENT_VERIFY_TIMEOUT_MS = 480_000;
export const MAX_VERIFY_TIMEOUT_MS = 600_000;
const MAX_VERIFY_COMMAND_LENGTH = 2000;

export const isWorkspaceMergeToParentRoute = (path: string): boolean =>
  MERGE_TO_PARENT_PATTERN.test(path);

export const isWorkspaceVerifyRoute = (path: string): boolean =>
  WORKSPACE_VERIFY_PATTERN.test(path);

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

  const deps = await resolveVerifyDeps(config);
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

const handleReadWorkspaceCheckReport = async (
  response: ServerResponse,
  workspaceId: WorkspaceId,
  config: V1TransportConfig,
): Promise<void> => {
  const deps = await resolveVerifyDeps(config);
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
  const changedPaths = await readChangedPathsForWorkspace(wsOpt.value, config);
  const history =
    deps.verifications.listByWorkspace !== undefined
      ? await Effect.runPromise(
          deps.tx.transact(deps.verifications.listByWorkspace(workspaceId, 20)),
        )
      : [];
  const body = await projectVerificationToDto(
    workspaceId,
    history,
    changedPaths,
    config,
  );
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
    readonly force?: unknown;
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
          { detail: 'mode must be "agent" or "command"' },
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
  const force = rawBody.force === true;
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

  const deps = await resolveVerifyDeps(config);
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

  const changedPaths = await readChangedPathsForWorkspace(workspace, config);
  const changesetDigest = computeWorkspaceChangesetDigest(treePath);
  const runSeed = `${workspaceId}:${randomUUID()}`;
  const verificationId = parse(VerificationId)(
    `ver_${newUuid7("workspace-verify", runSeed)}`,
  );
  const verifierExecutionId = parse(ExecutionId)(
    `exe_${newUuid7("workspace-verify-exec", runSeed)}`,
  );

  // Standard (AI Independent Verifier): enqueue canonical SQLite Verification
  // through CommandGateway and return immediately while the daemon runs it.
  if (effectiveMode === "agent") {
    const preflightCommands = detectSafePreflightCommands(treePath);
    const missionSnapshot: VerificationMission = {
      goal: `Independently verify workspace ${workspace.name} changes in an isolated copy.`,
      criteria: [
        {
          criterionId: "workspace-correctness",
          requirement: `Verify that changes satisfy workspace responsibility (${workspace.responsibilityDefinition.purpose}) and pass relevant checks with no regressions.`,
          required: true,
        },
      ],
      riskRequirements: [
        "Inspect and execute checks strictly inside the isolated temporary copy; never modify producer source.",
        "Fail ONLY for objective, falsifiable defects (failing tests/build, unmet stated requirements, broken behavior). Never fail for subjective style preferences.",
      ],
      ...(preflightCommands.length > 0 ? { preflightCommands } : {}),
    };

    if (config.gateway !== undefined && config.principal !== undefined) {
      const commandId =
        `cmd_${newUuid7("ws-verify-cmd", runSeed)}` as CommandId;
      const actor = String(config.principal) as Actor;
      const issuedAt = new Date().toISOString();
      const payload: StartWorkspaceVerificationPayload = {
        verificationId,
        workspaceId,
        triggerKind: "HumanManual",
        tier: "Standard",
        missionSnapshot,
        verifierExecutionId,
        changesetDigest,
        force,
      };
      const receipt = await Effect.runPromise(
        config.gateway.execute<
          StartWorkspaceVerificationPayload,
          StartWorkspaceVerificationResult
        >(
          {
            commandType: "StartWorkspaceVerification",
            commandId,
            projectId: workspace.projectId,
            actor,
            issuedAt,
            payload,
          },
          {
            _tag: "System",
            principal: config.principal,
            causationRef: `http-workspace-verify:${workspaceId}`,
          },
          {
            _tag: "StartWorkspaceVerificationAuthority",
            principal: config.principal,
            commandId,
            semanticRequestFingerprint: semanticRequestFingerprint({
              commandType: "StartWorkspaceVerification",
              projectId: workspace.projectId,
              actor,
              schemaVersion: "1",
              payload,
            }),
            projectId: workspace.projectId,
            targetWorkspaceId: workspaceId,
            triggerKind: "HumanManual",
          },
        ),
      );
      if (
        receipt.resolution._tag === "Committed" &&
        receipt.resolution.result.state === "Open"
      ) {
        void config.triggerVerifySpawn?.();
      }
    } else {
      const existingOpen =
        deps.verifications.findOpenByWorkspace !== undefined
          ? await Effect.runPromise(
              deps.tx.transact(
                deps.verifications.findOpenByWorkspace(workspaceId),
              ),
            )
          : Option.none();
      if (Option.isNone(existingOpen)) {
        const cachedPass =
          !force &&
          changesetDigest !== null &&
          deps.verifications.findLatestPassedByWorkspaceAndDigest !== undefined
            ? await Effect.runPromise(
                deps.tx.transact(
                  deps.verifications.findLatestPassedByWorkspaceAndDigest(
                    workspaceId,
                    changesetDigest,
                  ),
                ),
              )
            : Option.none();
        if (Option.isNone(cachedPass)) {
          const started = startVerification({
            verificationId,
            workId: null,
            ownerWorkspaceId: workspaceId,
            targetWorkRevision: parse(WorkRevision)(0),
            missionSnapshot,
            verificationExecutionIds: [verifierExecutionId],
            triggerKind: "HumanManual",
            verificationTier: "Standard",
            changesetDigest,
          });
          await Effect.runPromise(
            deps.tx.transact(
              deps.verifications.insert(
                started,
                workspace.projectId,
                workspaceId,
              ),
            ),
          );
        }
      }
    }

    const history =
      deps.verifications.listByWorkspace !== undefined
        ? await Effect.runPromise(
            deps.tx.transact(
              deps.verifications.listByWorkspace(workspaceId, 20),
            ),
          )
        : [];
    const body = await projectVerificationToDto(
      workspaceId,
      history,
      changedPaths,
      config,
    );
    sendJson(response, 200, { ok: true, status: 200, body });
    return;
  }

  // Fast tier (explicit user command): run synchronously in isolated temporary
  // copy (0 LLM tokens) and persist canonical SQLite Verification + Evidence.
  if (deps.verifications.findOpenByWorkspace !== undefined) {
    const existingOpen = await Effect.runPromise(
      deps.tx.transact(deps.verifications.findOpenByWorkspace(workspaceId)),
    );
    if (Option.isSome(existingOpen)) {
      sendProblem(
        response,
        makeProblem("workspace/verification-open", "conflict", "retryable", {
          workspaceId,
          verificationId: String(existingOpen.value.verificationId),
          detail:
            "Another independent verification is currently running for this workspace",
        }),
      );
      return;
    }
  }
  const command = requestedCommand as string;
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
  const verificationRunId = String(verificationId);
  const checkedAt = new Date().toISOString();

  let verdict: VerificationVerdict = "Unknown";
  let summaryCode = "Unknown";
  let summary = "";
  let combinedOutput = "";
  let exitCode: number | null = null;
  let copy: Awaited<ReturnType<typeof createVerificationInputCopy>> | undefined;
  registerActiveVerificationRun(verificationRunId);
  try {
    copy = await createVerificationInputCopy({
      sourceDirectory: treePath,
      runtimeDirectory,
      binding: {
        verificationId,
        executionId: verifierExecutionId,
        projectId: workspace.projectId,
        workspaceId,
        workId: null,
        targetWorkRevision: parse(WorkRevision)(0),
      },
    });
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
    combinedOutput = clipOutput(
      [runResult.stdout, runResult.stderr]
        .filter((part) => part.trim().length > 0)
        .join("\n"),
    );
    exitCode = runResult.exitCode;
    if (runResult.status === "Unavailable") {
      verdict = "Unknown";
      summaryCode = "Unavailable";
      summary =
        runResult.reason ?? "Isolated sandbox verification runner unavailable.";
    } else if (runResult.timedOut) {
      verdict = "Fail";
      summaryCode = "Timeout";
      summary = `Verification command timed out after ${timeoutMs}ms.`;
    } else if (runResult.exitCode === 0) {
      verdict = "Pass";
      summaryCode = "Passed";
      summary = `Verification command passed in isolated temporary copy (${changedPaths.length} changed file(s)).`;
    } else {
      verdict = "Fail";
      summaryCode = "Failed";
      summary = `Verification command failed with exit code ${String(runResult.exitCode)}.`;
    }
  } catch (error) {
    verdict = "Unknown";
    summaryCode = "PreparationFailed";
    summary = `Isolated temporary-copy preparation failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    if (copy !== undefined) {
      await copy.dispose().catch(() => undefined);
    }
    unregisterActiveVerificationRun(verificationRunId);
  }

  const missionSnapshot: VerificationMission = {
    goal: `Run verification command: ${command}`,
    criteria: [
      {
        criterionId: "command-check",
        requirement: `Run \`${command}\` inside the isolated temporary copy and exit 0`,
        required: true,
      },
    ],
    riskRequirements: [
      "Execute inside the isolated temporary copy only; never modify producer source.",
    ],
    preflightCommands: [command],
  };
  const persistedText = [
    summary,
    exitCode !== null ? `exitCode=${exitCode}` : "",
    combinedOutput,
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");

  await persistCommandVerificationRecord({
    deps,
    config,
    projectId: workspace.projectId,
    workspaceId,
    verificationId,
    executionId: verifierExecutionId,
    missionSnapshot,
    changesetDigest,
    verdict,
    summaryText: persistedText,
    recordedAt: checkedAt,
  });

  const history =
    deps.verifications.listByWorkspace !== undefined
      ? await Effect.runPromise(
          deps.tx.transact(deps.verifications.listByWorkspace(workspaceId, 20)),
        )
      : [];
  const body = await projectVerificationToDto(
    workspaceId,
    history,
    changedPaths,
    config,
    {
      summary,
      summaryCode,
      output: combinedOutput,
      exitCode,
    },
  );
  sendJson(response, 200, { ok: true, status: 200, body });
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
