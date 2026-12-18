import { lookup } from "node:dns/promises";
import type { SandboxProcessRunner } from "@arbor/ports";
import { Effect } from "effect";
import {
  ipFamily,
  stripIpv6Brackets,
  validatePublicHttpUrl,
  validateResolvedAddresses,
} from "./tools/network-safety.js";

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

export const matchesHookPattern = (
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
  ]
    .join(" ")
    .toLowerCase();
  const trimmed = matcher.trim().toLowerCase();
  const segments = trimmed.split(/\*+/u).filter((s) => s.length > 0);
  if (segments.length === 0) return true;
  let cursor = 0;
  for (const segment of segments) {
    const idx = haystack.indexOf(segment, cursor);
    if (idx === -1) return false;
    cursor = idx + segment.length;
  }
  return true;
};

export type HookWebhookFetch = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly redirect?: "error";
    readonly signal?: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
  readonly body?: ReadableStream<Uint8Array> | null;
}>;

const MAX_WEBHOOK_RESPONSE_BYTES = 256 * 1024;

const readBoundedWebhookText = async (
  res: Awaited<ReturnType<HookWebhookFetch>>,
  maxBytes: number,
): Promise<string> => {
  if (res.body !== undefined && res.body !== null) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let completed = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          completed = true;
          break;
        }
        if (value === undefined) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          throw new Error(`Webhook response exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(merged);
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`Webhook response exceeded ${maxBytes} bytes`);
  }
  return text;
};

export const runLifecycleHooks = async (options: {
  readonly rules: ReadonlyArray<LifecycleHookRule>;
  readonly payload: LifecycleHookPayload;
  readonly processRunner?: SandboxProcessRunner;
  readonly fetchImpl?: HookWebhookFetch;
  readonly resolveHost?: (hostname: string) => Promise<ReadonlyArray<string>>;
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
      const controller = new AbortController();
      const timeoutMs = rule.timeoutMs ?? 15_000;
      const timer = setTimeout(() => {
        controller.abort(
          new Error(`Webhook hook ${rule.id} timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      try {
        const safeUrl = validatePublicHttpUrl(rule.webhookUrl);
        if (safeUrl === undefined) {
          throw new Error("Webhook URL denied by SSRF policy");
        }
        const bareHost = stripIpv6Brackets(safeUrl.hostname);
        if (ipFamily(bareHost) === 0) {
          const resolveFn =
            options.resolveHost ??
            (async (hostname: string) => {
              const entries = await lookup(hostname, { all: true });
              return entries.map((entry) => entry.address);
            });
          const addresses = await resolveFn(bareHost);
          if (!validateResolvedAddresses(addresses)) {
            throw new Error("Webhook host resolved to a denied IP address");
          }
        }
        const res = await fetchFn(safeUrl.href, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: payloadJson,
          redirect: "error",
          signal: controller.signal,
        });
        const body = (
          await readBoundedWebhookText(res, MAX_WEBHOOK_RESPONSE_BYTES)
        ).trim();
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
      } finally {
        clearTimeout(timer);
      }
      continue;
    }

    if (
      rule.kind === "command" &&
      typeof rule.command === "string" &&
      rule.command.trim().length > 0
    ) {
      if (options.processRunner === undefined) {
        const msg = `Hook ${rule.id} requires a process runner, which is unavailable`;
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
      const b64Payload = Buffer.from(payloadJson, "utf8").toString("base64");
      const quoteSh = (part: string): string =>
        `'${part.replace(/'/gu, "'\\''")}'`;
      const escapedCmd = [rule.command, ...(rule.args ?? [])]
        .map(quoteSh)
        .join(" ");
      const envAssignments = [
        `export ARBOR_HOOK_EVENT=${quoteSh(options.payload.event)};`,
        `export ARBOR_WORKSPACE_ID=${quoteSh(options.payload.workspaceId)};`,
        ...(options.payload.toolName !== undefined
          ? [`export ARBOR_TOOL_NAME=${quoteSh(options.payload.toolName)};`]
          : []),
      ].join(" ");
      const outcome = await Effect.runPromise(
        options.processRunner({
          executable: "/bin/sh",
          args: [
            "-c",
            `${envAssignments} printf '%s' '${b64Payload}' | base64 -d | ${escapedCmd}`,
          ],
          cwd: { mount: "workspace", path: "." },
          ambientEnvironment: {
            ...(process.env.PATH !== undefined
              ? { PATH: process.env.PATH }
              : {}),
            ...(process.env.HOME !== undefined
              ? { HOME: process.env.HOME }
              : {}),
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
