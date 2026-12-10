import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import {
  disposeStagedMerge,
  inspectStagedMerge,
  promoteStagedMerge,
} from "../sandbox/merge-staging.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

const MERGE_STAGING_PATTERN =
  /^\/api\/v1\/workspaces\/([^/]+)\/merge-staging$/u;
const MERGE_STAGING_PROMOTE_PATTERN =
  /^\/api\/v1\/workspaces\/([^/]+)\/merge-staging\/promote$/u;
const MERGE_STAGING_DISCARD_PATTERN =
  /^\/api\/v1\/workspaces\/([^/]+)\/merge-staging\/discard$/u;
const PEER_WORKSPACES_PATTERN = /^\/api\/v1\/workspaces\/([^/]+)\/peers$/u;

export const isMergeStagingRoute = (path: string): boolean =>
  MERGE_STAGING_PATTERN.test(path) ||
  MERGE_STAGING_PROMOTE_PATTERN.test(path) ||
  MERGE_STAGING_DISCARD_PATTERN.test(path) ||
  PEER_WORKSPACES_PATTERN.test(path);

interface WorkspaceStagingRow {
  readonly workspace_id: string;
  readonly parent_workspace_id: string | null;
  readonly isolation_root: string | null;
  readonly resource_boundary: string | null;
}

const extractTreePath = (
  isolationRootJson: string | null,
  resourceBoundaryJson: string | null,
): string | null => {
  if (isolationRootJson !== null) {
    try {
      const parsed = JSON.parse(isolationRootJson) as Record<string, unknown>;
      if (typeof parsed.worktreePath === "string") return parsed.worktreePath;
      if (typeof parsed.snapshotPath === "string") return parsed.snapshotPath;
      if (typeof parsed.rootPath === "string") return parsed.rootPath;
    } catch {
      // Fall through to resourceBoundary.
    }
  }
  if (resourceBoundaryJson !== null) {
    try {
      const parsed = JSON.parse(resourceBoundaryJson) as {
        readonly addresses?: ReadonlyArray<{ readonly path?: unknown }>;
      };
      const first = parsed.addresses?.[0]?.path;
      if (typeof first === "string" && first.length > 0) return first;
    } catch {
      return null;
    }
  }
  return null;
};

const resolveChildAndParentTrees = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<
  | {
      readonly ok: true;
      readonly stagingRoot: string;
      readonly parentDir: string | null;
    }
  | { readonly ok: false; readonly reason: string; readonly notFound?: boolean }
> => {
  if (config.sql === undefined) {
    return { ok: false, reason: "SQL store unavailable" };
  }
  const rows = await Effect.runPromise(
    withSerializedSqliteRead(
      config.sql,
      config.sql.unsafe<WorkspaceStagingRow>(
        "SELECT workspace_id, parent_workspace_id, isolation_root, resource_boundary FROM workspaces WHERE workspace_id = ? LIMIT 1",
        [workspaceId],
      ),
    ),
  );
  const child = rows[0];
  if (child === undefined) {
    return { ok: false, reason: "Workspace not found", notFound: true };
  }
  const childTree = extractTreePath(
    child.isolation_root,
    child.resource_boundary,
  );
  if (childTree === null || child.parent_workspace_id === null) {
    return {
      ok: false,
      reason: "Workspace has no isolated child staging directory",
    };
  }
  const parentRows = await Effect.runPromise(
    withSerializedSqliteRead(
      config.sql,
      config.sql.unsafe<WorkspaceStagingRow>(
        "SELECT workspace_id, parent_workspace_id, isolation_root, resource_boundary FROM workspaces WHERE workspace_id = ? LIMIT 1",
        [child.parent_workspace_id],
      ),
    ),
  );
  const parent = parentRows[0];
  const parentDir =
    parent === undefined
      ? null
      : extractTreePath(parent.isolation_root, parent.resource_boundary);
  return {
    ok: true,
    stagingRoot: join(dirname(childTree), "merge-staging"),
    parentDir,
  };
};

export const handleMergeStagingRoute = async (
  _request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const peersMatch = PEER_WORKSPACES_PATTERN.exec(path);
  if (peersMatch !== null) {
    if (method !== "GET") {
      sendMethodNotAllowed(response, ["GET"]);
      return true;
    }
    const workspaceId = safeDecodePathSegment(peersMatch[1] ?? "");
    if (workspaceId === null || workspaceId.trim().length === 0) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "invalid workspaceId",
          },
        ),
      );
      return true;
    }
    if (config.sql === undefined) {
      sendJson(response, 200, { peers: [] });
      return true;
    }
    const selfRows = await Effect.runPromise(
      withSerializedSqliteRead(
        config.sql,
        config.sql.unsafe<{ readonly project_id: string }>(
          "SELECT project_id FROM workspaces WHERE workspace_id = ? LIMIT 1",
          [workspaceId],
        ),
      ),
    );
    const selfRow = selfRows[0];
    if (selfRow === undefined) {
      sendProblem(
        response,
        makeProblem("workspace/not-found", "not-found", "non-retryable", {
          workspaceId,
        }),
      );
      return true;
    }
    const peerRows = await Effect.runPromise(
      withSerializedSqliteRead(
        config.sql,
        config.sql.unsafe<{
          readonly workspace_id: string;
          readonly name: string;
          readonly parent_workspace_id: string | null;
          readonly current_work_id: string | null;
          readonly isolation_root: string | null;
          readonly resource_boundary: string | null;
        }>(
          "SELECT workspace_id, name, parent_workspace_id, current_work_id, isolation_root, resource_boundary FROM workspaces WHERE project_id = ? AND workspace_id <> ? ORDER BY workspace_id",
          [selfRow.project_id, workspaceId],
        ),
      ),
    );
    const peers = peerRows.map((row) => {
      const tree = extractTreePath(row.isolation_root, row.resource_boundary);
      const staged =
        tree !== null && row.parent_workspace_id !== null
          ? inspectStagedMerge(join(dirname(tree), "merge-staging"))
          : null;
      return {
        workspaceId: row.workspace_id,
        name: row.name,
        parentWorkspaceId: row.parent_workspace_id,
        currentWorkId: row.current_work_id,
        hasStagedMergeConflict: staged?.staged === true,
        unresolvedConflictCount: staged?.unresolvedPaths.length ?? 0,
      };
    });
    sendJson(response, 200, {
      projectId: selfRow.project_id,
      workspaceId,
      peers,
    });
    return true;
  }

  const promoteMatch = MERGE_STAGING_PROMOTE_PATTERN.exec(path);
  const discardMatch = MERGE_STAGING_DISCARD_PATTERN.exec(path);
  const baseMatch = MERGE_STAGING_PATTERN.exec(path);
  const rawWorkspaceId =
    promoteMatch?.[1] ?? discardMatch?.[1] ?? baseMatch?.[1];
  if (rawWorkspaceId === undefined) return false;

  const workspaceId = safeDecodePathSegment(rawWorkspaceId);
  if (workspaceId === null || workspaceId.trim().length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
      }),
    );
    return true;
  }

  const resolved = await resolveChildAndParentTrees(config, workspaceId);
  if (!resolved.ok) {
    if (resolved.notFound) {
      sendProblem(
        response,
        makeProblem("workspace/not-found", "not-found", "non-retryable", {
          workspaceId,
        }),
      );
      return true;
    }
    sendJson(response, 200, {
      staged: false,
      files: [],
      unresolvedPaths: [],
    });
    return true;
  }

  if (discardMatch !== null) {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    disposeStagedMerge(resolved.stagingRoot);
    sendJson(response, 200, { disposed: true });
    return true;
  }

  if (promoteMatch !== null) {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    const inspection = inspectStagedMerge(resolved.stagingRoot);
    if (!inspection.staged) {
      sendProblem(
        response,
        makeProblem("merge-staging/not-found", "not-found", "non-retryable", {
          detail: "No active merge-staging directory for this workspace",
        }),
      );
      return true;
    }
    if (resolved.parentDir === null) {
      sendProblem(
        response,
        makeProblem("merge-staging/no-parent", "conflict", "non-retryable", {
          detail: "Parent workspace directory could not be resolved",
        }),
      );
      return true;
    }
    const promoted = promoteStagedMerge({
      stagingRoot: resolved.stagingRoot,
      parentDir: resolved.parentDir,
      targetPaths: inspection.files.map((f) => f.path),
    });
    if (promoted._tag === "Rejected") {
      sendJson(response, 409, {
        promoted: false,
        reason: promoted.reason,
        unresolvedPaths: promoted.unresolvedPaths,
      });
      return true;
    }
    disposeStagedMerge(resolved.stagingRoot);
    sendJson(response, 200, {
      promoted: true,
      promotedPaths: promoted.promotedPaths,
    });
    return true;
  }

  if (method === "GET") {
    const inspection = inspectStagedMerge(resolved.stagingRoot);
    sendJson(response, 200, {
      staged: inspection.staged,
      stagingRoot: inspection.staged ? inspection.stagingRoot : undefined,
      files: inspection.files,
      unresolvedPaths: inspection.unresolvedPaths,
    });
    return true;
  }

  if (method === "DELETE") {
    disposeStagedMerge(resolved.stagingRoot);
    sendJson(response, 200, { disposed: true });
    return true;
  }

  sendMethodNotAllowed(response, ["GET", "DELETE"]);
  return true;
};
