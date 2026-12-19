import type { IncomingMessage, ServerResponse } from "node:http";
import {
  makeWorkspaceCheckpointAndBridgeManager,
  type WorkspaceCheckpointAndBridgeManager,
} from "../runtime/step-checkpoints.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  runSerializedSqlRead,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import { resolveWorkspaceHostRoot } from "./v1-workspace-mentions.js";

const fallbackCheckpointManager = makeWorkspaceCheckpointAndBridgeManager();

const checkpointManagerOf = (
  config: V1TransportConfig,
): WorkspaceCheckpointAndBridgeManager =>
  config.checkpointManager ?? fallbackCheckpointManager;

const resolveWorkspaceContext = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<{
  readonly exists: boolean;
  readonly root: string | undefined;
  readonly projectId: string | undefined;
}> => {
  const host = await resolveWorkspaceHostRoot(config, workspaceId);
  if (!host.exists) {
    return { exists: false, root: undefined, projectId: undefined };
  }
  let projectId: string | undefined;
  if (config.sql !== undefined) {
    const rows = await runSerializedSqlRead(
      config.sql,
      config.sql.unsafe<{ readonly project_id: string }>(
        "SELECT project_id FROM workspaces WHERE workspace_id = ? LIMIT 1",
        [workspaceId],
      ),
    ).catch(() => []);
    projectId = rows[0]?.project_id;
  }
  return { exists: true, root: host.root, projectId };
};

export const requireWorkspaceRootOrSendError = async (
  config: V1TransportConfig,
  workspaceId: string,
  response: ServerResponse,
): Promise<{
  readonly root: string;
  readonly projectId: string | undefined;
} | null> => {
  const ctx = await resolveWorkspaceContext(config, workspaceId);
  if (!ctx.exists) {
    sendProblem(
      response,
      makeProblem("workspace/not-found", "not-found", "non-retryable", {
        workspaceId,
      }),
    );
    return null;
  }
  if (ctx.root === undefined) {
    sendProblem(
      response,
      makeProblem(
        "workspace/root-unavailable",
        "unavailable",
        "non-retryable",
        { detail: "Workspace does not have a local filesystem root" },
      ),
    );
    return null;
  }
  return { root: ctx.root, projectId: ctx.projectId };
};

const hasActiveWorkspaceExecution = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<boolean> => {
  if (config.sql === undefined) return false;
  const rows = await runSerializedSqlRead(
    config.sql,
    config.sql.unsafe<{ readonly execution_id: string }>(
      "SELECT execution_id FROM executions WHERE workspace_id = ? AND settlement_kind IS NULL LIMIT 1",
      [workspaceId],
    ),
  ).catch(() => []);
  return rows.length > 0;
};

export const handleWorkspaceCheckpointsSubroute = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: string,
  suffix: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const mgr = checkpointManagerOf(config);

  if (suffix === "/checkpoints") {
    if (method === "GET") {
      const ctx = await resolveWorkspaceContext(config, workspaceId);
      if (!ctx.exists) {
        sendProblem(
          response,
          makeProblem("workspace/not-found", "not-found", "non-retryable", {
            workspaceId,
          }),
        );
        return true;
      }
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: {
          checkpoints: mgr.listCheckpoints(workspaceId),
          branches: mgr.listBranches(workspaceId),
        },
      });
      return true;
    }
    if (method === "POST") {
      const target = await requireWorkspaceRootOrSendError(
        config,
        workspaceId,
        response,
      );
      if (target === null) return true;
      const read = await readStrictJsonBody(
        request,
        response,
        DEFAULT_MAX_BODY_BYTES,
        { requireObject: true },
      );
      if (!read.ok) return true;
      const body = read.body as
        | {
            readonly label?: string;
            readonly filePaths?: ReadonlyArray<string>;
          }
        | undefined;
      const filePaths = Array.isArray(body?.filePaths)
        ? body.filePaths.filter((p): p is string => typeof p === "string")
        : [];
      const created = mgr.createCheckpoint({
        workspaceId,
        workspaceRoot: target.root,
        label:
          typeof body?.label === "string" && body.label.trim().length > 0
            ? body.label.trim()
            : "Manual checkpoint",
        ...(filePaths.length > 0
          ? { filePaths, snapshotWorkspace: false }
          : { snapshotWorkspace: true }),
        kind: "manual",
      });
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: {
          checkpoint: created,
          checkpoints: mgr.listCheckpoints(workspaceId),
          branches: mgr.listBranches(workspaceId),
        },
      });
      return true;
    }
    sendMethodNotAllowed(response, ["GET", "POST"]);
    return true;
  }

  const actionMatch = /^\/checkpoints\/([^/]+)\/(preview|rewind)$/u.exec(
    suffix,
  );
  if (actionMatch === null) return false;
  const checkpointId = safeDecodePathSegment(actionMatch[1] ?? "");
  const action = actionMatch[2];
  if (checkpointId === null || checkpointId.length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid checkpointId",
      }),
    );
    return true;
  }

  const target = await requireWorkspaceRootOrSendError(
    config,
    workspaceId,
    response,
  );
  if (target === null) return true;

  if (action === "preview") {
    if (method !== "GET") {
      sendMethodNotAllowed(response, ["GET"]);
      return true;
    }
    const preview = mgr.previewRestore({
      workspaceId,
      workspaceRoot: target.root,
      checkpointId,
    });
    if (preview === null) {
      sendProblem(
        response,
        makeProblem("checkpoint/not-found", "not-found", "non-retryable", {
          checkpointId,
        }),
      );
      return true;
    }
    sendJson(response, 200, { ok: true, status: 200, body: preview });
    return true;
  }

  if (method !== "POST") {
    sendMethodNotAllowed(response, ["POST"]);
    return true;
  }
  if (await hasActiveWorkspaceExecution(config, workspaceId)) {
    sendProblem(
      response,
      makeProblem("checkpoint/workspace-busy", "conflict", "retryable", {
        detail:
          "Stop the active execution in this workspace before rewinding files.",
      }),
    );
    return true;
  }
  const result = mgr.restoreCheckpoint({
    workspaceId,
    workspaceRoot: target.root,
    checkpointId,
    createSafetyBackup: true,
  });
  if (!result.restored) {
    sendProblem(
      response,
      makeProblem("checkpoint/not-found", "not-found", "non-retryable", {
        checkpointId,
      }),
    );
    return true;
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      ...result,
      checkpoints: mgr.listCheckpoints(workspaceId),
    },
  });
  return true;
};
