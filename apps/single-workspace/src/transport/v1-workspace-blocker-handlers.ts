import type { IncomingMessage, ServerResponse } from "node:http";
import { WorkspaceIdSchema } from "@arbor/api-contracts";
import {
  withSerializedSqliteRead,
  withSerializedSqliteWrite,
} from "@arbor/persistence-sqlite";
import { Effect, Exit, Schema } from "effect";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import { JOURNAL_WATERMARK_SQL } from "./invalidation.js";
import {
  authorizeV1,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

const WORKSPACE_BLOCKER_DISMISS_PATTERN =
  /^\/api\/v1\/workspaces\/([^/]+)\/blockers\/([^/]+)\/dismiss$/u;

const BLOCKER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

export const isWorkspaceBlockerDismissRoute = (path: string): boolean =>
  WORKSPACE_BLOCKER_DISMISS_PATTERN.test(path);

export const handleWorkspaceBlockerDismissRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
  options?: { readonly alreadyAuthorized?: boolean },
): Promise<boolean> => {
  const match = WORKSPACE_BLOCKER_DISMISS_PATTERN.exec(path);
  if (match === null) return false;

  if (options?.alreadyAuthorized !== true) {
    const principal = await authorizeV1(request, response, config);
    if (principal === null) return true;
  }

  if (method.toUpperCase() !== "POST") {
    sendMethodNotAllowed(response, ["POST"]);
    return true;
  }

  const workspaceId = safeDecodePathSegment(match[1] ?? "");
  const blockerId = safeDecodePathSegment(match[2] ?? "");
  if (
    workspaceId === null ||
    blockerId === null ||
    !Exit.isSuccess(Schema.decodeUnknownExit(WorkspaceIdSchema)(workspaceId)) ||
    !BLOCKER_ID_PATTERN.test(blockerId)
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId or blockerId",
      }),
    );
    return true;
  }

  if (config.sql === undefined) {
    sendProblem(
      response,
      makeProblem("transport/unavailable", "unavailable", "retryable", {
        detail: "SQL persistence unavailable",
      }),
    );
    return true;
  }

  const sql = config.sql;
  let dismissed = false;
  let projectId: string | undefined;
  let workId: string | undefined;
  try {
    const updatedRows = await Effect.runPromise(
      withSerializedSqliteWrite(
        sql,
        Effect.gen(function* () {
          const rows = yield* sql.unsafe<{
            readonly blocker_id: string;
            readonly project_id: string;
            readonly work_id: string;
          }>(
            `UPDATE work_blockers
                SET state = 'Resolved', revision = revision + 1
              WHERE workspace_id = ? AND blocker_id = ? AND state = 'Open'
             RETURNING blocker_id, project_id, work_id`,
            [workspaceId, blockerId],
          );
          for (const row of rows) {
            if (typeof row.work_id === "string" && row.work_id.length > 0) {
              yield* sql
                .unsafe("DELETE FROM work_waits WHERE work_id = ?", [
                  row.work_id,
                ])
                .pipe(Effect.ignore);
            }
          }
          return rows;
        }),
      ),
    );
    if (updatedRows.length > 0 && updatedRows[0] !== undefined) {
      dismissed = true;
      projectId = updatedRows[0].project_id;
      workId = updatedRows[0].work_id;
    }
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to dismiss work blocker",
      }),
    );
    return true;
  }

  if (dismissed) {
    if (config.invalidationFanout !== undefined) {
      try {
        const wmRows = await Effect.runPromise(
          withSerializedSqliteRead(
            sql,
            sql.unsafe<{ readonly watermark: number }>(JOURNAL_WATERMARK_SQL),
          ),
        );
        const watermark = Number(wmRows[0]?.watermark ?? 0);
        config.invalidationFanout.publishWatermark(
          Number.isFinite(watermark) ? watermark : 0,
          {
            ...(projectId !== undefined ? { projectId } : {}),
            workspaceId,
          },
        );
      } catch {
        // Best-effort live invalidation; blocker dismissal is already durable.
      }
    }
    void config.runRecoverySweep?.().catch(() => undefined);
  }

  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      dismissed,
      workspaceId,
      blockerId,
      ...(workId !== undefined ? { workId } : {}),
    },
  });
  return true;
};
