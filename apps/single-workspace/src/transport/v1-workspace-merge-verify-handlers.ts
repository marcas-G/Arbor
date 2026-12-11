import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  WorkspaceIdSchema,
  type WorkspaceMergeToParentRes,
  type WorkspaceVerifyRes,
} from "@arbor/api-contracts";
import { newUuid7 } from "@arbor/application";
import {
  type CanonicalResourceRegion,
  ExecutionId,
  encodeSandboxEnforcementRuleSetV2,
  type NetworkPolicyV1,
  networkBrokerControlsV2ForMode,
  parse,
  type SandboxProviderCapability,
  sandboxEnforcementRuleSetV2ForProvider,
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
  SANDBOX_ENV_ALLOWLIST,
  type SandboxHandle,
  type SandboxProcessLimits,
  type SandboxProcessPortService,
  type SandboxProcessRequest,
  sha256Hex,
  TransactionPort,
  type TransactionPortService,
  WorkspaceRepository,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { createVerificationInputCopy } from "@arbor/sandbox-local";
import { Effect, Exit, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { makeDaemonWorkspaceDiffProvider } from "../runtime/work-diff-provider.js";
import {
  ensureVerificationRuntimeParentDirectory,
  resolveVerificationRuntimeDirectory,
} from "../sandbox/verification-runtime-directory.js";
import {
  buildChildChangesetForAcceptance,
  computeChildChangesetForWorkspace,
  makeProductionChangesetMergePort,
  resolveWorkspaceTreePath,
} from "../sandbox/workspace-isolation-materializer.js";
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

const MERGE_TO_PARENT_PATTERN =
  /^\/api\/v1\/workspaces\/([^/]+)\/merge-to-parent$/u;
const WORKSPACE_VERIFY_PATTERN = /^\/api\/v1\/workspaces\/([^/]+)\/verify$/u;

const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;
const MAX_VERIFY_TIMEOUT_MS = 120_000;
const MAX_VERIFY_COMMAND_LENGTH = 2000;
const MAX_VERIFY_OUTPUT_CHARS = 16_000;
const LINUX_BWRAP_PROVIDER = "linux-bwrap" as const;

export interface WorkspaceVerifyCommandResult {
  readonly status: "Completed" | "Unavailable";
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly reason?: string;
}

export type WorkspaceVerifyCommandRunner = (input: {
  readonly workspaceId: WorkspaceId;
  readonly copyRootPath: string;
  readonly command: string;
  readonly timeoutMs: number;
}) => Promise<WorkspaceVerifyCommandResult>;

const defaultVerifyCache = new Map<string, WorkspaceVerifyRes>();

const clipOutput = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_VERIFY_OUTPUT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_VERIFY_OUTPUT_CHARS)}\n...[output truncated]`;
};

interface ProbedLinuxCapability extends SandboxProviderCapability {
  readonly failureCode?: string | null;
  readonly qualificationTuples?: ReadonlyArray<{
    readonly profile: "ReadOnly" | "WorkspaceWrite";
    readonly networkMode: "Disabled" | "Restricted" | "Enabled";
    readonly qualificationEvidenceRef: string;
    readonly validatedLimits: SandboxProcessLimits;
  }>;
}

export const isWorkspaceMergeVerifyRoute = (path: string): boolean =>
  MERGE_TO_PARENT_PATTERN.test(path) || WORKSPACE_VERIFY_PATTERN.test(path);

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

const runCommandInSandboxCopy = async (input: {
  readonly sandboxProcessPort: SandboxProcessPortService;
  readonly workspaceId: WorkspaceId;
  readonly copyRootPath: string;
  readonly command: string;
  readonly timeoutMs: number;
}): Promise<WorkspaceVerifyCommandResult> => {
  const capabilities = (await Effect.runPromise(
    input.sandboxProcessPort.capabilities(),
  )) as ReadonlyArray<ProbedLinuxCapability>;
  const cap = capabilities.find(
    (c) =>
      c.providerId === LINUX_BWRAP_PROVIDER &&
      c.status === "Supported" &&
      (c.failureCode ?? null) === null &&
      c.boundary === "OsEnforced",
  );
  const ruleSet = sandboxEnforcementRuleSetV2ForProvider(LINUX_BWRAP_PROVIDER);
  const proof =
    cap?.qualificationTuples?.find(
      (t) => t.profile === "WorkspaceWrite" && t.networkMode === "Disabled",
    ) ?? cap?.qualificationTuples?.find((t) => t.profile === "WorkspaceWrite");
  if (
    cap === undefined ||
    ruleSet === undefined ||
    proof === undefined ||
    cap.qualificationEvidenceRef === null
  ) {
    return {
      status: "Unavailable",
      exitCode: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      reason: "Qualified Linux sandbox tuple unavailable for verification",
    };
  }
  const canonicalCopyRoot = realpathSync.native(input.copyRootPath);
  const executionId = parse(ExecutionId)(
    `exe_${newUuid7("ws-verify-cmd", `${input.workspaceId}:${randomUUID()}`)}`,
  );
  const handleId = `sbx_verify_${executionId}`;
  const region: CanonicalResourceRegion = {
    resourceSpaceId: "filesystem",
    normalizedRegion: { _tag: "FileTree", path: canonicalCopyRoot },
  };
  const handle: SandboxHandle = {
    handleId,
    rootPath: canonicalCopyRoot,
    mounts: [
      {
        ref: "workspace",
        rootPath: canonicalCopyRoot,
        region,
        access: "ReadWrite",
      },
    ],
    writableRegions: [region],
  };
  const networkPolicy: NetworkPolicyV1 = {
    version: 1,
    mode: "Disabled",
    destinations: [],
  };
  const timeoutMs = Math.max(
    1_000,
    Math.min(input.timeoutMs, proof.validatedLimits.wallTimeMs),
  );
  const request: SandboxProcessRequest = {
    policy: {
      kind: "OsEnforcedProcessPolicyV2",
      executionId,
      episodeBinding: {
        _tag: "InboxEpisode",
        entryKey: `workspace-verify:${executionId}`,
        inputKind: "HumanInput",
      },
      sandboxHandleId: handleId,
      policyRevision: 1,
      expiresAt: new Date(Date.now() + timeoutMs + 30_000).toISOString(),
      policyDigest: sha256Hex(`ws-verify:${input.workspaceId}:${executionId}`),
      admittedMounts: [
        {
          ref: "workspace",
          rootPath: canonicalCopyRoot,
          access: "ReadWrite",
        },
      ],
      environmentAllowlist: SANDBOX_ENV_ALLOWLIST,
      limits: proof.validatedLimits,
      auditRefs: [`workspace-verify:${input.workspaceId}`],
      profile: "WorkspaceWrite",
      providerId: LINUX_BWRAP_PROVIDER,
      providerVersion: cap.providerVersion,
      capabilityRevision: cap.capabilityRevision,
      enforcementRuleSetDigest: sha256Hex(
        encodeSandboxEnforcementRuleSetV2(ruleSet),
      ),
      qualificationEvidenceRef: proof.qualificationEvidenceRef,
      boundary: "OsEnforced",
      networkPolicy,
      networkBrokerControls: networkBrokerControlsV2ForMode("Disabled"),
    },
    handle,
    executable: "bash",
    args: ["-lc", input.command],
    cwd: { mount: "workspace", path: "." },
    timeoutMs,
    ambientEnvironment: {},
  };
  const outcome = await Effect.runPromise(
    Effect.match(input.sandboxProcessPort.run(request), {
      onFailure: () =>
        ({
          _tag: "Unavailable" as const,
          failureCode: "ExecutionFailed",
        }) as const,
      onSuccess: (value) => value,
    }),
  );
  if (outcome._tag === "Completed") {
    return {
      status: "Completed",
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
    };
  }
  return {
    status: "Unavailable",
    exitCode: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    reason:
      outcome._tag === "Unavailable"
        ? outcome.failureCode
        : "Sandbox execution unavailable",
  };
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

  const childOpt = await Effect.runPromise(
    deps.tx.transact(deps.workspaces.findById(workspaceId)),
  );
  if (Option.isNone(childOpt)) {
    sendProblem(
      response,
      makeProblem("workspace/not-found", "not-found", "non-retryable", {
        workspaceId,
      }),
    );
    return;
  }
  const child = childOpt.value;
  if (child.lifecycle !== "Active") {
    sendProblem(
      response,
      makeProblem("workspace/not-active", "conflict", "non-retryable", {
        workspaceId,
        lifecycle: child.lifecycle,
      }),
    );
    return;
  }
  if (child.parentWorkspaceId === null) {
    sendProblem(
      response,
      makeProblem("workspace/not-child", "invalid-request", "non-retryable", {
        workspaceId,
        detail: "Root Workspace cannot merge to a parent Workspace",
      }),
    );
    return;
  }
  const hasIsolatedRoot =
    child.isolationRoot?._tag === "IsolatedGitWorktree" ||
    child.isolationRoot?._tag === "IsolatedSnapshotCopy";
  if (!hasIsolatedRoot) {
    sendProblem(
      response,
      makeProblem("workspace/not-isolated", "conflict", "non-retryable", {
        workspaceId,
        detail: "Child Workspace does not have an isolated execution root",
      }),
    );
    return;
  }

  const changeset = await Effect.runPromise(
    buildChildChangesetForAcceptance({
      childWorkspaceId: workspaceId,
      tx: deps.tx,
      workspaces: deps.workspaces,
      blobs: config.blobs,
    }),
  );

  if (changeset === undefined || changeset.changedPaths.length === 0) {
    const emptyBody: WorkspaceMergeToParentRes = {
      status: "Empty",
      changedPaths: [],
      outOfScopePaths: [],
      stagedConflictPaths: [],
    };
    sendJson(response, 200, { ok: true, status: 200, body: emptyBody });
    return;
  }

  if (!changeset.withinResponsibilityScope && !allowOutOfScope) {
    const outOfScopeBody: WorkspaceMergeToParentRes = {
      status: "OutOfScope",
      changedPaths: changeset.changedPaths,
      outOfScopePaths: changeset.outOfScopePaths,
      stagedConflictPaths: [],
    };
    sendJson(response, 200, { ok: true, status: 200, body: outOfScopeBody });
    return;
  }

  const mergePort = makeProductionChangesetMergePort({
    workspaces: deps.workspaces,
  });
  const outcome = await Effect.runPromise(
    deps.tx.transact(
      mergePort.applyChangeset({
        childWorkspaceId: workspaceId,
        parentWorkspaceId: child.parentWorkspaceId,
        changeset,
      }),
    ),
  );

  const resultBody: WorkspaceMergeToParentRes =
    outcome._tag === "Merged"
      ? {
          status: "Merged",
          changedPaths: changeset.changedPaths,
          outOfScopePaths: changeset.outOfScopePaths,
          stagedConflictPaths: [],
        }
      : {
          status: "Staged",
          changedPaths: changeset.changedPaths,
          outOfScopePaths: changeset.outOfScopePaths,
          stagedConflictPaths: outcome.conflictedPaths,
        };
  sendJson(response, 200, { ok: true, status: 200, body: resultBody });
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

const handleGetWorkspaceVerify = async (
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
  const cache = config.workspaceVerifyCache ?? defaultVerifyCache;
  const cached = cache.get(workspaceId);
  const body: WorkspaceVerifyRes = cached ?? {
    workspaceId,
    status: "Unknown",
    command: null,
    exitCode: null,
    summary: "No verification has been run for this workspace yet.",
    output: "",
    changedPaths: [],
    checkedAt: null,
  };
  sendJson(response, 200, { ok: true, status: 200, body });
};

const handlePostWorkspaceVerify = async (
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
    readonly timeoutMs?: unknown;
  };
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
  const timeoutMs =
    typeof rawBody.timeoutMs === "number" &&
    Number.isFinite(rawBody.timeoutMs) &&
    rawBody.timeoutMs >= 1_000
      ? Math.min(Math.floor(rawBody.timeoutMs), MAX_VERIFY_TIMEOUT_MS)
      : DEFAULT_VERIFY_TIMEOUT_MS;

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
  let report: WorkspaceVerifyRes;
  let copy: Awaited<ReturnType<typeof createVerificationInputCopy>> | undefined;
  try {
    copy = await createVerificationInputCopy({
      sourceDirectory: treePath,
      runtimeDirectory,
      binding,
    });

    if (requestedCommand === null) {
      const stillCurrent = await copy.sourceIsCurrent();
      report = stillCurrent
        ? {
            workspaceId,
            status: "Pass",
            command: null,
            exitCode: 0,
            summary:
              changedPaths.length === 0
                ? "Isolated temporary-copy snapshot check passed (clean workspace, no changes detected)."
                : `Isolated temporary-copy snapshot check passed (${changedPaths.length} changed file(s) verified without live mutations).`,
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
          }
        : {
            workspaceId,
            status: "Unknown",
            command: null,
            exitCode: null,
            summary:
              "Workspace files changed concurrently during isolated snapshot verification; rerun verification when idle.",
            output: `Snapshot digest: ${copy.inputDigest}`,
            changedPaths,
            checkedAt,
          };
    } else {
      const runResult: WorkspaceVerifyCommandResult =
        config.workspaceVerifyCommandRunner !== undefined
          ? await config.workspaceVerifyCommandRunner({
              workspaceId,
              copyRootPath: copy.rootPath,
              command: requestedCommand,
              timeoutMs,
            })
          : config.sandboxProcessPort !== undefined
            ? await runCommandInSandboxCopy({
                sandboxProcessPort: config.sandboxProcessPort,
                workspaceId,
                copyRootPath: copy.rootPath,
                command: requestedCommand,
                timeoutMs,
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
          command: requestedCommand,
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
          command: requestedCommand,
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
          command: requestedCommand,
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
          command: requestedCommand,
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
  }

  const cache = config.workspaceVerifyCache ?? defaultVerifyCache;
  cache.set(workspaceId, report);
  sendJson(response, 200, { ok: true, status: 200, body: report });
};

export const handleWorkspaceMergeVerifyRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
  options?: { readonly alreadyAuthorized?: boolean },
): Promise<boolean> => {
  const mergeMatch = MERGE_TO_PARENT_PATTERN.exec(path);
  const verifyMatch = WORKSPACE_VERIFY_PATTERN.exec(path);
  if (mergeMatch === null && verifyMatch === null) return false;

  if (options?.alreadyAuthorized !== true) {
    const principal = await authorizeV1(request, response, config);
    if (principal === null) return true;
  }

  const rawWorkspaceId = mergeMatch?.[1] ?? verifyMatch?.[1] ?? "";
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
    return true;
  }
  const workspaceId = decodedId as WorkspaceId;
  const m = method.toUpperCase();

  if (mergeMatch !== null) {
    if (m !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    await handleMergeToParent(request, response, workspaceId, config);
    return true;
  }

  if (m === "GET") {
    await handleGetWorkspaceVerify(response, workspaceId, config);
    return true;
  }
  if (m === "POST") {
    await handlePostWorkspaceVerify(request, response, workspaceId, config);
    return true;
  }
  sendMethodNotAllowed(response, ["GET", "POST"]);
  return true;
};
