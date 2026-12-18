import { randomUUID } from "node:crypto";
import type { CronScheduleRuleDto } from "@arbor/api-contracts";
import { newUuid7 } from "@arbor/application";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { makeNotificationSettingsStore } from "../settings/notification-settings.js";
import { LOCAL_PRINCIPAL } from "../transport/auth.js";
import type { HttpShell } from "../transport/http.js";
import { makeCronScheduleStore } from "./cron-and-git-pr.js";

const CRON_TICK_INTERVAL_MS = 30_000;
const WEBHOOK_POLL_INTERVAL_MS = 15_000;

const utcMinuteBucket = (iso: string): string => iso.slice(0, 16);

export interface CronDispatchDeps {
  readonly hostConfigDir: string;
  readonly sql: SqlClient;
  readonly http: HttpShell;
  readonly principal?: string;
  readonly onDispatched?: () => Promise<void>;
}

const resolveScheduleTarget = async (
  sql: SqlClient,
  requestedWorkspaceId: string,
): Promise<{
  readonly projectId: string;
  readonly workspaceId: string;
} | null> => {
  const rows = await Effect.runPromise(
    withSerializedSqliteRead(
      sql,
      requestedWorkspaceId === "root" ||
        requestedWorkspaceId.trim().length === 0
        ? sql.unsafe<{
            readonly project_id: string;
            readonly workspace_id: string;
          }>(
            `SELECT project_id, workspace_id FROM workspaces
              WHERE parent_workspace_id IS NULL
              ORDER BY rowid DESC LIMIT 1`,
          )
        : sql.unsafe<{
            readonly project_id: string;
            readonly workspace_id: string;
          }>(
            `SELECT project_id, workspace_id FROM workspaces
              WHERE workspace_id = ? LIMIT 1`,
            [requestedWorkspaceId],
          ),
    ),
  ).catch(() => []);
  const row = rows[0];
  if (row === undefined) return null;
  return { projectId: row.project_id, workspaceId: row.workspace_id };
};

export const runCronScheduleNow = async (
  deps: CronDispatchDeps,
  rule: CronScheduleRuleDto,
  now = new Date(),
): Promise<{
  readonly ok: boolean;
  readonly ranAt?: string;
  readonly error?: string;
}> => {
  const target = await resolveScheduleTarget(deps.sql, rule.workspaceId);
  if (target === null) {
    return {
      ok: false,
      error: `Workspace not found for schedule ${rule.id}: ${rule.workspaceId}`,
    };
  }
  const nowIso = now.toISOString();
  const commandId = `cmd_${newUuid7("cron-schedule", `${rule.id}:${nowIso}:${randomUUID()}`)}`;
  const res = await Effect.runPromise(
    deps.http.handle({
      method: "POST",
      path: "/commands",
      body: {
        commandType: "SubmitHumanMessage",
        commandId,
        projectId: target.projectId,
        actor: deps.principal ?? LOCAL_PRINCIPAL,
        issuedAt: nowIso,
        payload: {
          rootWorkspaceId: target.workspaceId,
          content: `[Scheduled: ${rule.name}]\n${rule.prompt}`,
        },
      },
    }),
  ).catch((error) => ({
    ok: false as const,
    status: 500,
    problem: { detail: error instanceof Error ? error.message : String(error) },
  }));
  if (!res.ok) {
    return {
      ok: false,
      error: `Schedule dispatch failed (HTTP ${res.status})`,
    };
  }
  makeCronScheduleStore(deps.hostConfigDir).markRan(rule.id, nowIso);
  await deps.onDispatched?.().catch(() => undefined);
  return { ok: true, ranAt: nowIso };
};

export const startCronScheduleRunner = (
  deps: CronDispatchDeps,
): {
  readonly stop: () => void;
  readonly tickNow: (now?: Date) => Promise<void>;
} => {
  let busy = false;
  const tickNow = async (now = new Date()): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      const store = makeCronScheduleStore(deps.hostConfigDir);
      const bucket = utcMinuteBucket(now.toISOString());
      const due = store.dueAt(now);
      for (const rule of due) {
        if (
          typeof rule.lastRunAt === "string" &&
          utcMinuteBucket(rule.lastRunAt) === bucket
        ) {
          continue;
        }
        await runCronScheduleNow(deps, rule, now);
      }
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => {
    void tickNow().catch(() => undefined);
  }, CRON_TICK_INTERVAL_MS);
  timer.unref?.();

  return {
    stop: () => clearInterval(timer),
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
