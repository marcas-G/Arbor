import { randomUUID } from "node:crypto";
import type { CronScheduleRuleDto } from "@arbor/api-contracts";
import {
  type CommandGatewayService,
  newUuid7,
  type SubmitHumanMessagePayload,
  type SubmitHumanMessageResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  Principal,
  ProjectId,
  parse,
  WorkspaceId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { makeNotificationSettingsStore } from "../settings/notification-settings.js";
import { LOCAL_PRINCIPAL } from "../transport/auth.js";
import type { HttpShell } from "../transport/http.js";
import {
  cronUtcMinuteBucket,
  makeCronScheduleStore,
} from "./cron-and-git-pr.js";

const CRON_TICK_INTERVAL_MS = 30_000;
const WEBHOOK_POLL_INTERVAL_MS = 15_000;

export interface CronDispatchDeps {
  readonly hostConfigDir: string;
  readonly sql: SqlClient;
  readonly gateway?: CommandGatewayService;
  readonly http?: HttpShell;
  readonly principal?: string;
  readonly isModelConfigured?: () => boolean;
  readonly onDispatched?: () => Promise<void>;
}

const resolveScheduleHumanPrincipal = (
  principal: string | undefined,
): Principal => {
  if (principal?.startsWith("user:") && principal.length > "user:".length) {
    try {
      return parse(Principal)(principal);
    } catch {
      // Fall through to LOCAL_PRINCIPAL if non-conforming.
    }
  }
  return parse(Principal)(LOCAL_PRINCIPAL);
};

const resolveScheduleTarget = async (
  sql: SqlClient,
  requestedWorkspaceId: string,
): Promise<{
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
} | null> => {
  const trimmed = requestedWorkspaceId.trim();
  const rows = await Effect.runPromise(
    withSerializedSqliteRead(
      sql,
      trimmed === "root" || trimmed.length === 0
        ? sql.unsafe<{
            readonly project_id: string;
            readonly workspace_id: string;
          }>(
            `SELECT w.project_id, w.workspace_id
               FROM workspaces w
               INNER JOIN projects p ON p.project_id = w.project_id
              WHERE w.parent_workspace_id IS NULL
                AND w.lifecycle = 'Active'
                AND p.lifecycle = 'Open'
              ORDER BY w.rowid DESC LIMIT 1`,
          )
        : sql.unsafe<{
            readonly project_id: string;
            readonly workspace_id: string;
          }>(
            `SELECT w.project_id, w.workspace_id
               FROM workspaces w
               INNER JOIN projects p ON p.project_id = w.project_id
              WHERE w.workspace_id = ?
                AND w.lifecycle = 'Active'
                AND p.lifecycle = 'Open'
              LIMIT 1`,
            [trimmed],
          ),
    ),
  ).catch(() => []);
  const row = rows[0];
  if (row === undefined) return null;
  try {
    return {
      projectId: parse(ProjectId)(row.project_id),
      workspaceId: parse(WorkspaceId)(row.workspace_id),
    };
  } catch {
    return null;
  }
};

export const runCronScheduleNow = async (
  deps: CronDispatchDeps,
  rule: CronScheduleRuleDto,
  now = new Date(),
  options?: { readonly triggerMode?: "scheduled" | "manual" },
): Promise<{
  readonly ok: boolean;
  readonly ranAt?: string;
  readonly error?: string;
}> => {
  if (deps.isModelConfigured !== undefined && !deps.isModelConfigured()) {
    return {
      ok: false,
      error: "Model is not configured; refusing to start scheduled task",
    };
  }
  const target = await resolveScheduleTarget(deps.sql, rule.workspaceId);
  if (target === null) {
    return {
      ok: false,
      error: `Active workspace not found for schedule ${rule.id}: ${rule.workspaceId}`,
    };
  }
  const nowIso = now.toISOString();
  const triggerMode = options?.triggerMode ?? "manual";
  const minuteBucket = cronUtcMinuteBucket(now);
  const idempotencySeed =
    triggerMode === "scheduled" && minuteBucket.length > 0
      ? `${rule.id}:${minuteBucket}`
      : `${rule.id}:${nowIso}:${randomUUID()}`;
  const commandId = parse(CommandId)(
    `cmd_${newUuid7("cron-schedule", idempotencySeed)}`,
  );
  const messageId = `msg_${newUuid7("cron-schedule-msg", idempotencySeed)}`;
  const humanPrincipal = resolveScheduleHumanPrincipal(deps.principal);
  const actor = parse(Actor)(String(humanPrincipal));
  const payload: SubmitHumanMessagePayload = {
    messageId,
    targetWorkspaceId: target.workspaceId,
    bodyRef: `[Scheduled: ${rule.name}]\n${rule.prompt}`,
  };

  if (deps.gateway !== undefined) {
    const outcome = await Effect.runPromise(
      deps.gateway
        .execute<SubmitHumanMessagePayload, SubmitHumanMessageResult>(
          {
            commandType: "SubmitHumanMessage",
            commandId,
            projectId: target.projectId,
            actor,
            issuedAt: nowIso,
            payload,
          },
          {
            _tag: "External",
            principal: humanPrincipal,
          },
          {
            _tag: "SubmitHumanMessageAuthority",
            principal: humanPrincipal,
            commandId,
            semanticRequestFingerprint: semanticRequestFingerprint({
              commandType: "SubmitHumanMessage",
              projectId: target.projectId,
              actor,
              schemaVersion: "1",
              payload,
            }),
            projectId: target.projectId,
            targetWorkspaceId: target.workspaceId,
            messageId,
          },
        )
        .pipe(Effect.result),
    );
    if (outcome._tag === "Failure") {
      return {
        ok: false,
        error: `Schedule dispatch failed: ${String(outcome.failure)}`,
      };
    }
    const resolutionTag = outcome.success.resolution._tag;
    if (resolutionTag !== "Committed") {
      return {
        ok: false,
        error: `Schedule dispatch rejected (${resolutionTag})`,
      };
    }
  } else if (deps.http !== undefined) {
    const res = await Effect.runPromise(
      deps.http.handle({
        method: "POST",
        path: "/commands",
        body: {
          commandType: "SubmitHumanMessage",
          commandId,
          projectId: target.projectId,
          actor,
          issuedAt: nowIso,
          payload,
        },
      }),
    ).catch((error) => ({
      ok: false as const,
      status: 500,
      problem: {
        detail: error instanceof Error ? error.message : String(error),
      },
    }));
    if (!res.ok) {
      return {
        ok: false,
        error: `Schedule dispatch failed (HTTP ${res.status})`,
      };
    }
  } else {
    return {
      ok: false,
      error: "Schedule command gateway is unavailable",
    };
  }
  makeCronScheduleStore(deps.hostConfigDir).markRan(rule.id, nowIso);
  await deps.onDispatched?.().catch(() => undefined);
  return { ok: true, ranAt: nowIso };
};

export const startCronScheduleRunner = (
  deps: CronDispatchDeps,
  options?: { readonly enableTimer?: boolean },
): {
  readonly stop: () => void;
  readonly tickNow: (now?: Date) => Promise<void>;
} => {
  let busy = false;
  const tickNow = async (now = new Date()): Promise<void> => {
    if (busy) return;
    if (deps.isModelConfigured !== undefined && !deps.isModelConfigured()) {
      return;
    }
    busy = true;
    try {
      const store = makeCronScheduleStore(deps.hostConfigDir);
      const due = store.dueAt(now);
      for (const rule of due) {
        if (deps.isModelConfigured !== undefined && !deps.isModelConfigured()) {
          break;
        }
        await runCronScheduleNow(deps, rule, now, {
          triggerMode: "scheduled",
        }).catch(() => undefined);
      }
    } finally {
      busy = false;
    }
  };

  const timer =
    options?.enableTimer === false
      ? undefined
      : setInterval(() => {
          void tickNow().catch(() => undefined);
        }, CRON_TICK_INTERVAL_MS);
  timer?.unref?.();

  return {
    stop: () => {
      if (timer !== undefined) clearInterval(timer);
    },
    tickNow,
  };
};

interface AttentionViewItem {
  readonly id?: string;
  readonly attentionId?: string;
  readonly severity?: string;
  readonly category?: string;
  readonly kind?: string;
  readonly workspaceId?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly message?: string;
}

export const startNotificationWebhookDispatcher = (deps: {
  readonly dataDir: string;
  readonly sql: SqlClient;
  readonly http: HttpShell;
}): { readonly stop: () => void; readonly pollNow: () => Promise<void> } => {
  const seenKeys = new Set<string>();
  let seeded = false;
  let busy = false;

  const pollNow = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      const store = makeNotificationSettingsStore(deps.dataDir);
      const settings = store.read();
      if (
        settings.webhookUrl === undefined ||
        settings.webhookUrl.trim().length === 0 ||
        settings.webhookEvents.length === 0
      ) {
        seeded = true;
        return;
      }
      const projects = await Effect.runPromise(
        withSerializedSqliteRead(
          deps.sql,
          deps.sql.unsafe<{ readonly project_id: string }>(
            "SELECT project_id FROM projects WHERE lifecycle = 'Open'",
          ),
        ),
      ).catch(() => []);

      for (const proj of projects) {
        const res = await Effect.runPromise(
          deps.http.handle({
            method: "GET",
            path: `/views/project-attention?projectId=${encodeURIComponent(proj.project_id)}`,
          }),
        ).catch(() => null);
        if (
          res === null ||
          !res.ok ||
          typeof res.body !== "object" ||
          res.body === null
        ) {
          continue;
        }
        const rawItems = (
          res.body as { readonly items?: ReadonlyArray<AttentionViewItem> }
        ).items;
        if (!Array.isArray(rawItems)) continue;
        for (const item of rawItems) {
          const itemId = item.attentionId ?? item.id;
          if (typeof itemId !== "string" || itemId.length === 0) continue;
          const isVerification =
            item.category === "Verification" ||
            item.kind === "VerificationReady";
          const kind: "ActionRequired" | "VerificationReady" | null =
            isVerification
              ? "VerificationReady"
              : item.severity === "ActionRequired"
                ? "ActionRequired"
                : null;
          if (kind === null) continue;
          const dedupeKey = `${proj.project_id}:${kind}:${itemId}`;
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
          if (!seeded) continue;
          await store.dispatchWebhook({
            kind,
            workspaceId: item.workspaceId ?? proj.project_id,
            title: item.title ?? kind,
            summary: item.summary ?? item.message ?? "",
          });
        }
      }
      seeded = true;
    } finally {
      busy = false;
    }
  };

  void pollNow().catch(() => undefined);
  const timer = setInterval(() => {
    void pollNow().catch(() => undefined);
  }, WEBHOOK_POLL_INTERVAL_MS);
  timer.unref?.();

  return {
    stop: () => clearInterval(timer),
    pollNow,
  };
};
