import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ExecutionIdSchema,
  ProjectIdSchema,
  VerificationIdSchema,
} from "@arbor/api-contracts";
import {
  decodeSupportedEventPayload,
  isOutcomeUnknownDisposition,
  type OutcomeUnknownDisposition,
  type Principal,
} from "@arbor/domain";
import {
  getCachedTableColumns,
  withSerializedSqliteRead,
  withSerializedSqliteWrite,
} from "@arbor/persistence-sqlite";
import { Effect, Exit, Schema } from "effect";
import { makeAttentionAcknowledgmentStore } from "../runtime/attention-acknowledgment-store.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import { JOURNAL_WATERMARK_SQL } from "./invalidation.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import { dataDirOf } from "./v1-workspace-mentions.js";

const ACKNOWLEDGE_ATTENTION_PATTERN =
  /^\/api\/v1\/projects\/([^/]+)\/attention\/acknowledge$/u;
const ABANDON_VERIFICATION_PATTERN =
  /^\/api\/v1\/projects\/([^/]+)\/verifications\/([^/]+)\/abandon$/u;
const RESOLVE_OUTCOME_UNKNOWN_FALLBACK_PATTERN =
  /^\/api\/v1\/projects\/([^/]+)\/outcome-unknown\/resolve-fallback$/u;

export const isProjectAttentionActionRoute = (path: string): boolean =>
  ACKNOWLEDGE_ATTENTION_PATTERN.test(path) ||
  ABANDON_VERIFICATION_PATTERN.test(path) ||
  RESOLVE_OUTCOME_UNKNOWN_FALLBACK_PATTERN.test(path);

const publishLiveWatermark = async (
  config: V1TransportConfig,
  scope: { readonly projectId: string; readonly workspaceId?: string },
): Promise<void> => {
  if (config.invalidationFanout === undefined) return;
  try {
    let watermark = 0;
    if (config.sql !== undefined) {
      const wmRows = await Effect.runPromise(
        withSerializedSqliteRead(
          config.sql,
          config.sql.unsafe<{ readonly watermark: number }>(
            JOURNAL_WATERMARK_SQL,
          ),
        ),
      );
      const parsed = Number(wmRows[0]?.watermark ?? 0);
      watermark = Number.isFinite(parsed) ? parsed : 0;
    }
    config.invalidationFanout.publishWatermark(watermark, scope);
  } catch {
    // Best-effort invalidation; primary state transition is already durable.
  }
};

const handleAcknowledgeAttention = async (
  request: IncomingMessage,
  response: ServerResponse,
  projectId: string,
  principal: Principal,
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
        readonly dedupKey?: unknown;
        readonly occurredAt?: unknown;
        readonly workspaceId?: unknown;
      }
    | undefined;
  const dedupKey =
    typeof body?.dedupKey === "string" ? body.dedupKey.trim() : "";
  if (dedupKey.length === 0 || dedupKey.length > 512) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "dedupKey must be a non-empty string",
      }),
    );
    return true;
  }
  const occurredAt =
    typeof body?.occurredAt === "string" ? body.occurredAt : null;
  const workspaceId =
    typeof body?.workspaceId === "string" && body.workspaceId.length > 0
      ? body.workspaceId
      : undefined;

  const store =
    config.attentionAcknowledgments ??
    makeAttentionAcknowledgmentStore(dataDirOf(config));
  const entry = store.acknowledge({
    projectId,
    dedupKey,
    occurredAt,
    actor: String(principal),
  });

  await publishLiveWatermark(config, {
    projectId,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
  });

  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      acknowledged: true,
      projectId: entry.projectId,
      dedupKey: entry.dedupKey,
      occurredAt: entry.occurredAt,
      acknowledgedAt: entry.acknowledgedAt,
    },
  });
  return true;
};

interface VerificationAbandonRow {
  readonly verification_id: string;
  readonly work_id: string | null;
  readonly target_work_revision: number;
  readonly owner_workspace_id: string;
  readonly mission_snapshot: string;
  readonly verification_execution_ids: string;
  readonly state: string;
}

const handleAbandonVerification = async (
  request: IncomingMessage,
  response: ServerResponse,
  projectId: string,
  verificationId: string,
  principal: Principal,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (
    !Exit.isSuccess(
      Schema.decodeUnknownExit(VerificationIdSchema)(verificationId),
    )
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid verificationId",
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
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as { readonly reason?: unknown } | undefined;
  const reason =
    typeof body?.reason === "string" && body.reason.trim().length > 0
      ? body.reason.trim().slice(0, 500)
      : "Abandoned orphaned verification by human operator";

  const sql = config.sql;
  const nowIso = new Date().toISOString();
  type AbandonOutcome =
    | { readonly kind: "not-found" }
    | { readonly kind: "active-verifier" }
    | { readonly kind: "already-concluded"; readonly workspaceId: string }
    | { readonly kind: "abandoned"; readonly workspaceId: string };

  let outcome: AbandonOutcome;
  try {
    outcome = await Effect.runPromise(
      withSerializedSqliteWrite(
        sql,
        Effect.gen(function* () {
          const rows = yield* sql.unsafe<VerificationAbandonRow>(
            `SELECT v.verification_id, v.work_id, v.target_work_revision,
                    v.owner_workspace_id, v.mission_snapshot,
                    v.verification_execution_ids, v.state
               FROM verifications v
               JOIN workspaces w ON w.workspace_id = v.owner_workspace_id
              WHERE v.verification_id = ? AND w.project_id = ?`,
            [verificationId, projectId],
          );
          const row = rows[0];
          if (row === undefined) {
            return { kind: "not-found" as const };
          }
          if (row.state !== "Open") {
            return {
              kind: "already-concluded" as const,
              workspaceId: row.owner_workspace_id,
            };
          }
          let executionIds: ReadonlyArray<string> = [];
          try {
            const parsed = JSON.parse(row.verification_execution_ids);
            if (Array.isArray(parsed)) {
              executionIds = parsed.filter(
                (item): item is string =>
                  typeof item === "string" && item.length > 0,
              );
            }
          } catch {
            executionIds = [];
          }
          if (executionIds.length > 0) {
            const placeholders = executionIds.map(() => "?").join(", ");
            const unsettled = yield* sql.unsafe<{
              readonly execution_id: string;
            }>(
              `SELECT execution_id
                 FROM executions
                WHERE execution_id IN (${placeholders})
                  AND settled_at IS NULL
                LIMIT 1`,
              executionIds,
            );
            if (unsettled.length > 0) {
              return { kind: "active-verifier" as const };
            }
          }

          const columns = yield* getCachedTableColumns(sql, "verifications");
          const supportsSnapshot =
            columns.has("criteria_results") && columns.has("snapshot_status");
          const supportsSummary = columns.has("summary_ref");
          const updated = yield* sql.unsafe<{
            readonly verification_id: string;
          }>(
            supportsSnapshot
              ? "UPDATE verifications SET state = 'Concluded', verdict = 'Unknown', summary_ref = ?, conclusion_reason = 'Orphaned', criteria_results = NULL, snapshot_status = 'NotApplicableOrphaned', updated_at = ? WHERE verification_id = ? AND state = 'Open' RETURNING verification_id"
              : supportsSummary
                ? "UPDATE verifications SET state = 'Concluded', verdict = 'Unknown', summary_ref = ?, conclusion_reason = 'Orphaned', updated_at = ? WHERE verification_id = ? AND state = 'Open' RETURNING verification_id"
                : "UPDATE verifications SET state = 'Concluded', verdict = 'Unknown', conclusion_reason = 'Orphaned', updated_at = ? WHERE verification_id = ? AND state = 'Open' RETURNING verification_id",
            supportsSnapshot || supportsSummary
              ? [reason, nowIso, verificationId]
              : [nowIso, verificationId],
          );
          if (updated.length === 0) {
            return {
              kind: "already-concluded" as const,
              workspaceId: row.owner_workspace_id,
            };
          }

          let missionSnapshot: unknown;
          try {
            missionSnapshot = JSON.parse(row.mission_snapshot);
          } catch {
            missionSnapshot = undefined;
          }
          const v2Payload = {
            verificationId: row.verification_id,
            workId: row.work_id,
            targetWorkRevision: Number(row.target_work_revision),
            verdict: "Unknown",
            conclusionReason: "Orphaned",
            evidenceRefs: [] as string[],
            summaryRef: reason,
            missionSnapshot,
            criteriaResults: [] as unknown[],
            snapshotStatus: "NotApplicableOrphaned",
          };
          const v2Valid =
            decodeSupportedEventPayload("VerificationConcluded", 2, v2Payload)
              ._tag === "Decoded";
          const eventVersion = v2Valid ? 2 : 1;
          const eventPayload = v2Valid
            ? v2Payload
            : {
                verificationId: row.verification_id,
                workId: row.work_id ?? "",
                targetWorkRevision: Number(row.target_work_revision),
                verdict: "Unknown",
                conclusionReason: "Orphaned",
                evidenceRefs: [] as string[],
                summaryRef: reason,
              };
          if (
            decodeSupportedEventPayload(
              "VerificationConcluded",
              eventVersion,
              eventPayload,
            )._tag === "Decoded"
          ) {
            const seqRows = yield* sql.unsafe<{
              readonly last_sequence: number;
            }>(
              "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES (?, 1) ON CONFLICT(project_id) DO UPDATE SET last_sequence = last_sequence + 1 RETURNING last_sequence",
              [projectId],
            );
            const sequence = Number(seqRows[0]?.last_sequence ?? 1);
            yield* sql.unsafe(
              `INSERT INTO domain_events (
                 event_id, project_id, sequence, event_type, event_version,
                 occurred_at, aggregate_ref, actor, caused_by_command_id,
                 caused_by_event_id, correlation_ref, payload_json
               ) VALUES (?, ?, ?, 'VerificationConcluded', ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
              [
                `evt_${randomUUID()}`,
                projectId,
                sequence,
                eventVersion,
                nowIso,
                row.verification_id,
                String(principal),
                JSON.stringify(eventPayload),
              ],
            );
          }
          return {
            kind: "abandoned" as const,
            workspaceId: row.owner_workspace_id,
          };
        }),
      ),
    );
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to abandon orphaned verification",
      }),
    );
    return true;
  }

  if (outcome.kind === "not-found") {
    sendProblem(
      response,
      makeProblem("verification/not-found", "not-found", "non-retryable", {
        verificationId,
      }),
    );
    return true;
  }
  if (outcome.kind === "active-verifier") {
    sendProblem(
      response,
      makeProblem(
        "verification/active-execution",
        "conflict",
        "non-retryable",
        {
          detail:
            "verification still has an active verifier execution; stop it first",
        },
      ),
    );
    return true;
  }

  await publishLiveWatermark(config, {
    projectId,
    workspaceId: outcome.workspaceId,
  });

  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      abandoned: outcome.kind === "abandoned",
      alreadyConcluded: outcome.kind === "already-concluded",
      projectId,
      verificationId,
      workspaceId: outcome.workspaceId,
    },
  });
  return true;
};

interface FallbackExecutionRow {
  readonly execution_id: string;
  readonly workspace_id: string;
  readonly episode_kind: string | null;
  readonly episode_ref: string | null;
  readonly settlement_kind: string | null;
  readonly settlement_json: string | null;
}

const handleResolveOutcomeUnknownFallback = async (
  request: IncomingMessage,
  response: ServerResponse,
  projectId: string,
  principal: Principal,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (config.sql === undefined) {
    sendProblem(
      response,
      makeProblem("transport/unavailable", "unavailable", "retryable", {
        detail: "SQL persistence unavailable",
      }),
    );
    return true;
  }
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as
    | {
        readonly executionId?: unknown;
        readonly disposition?: unknown;
        readonly actionId?: unknown;
        readonly note?: unknown;
      }
    | undefined;
  const executionId =
    typeof body?.executionId === "string" ? body.executionId.trim() : "";
  if (
    !Exit.isSuccess(Schema.decodeUnknownExit(ExecutionIdSchema)(executionId))
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid executionId",
      }),
    );
    return true;
  }
  if (
    typeof body?.disposition !== "string" ||
    !isOutcomeUnknownDisposition(body.disposition)
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "disposition must be MarkCompleted, Abandon, or ReExecute",
      }),
    );
    return true;
  }
  const disposition: OutcomeUnknownDisposition = body.disposition;
  const requestedActionId =
    typeof body?.actionId === "string" && body.actionId.trim().length > 0
      ? body.actionId.trim()
      : undefined;
  const note =
    typeof body?.note === "string" && body.note.trim().length > 0
      ? body.note.trim().slice(0, 500)
      : null;

  const sql = config.sql;
  const nowIso = new Date().toISOString();
  type FallbackOutcome =
    | { readonly kind: "not-found" }
    | {
        readonly kind: "use-canonical";
        readonly workId: string;
        readonly actionId: string;
      }
    | {
        readonly kind: "resolved";
        readonly workspaceId: string;
        readonly dispositionId: string;
        readonly actionId: string;
      };

  let outcome: FallbackOutcome;
  try {
    outcome = await Effect.runPromise(
      withSerializedSqliteWrite(
        sql,
        Effect.gen(function* () {
          const execRows = yield* sql.unsafe<FallbackExecutionRow>(
            `SELECT execution_id, workspace_id, episode_kind, episode_ref,
                    settlement_kind, settlement_json
               FROM executions
              WHERE execution_id = ? AND project_id = ?`,
            [executionId, projectId],
          );
          const exec = execRows[0];
          if (exec === undefined) {
            return { kind: "not-found" as const };
          }
          let settlementRefs: ReadonlyArray<string> = [];
          if (
            exec.settlement_kind === "OutcomeUnknown" &&
            exec.settlement_json !== null
          ) {
            try {
              const parsed = JSON.parse(exec.settlement_json) as {
                readonly reconciliation?: {
                  readonly invocationRefs?: ReadonlyArray<unknown>;
                };
              };
              const refs = parsed?.reconciliation?.invocationRefs;
              if (Array.isArray(refs)) {
                settlementRefs = refs.filter(
                  (item): item is string =>
                    typeof item === "string" && item.length > 0,
                );
              }
            } catch {
              settlementRefs = [];
            }
          }

          let workId = "";
          if (
            exec.episode_kind === "WorkEpisode" &&
            typeof exec.episode_ref === "string" &&
            exec.episode_ref.length > 0
          ) {
            workId = exec.episode_ref;
            const workRows = yield* sql.unsafe<{
              readonly lifecycle: string;
            }>(
              "SELECT lifecycle FROM works WHERE work_id = ? AND project_id = ?",
              [workId, projectId],
            );
            const candidateAction =
              requestedActionId ?? settlementRefs[0] ?? "";
            if (
              workRows[0]?.lifecycle === "Open" &&
              exec.settlement_kind === "OutcomeUnknown" &&
              candidateAction.length > 0 &&
              settlementRefs.includes(candidateAction)
            ) {
              return {
                kind: "use-canonical" as const,
                workId,
                actionId: candidateAction,
              };
            }
          }

          const actionId =
            requestedActionId ?? settlementRefs[0] ?? exec.execution_id;
          const dispositionId = `oud_fb_${randomUUID()}`;
          const seqRows = yield* sql.unsafe<{ readonly last_sequence: number }>(
            "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES (?, 1) ON CONFLICT(project_id) DO UPDATE SET last_sequence = last_sequence + 1 RETURNING last_sequence",
            [projectId],
          );
          const sequence = Number(seqRows[0]?.last_sequence ?? 1);
          const payload = {
            dispositionId,
            workId,
            executionId: exec.execution_id,
            actionId,
            disposition,
            note,
            remainingUnresolvedActionIds: [] as string[],
            allActionsResolved: true,
            workCancelled: false,
            fallbackResolved: true,
          };
          yield* sql.unsafe(
            `INSERT INTO domain_events (
               event_id, project_id, sequence, event_type, event_version,
               occurred_at, aggregate_ref, actor, caused_by_command_id,
               caused_by_event_id, correlation_ref, payload_json
             ) VALUES (?, ?, ?, 'OutcomeUnknownResolved', 1, ?, ?, ?, NULL, NULL, NULL, ?)`,
            [
              `evt_${randomUUID()}`,
              projectId,
              sequence,
              nowIso,
              exec.execution_id,
              String(principal),
              JSON.stringify(payload),
            ],
          );
          if (workId.length > 0 && disposition === "Abandon") {
            yield* sql
              .unsafe("DELETE FROM work_waits WHERE work_id = ?", [workId])
              .pipe(Effect.ignore);
          }
          return {
            kind: "resolved" as const,
            workspaceId: exec.workspace_id,
            dispositionId,
            actionId,
          };
        }),
      ),
    );
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to resolve OutcomeUnknown escalation",
      }),
    );
    return true;
  }

  if (outcome.kind === "not-found") {
    sendProblem(
      response,
      makeProblem("execution/not-found", "not-found", "non-retryable", {
        executionId,
      }),
    );
    return true;
  }
  if (outcome.kind === "use-canonical") {
    sendProblem(
      response,
      makeProblem(
        "outcome-unknown/use-canonical-command",
        "conflict",
        "non-retryable",
        {
          detail:
            "Open Work OutcomeUnknown must be resolved via ResolveOutcomeUnknownAction command",
          workId: outcome.workId,
          actionId: outcome.actionId,
        },
      ),
    );
    return true;
  }

  await publishLiveWatermark(config, {
    projectId,
    workspaceId: outcome.workspaceId,
  });
  if (disposition === "ReExecute") {
    void config.runRecoverySweep?.().catch(() => undefined);
  }

  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      resolved: true,
      projectId,
      workspaceId: outcome.workspaceId,
      executionId,
      actionId: outcome.actionId,
      dispositionId: outcome.dispositionId,
      disposition,
    },
  });
  return true;
};

export const handleProjectAttentionActionRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  principal: Principal,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (!isProjectAttentionActionRoute(path)) return false;

  if (method.toUpperCase() !== "POST") {
    sendMethodNotAllowed(response, ["POST"]);
    return true;
  }

  const ackMatch = ACKNOWLEDGE_ATTENTION_PATTERN.exec(path);
  if (ackMatch !== null) {
    const projectId = safeDecodePathSegment(ackMatch[1] ?? "");
    if (
      projectId === null ||
      !Exit.isSuccess(Schema.decodeUnknownExit(ProjectIdSchema)(projectId))
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "invalid projectId",
          },
        ),
      );
      return true;
    }
    return handleAcknowledgeAttention(
      request,
      response,
      projectId,
      principal,
      config,
    );
  }

  const abandonMatch = ABANDON_VERIFICATION_PATTERN.exec(path);
  if (abandonMatch !== null) {
    const projectId = safeDecodePathSegment(abandonMatch[1] ?? "");
    const verificationId = safeDecodePathSegment(abandonMatch[2] ?? "");
    if (
      projectId === null ||
      verificationId === null ||
      !Exit.isSuccess(Schema.decodeUnknownExit(ProjectIdSchema)(projectId))
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "invalid projectId or verificationId",
          },
        ),
      );
      return true;
    }
    return handleAbandonVerification(
      request,
      response,
      projectId,
      verificationId,
      principal,
      config,
    );
  }

  const fallbackMatch = RESOLVE_OUTCOME_UNKNOWN_FALLBACK_PATTERN.exec(path);
  if (fallbackMatch !== null) {
    const projectId = safeDecodePathSegment(fallbackMatch[1] ?? "");
    if (
      projectId === null ||
      !Exit.isSuccess(Schema.decodeUnknownExit(ProjectIdSchema)(projectId))
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "invalid projectId",
          },
        ),
      );
      return true;
    }
    return handleResolveOutcomeUnknownFallback(
      request,
      response,
      projectId,
      principal,
      config,
    );
  }

  return false;
};
