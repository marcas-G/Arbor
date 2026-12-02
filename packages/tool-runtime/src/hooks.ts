import type { SandboxProcessRunner } from "@arbor/ports";
import { Effect } from "effect";

/**
 * Deterministic Lifecycle Hooks engine (Issue 215):
 * Supports `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact`,
 * `PreClaimCompletion`, and `OnStop`.
 *
 * Exit code contract:
 *  - `0`: allow / proceed
 *  - `2`: deterministic block — feed `stderr` back to the model as feedback
 *  - other non-zero: warning (or block when `failClosed === true`)
 *
 * Command hooks route exclusively through `SandboxProcessRunner` (never raw
 * `node:child_process`).
 */

export type LifecycleHookEventName =
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "PreCompact"
  | "PreClaimCompletion"
  | "OnStop";

export interface LifecycleHookRule {
  readonly id: string;
  readonly event: LifecycleHookEventName;
  readonly enabled: boolean;
  /** Optional substring or glob-style matcher against tool name or path. */
  readonly matcher?: string;
  readonly kind: "command" | "webhook";
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly webhookUrl?: string;
  readonly timeoutMs?: number;
  readonly failClosed?: boolean;
}

export interface LifecycleHookPayload {
  readonly event: LifecycleHookEventName;
  readonly workspaceId: string;
  readonly workId?: string;
  readonly toolName?: string;
  readonly targetPath?: string;
  readonly promptText?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LifecycleHookExecutionRecord {
  readonly hookId: string;
  readonly decision: "allow" | "block" | "warn";
  readonly exitCode: number | null;
  readonly feedbackToModel?: string;
  readonly stdout?: string;
  readonly stderr?: string;
}

export interface LifecycleHookAggregateResult {
  readonly allowed: boolean;
  readonly blockedByHookId?: string;
  readonly feedbackToModel?: string;
  readonly records: ReadonlyArray<LifecycleHookExecutionRecord>;
}

const matchesHookPattern = (
  matcher: string | undefined,
  payload: LifecycleHookPayload,
): boolean => {
  if (matcher === undefined || matcher.trim().length === 0 || matcher === "*") {
    return true;
  }
  const haystack = [
    payload.toolName ?? "",
    payload.targetPath ?? "",
    payload.event,
  ].join(" ");
  const escaped = matcher
    .trim()
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*/gu, ".*");
  return new RegExp(escaped, "i").test(haystack);
};

export type HookWebhookFetch = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Record<string, string>;
    readonly body: string;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

export const runLifecycleHooks = async (options: {
  readonly rules: ReadonlyArray<LifecycleHookRule>;
  readonly payload: LifecycleHookPayload;
  readonly processRunner?: SandboxProcessRunner;
  readonly fetchImpl?: HookWebhookFetch;
}): Promise<LifecycleHookAggregateResult> => {
  const matching = options.rules.filter(
    (rule) =>
      rule.enabled &&
      rule.event === options.payload.event &&
      matchesHookPattern(rule.matcher, options.payload),
  );
  const records: LifecycleHookExecutionRecord[] = [];
  const payloadJson = JSON.stringify(options.payload);

  for (const rule of matching) {
    if (rule.kind === "webhook" && typeof rule.webhookUrl === "string") {
      const fetchFn: HookWebhookFetch =
        options.fetchImpl ??
        ((url, init) => fetch(url, init) as ReturnType<HookWebhookFetch>);
      try {
        const res = await fetchFn(rule.webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: payloadJson,
        });
        const body = (await res.text()).trim();
        if (res.status === 422 || res.status === 403) {
          const feedback = body || `Blocked by webhook hook ${rule.id}`;
          records.push({
            hookId: rule.id,
            decision: "block",
            exitCode: 2,
            feedbackToModel: feedback,
          });
          return {
            allowed: false,
            blockedByHookId: rule.id,
            feedbackToModel: feedback,
            records,
          };
        }
        if (!res.ok && rule.failClosed === true) {
          const feedback = `Hook ${rule.id} failed closed with HTTP ${res.status}`;
          records.push({
            hookId: rule.id,
            decision: "block",
            exitCode: res.status,
            feedbackToModel: feedback,
          });
          return {
            allowed: false,
            blockedByHookId: rule.id,
            feedbackToModel: feedback,
            records,
          };
        }
        records.push({
          hookId: rule.id,
          decision: res.ok ? "allow" : "warn",
          exitCode: res.ok ? 0 : res.status,
          stdout: body,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (rule.failClosed === true) {
          records.push({
            hookId: rule.id,
            decision: "block",
            exitCode: null,
            feedbackToModel: `Hook ${rule.id} error: ${msg}`,
          });
          return {
            allowed: false,
            blockedByHookId: rule.id,
            feedbackToModel: `Hook ${rule.id} error: ${msg}`,
            records,
          };
        }
        records.push({
          hookId: rule.id,
          decision: "warn",
          exitCode: null,
          stderr: msg,
        });
      }
      continue;
    }

    if (
      rule.kind === "command" &&
      typeof rule.command === "string" &&
      rule.command.trim().length > 0 &&
      options.processRunner !== undefined
    ) {
      const b64Payload = Buffer.from(payloadJson, "utf8").toString("base64");
      const escapedCmd = [rule.command, ...(rule.args ?? [])]
        .map((part) => `'${part.replace(/'/gu, "'\\''")}'`)
        .join(" ");
      const outcome = await Effect.runPromise(
        options.processRunner({
          executable: "/bin/sh",
          args: [
            "-c",
            `printf '%s' '${b64Payload}' | base64 -d | ${escapedCmd}`,
          ],
          cwd: { mount: "workspace", path: "." },
          ambientEnvironment: {
            ARBOR_HOOK_EVENT: options.payload.event,
            ARBOR_WORKSPACE_ID: options.payload.workspaceId,
            ...(options.payload.toolName !== undefined
              ? { ARBOR_TOOL_NAME: options.payload.toolName }
              : {}),
          },
          requestedTimeoutMs: rule.timeoutMs ?? 15_000,
        }),
      );
      if (outcome._tag !== "Completed") {
        const msg = `Hook ${rule.id} process did not complete (${outcome._tag})`;
        if (rule.failClosed === true) {
          records.push({
            hookId: rule.id,
            decision: "block",
            exitCode: null,
            feedbackToModel: msg,
          });
          return {
            allowed: false,
            blockedByHookId: rule.id,
            feedbackToModel: msg,
            records,
          };
        }
        records.push({
          hookId: rule.id,
          decision: "warn",
          exitCode: null,
          stderr: msg,
        });
        continue;
      }

      if (outcome.exitCode === 0) {
        records.push({
          hookId: rule.id,
          decision: "allow",
          exitCode: 0,
          stdout: outcome.stdout,
          stderr: outcome.stderr,
        });
        continue;
      }

      if (outcome.exitCode === 2 || rule.failClosed === true) {
        const feedback =
          outcome.stderr.trim() ||
          outcome.stdout.trim() ||
          `Blocked by lifecycle hook ${rule.id} (exit ${outcome.exitCode})`;
        records.push({
          hookId: rule.id,
          decision: "block",
          exitCode: outcome.exitCode,
          feedbackToModel: feedback,
          stdout: outcome.stdout,
          stderr: outcome.stderr,
        });
        return {
          allowed: false,
          blockedByHookId: rule.id,
          feedbackToModel: feedback,
          records,
        };
      }

      records.push({
        hookId: rule.id,
        decision: "warn",
        exitCode: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
      });
    }
  }

  return { allowed: true, records };
};
