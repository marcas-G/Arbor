import { posix } from "node:path";
import { Effect } from "effect";
import { boundedJsonObservation } from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";
import { classifyShellCommand } from "../shell-risk-classifier.js";

const VALID_ACTIONS = new Set(["start", "list", "status", "logs", "stop"]);
const DEFAULT_TIMEOUT_MS = 300_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_TAIL_CHARS = 4_000;
const MAX_TAIL_CHARS = 12_000;
const LIST_TAIL_CHARS = 512;
const MAX_COMMAND_CHARS = 8_000;

type BackgroundProcessAction = "start" | "list" | "status" | "logs" | "stop";

interface ParsedBackgroundProcessArgs {
  readonly action: BackgroundProcessAction;
  readonly command?: string;
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly processId?: string;
  readonly tailChars: number;
}

const validateRelativeCwd = (rawCwd: unknown): string | null => {
  if (typeof rawCwd !== "string") return null;
  const trimmed = rawCwd.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 1_024 ||
    trimmed.includes("\0") ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    (trimmed.length >= 2 && trimmed[1] === ":")
  ) {
    return null;
  }
  const normalized = posix.normalize(trimmed);
  if (normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  return normalized;
};

const parseBackgroundProcessArgs = (
  argumentsJson: string,
):
  | { readonly ok: true; readonly args: ParsedBackgroundProcessArgs }
  | { readonly ok: false; readonly reason: string } => {
  let raw: unknown;
  try {
    raw = JSON.parse(argumentsJson);
  } catch {
    return {
      ok: false,
      reason: "background_process arguments are not valid JSON",
    };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      reason: "background_process arguments must be a JSON object",
    };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.action !== "string" || !VALID_ACTIONS.has(obj.action)) {
    return {
      ok: false,
      reason:
        "background_process action must be one of start, list, status, logs, stop",
    };
  }
  const action = obj.action as BackgroundProcessAction;

  let cwd: string | undefined;
  if (obj.cwd !== undefined) {
    const validated = validateRelativeCwd(obj.cwd);
    if (validated === null) {
      return {
        ok: false,
        reason: "cwd must be a relative path inside the workspace",
      };
    }
    cwd = validated;
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (obj.timeoutMs !== undefined) {
    if (typeof obj.timeoutMs !== "number" || !Number.isFinite(obj.timeoutMs)) {
      return { ok: false, reason: "timeoutMs must be a positive integer" };
    }
    timeoutMs = Math.max(
      MIN_TIMEOUT_MS,
      Math.min(MAX_TIMEOUT_MS, Math.trunc(obj.timeoutMs)),
    );
  }

  let tailChars = DEFAULT_TAIL_CHARS;
  if (obj.tailChars !== undefined) {
    if (
      typeof obj.tailChars !== "number" ||
      !Number.isInteger(obj.tailChars) ||
      obj.tailChars < 1 ||
      obj.tailChars > MAX_TAIL_CHARS
    ) {
      return {
        ok: false,
        reason: `tailChars must be an integer between 1 and ${MAX_TAIL_CHARS}`,
      };
    }
    tailChars = obj.tailChars;
  }

  if (action === "start") {
    if (
      typeof obj.command !== "string" ||
      obj.command.trim().length === 0 ||
      obj.command.length > MAX_COMMAND_CHARS
    ) {
      return {
        ok: false,
        reason: `start requires a non-empty command up to ${MAX_COMMAND_CHARS} characters`,
      };
    }
    return {
      ok: true,
      args: {
        action,
        command: obj.command,
        ...(cwd === undefined ? {} : { cwd }),
        timeoutMs,
        tailChars,
      },
    };
  }

  if (action === "status" || action === "logs" || action === "stop") {
    if (
      typeof obj.processId !== "string" ||
      obj.processId.trim().length === 0
    ) {
      return {
        ok: false,
        reason: `${action} requires a non-empty processId`,
      };
    }
    return {
      ok: true,
      args: {
        action,
        processId: obj.processId.trim(),
        timeoutMs,
        tailChars,
      },
    };
  }

  return {
    ok: true,
    args: { action, timeoutMs, tailChars },
  };
};

const jsonResult = (
  settlement: { readonly _tag: "Success" | "ExpectedFailure" },
  payload: Record<string, unknown>,
): ToolExecutionResult => {
  const rawText = JSON.stringify(payload);
  return {
    settlement,
    observation: boundedJsonObservation(
      () => ({ value: payload, truncated: false }),
      { fullRawText: rawText },
    ),
    resultRef: null,
  };
};

const sliceTail = (
  text: string,
  maxChars: number,
): {
  readonly outputTail: string;
  readonly truncated: boolean;
} =>
  text.length <= maxChars
    ? { outputTail: text, truncated: false }
    : { outputTail: text.slice(text.length - maxChars), truncated: true };

/** Built-in tool `background_process@1`: manages sandboxed workspace background processes. */
export const backgroundProcessExecutor: ToolExecutor = {
  name: "background_process",
  write: true,
  requiresApproval: (intent) => {
    const parsed = parseBackgroundProcessArgs(intent.argumentsJson);
    if (!parsed.ok) return true;
    if (parsed.args.action !== "start") return false;
    return (
      classifyShellCommand(parsed.args.command ?? "", { mode: "Ask" })
        .decision === "RequireApproval"
    );
  },
  execute: ({ intent, context, backgroundProcess }) =>
    Effect.gen(function* () {
      const parsed = parseBackgroundProcessArgs(intent.argumentsJson);
      if (!parsed.ok) {
        return jsonResult(
          { _tag: "ExpectedFailure" },
          { action: "invalid", error: parsed.reason },
        );
      }
      const { action } = parsed.args;
      if (backgroundProcess === undefined) {
        return jsonResult(
          { _tag: "ExpectedFailure" },
          {
            action,
            error:
              "background process capability is not available in this runtime",
          },
        );
      }

      if (action === "list") {
        const entries = yield* backgroundProcess.list(context.workspaceId);
        return jsonResult(
          { _tag: "Success" },
          {
            action: "list",
            count: entries.length,
            processes: entries.map((entry) => ({
              processId: entry.processId,
              command: entry.command,
              cwd: entry.cwd,
              status: entry.status,
              exitCode: entry.exitCode,
              startedAt: entry.startedAt,
              endedAt: entry.endedAt,
              outputTail: sliceTail(entry.outputTail, LIST_TAIL_CHARS)
                .outputTail,
            })),
          },
        );
      }

      if (action === "status" || action === "logs") {
        const processId = parsed.args.processId ?? "";
        const found = yield* backgroundProcess.inspect(
          context.workspaceId,
          processId,
        );
        if (found === undefined) {
          return jsonResult(
            { _tag: "ExpectedFailure" },
            {
              action,
              processId,
              error: `background process ${processId} was not found in this workspace`,
            },
          );
        }
        const tailed = sliceTail(found.outputTail, parsed.args.tailChars);
        return jsonResult(
          { _tag: "Success" },
          {
            action,
            processId: found.processId,
            command: found.command,
            cwd: found.cwd,
            status: found.status,
            exitCode: found.exitCode,
            startedAt: found.startedAt,
            endedAt: found.endedAt,
            outputTail: tailed.outputTail,
            truncated: tailed.truncated,
            ...(found.status === "running" && found.outputTail.length === 0
              ? {
                  note: "Process is running; output tail is populated when the sandboxed process exits or flushes.",
                }
              : {}),
          },
        );
      }

      if (action === "stop") {
        const processId = parsed.args.processId ?? "";
        const stopped = yield* backgroundProcess.stop(
          context.workspaceId,
          processId,
        );
        if (stopped === undefined) {
          return jsonResult(
            { _tag: "ExpectedFailure" },
            {
              action: "stop",
              processId,
              error: `background process ${processId} was not found in this workspace`,
            },
          );
        }
        return jsonResult(
          { _tag: "Success" },
          {
            action: "stop",
            processId: stopped.processId,
            status: stopped.status,
            exitCode: stopped.exitCode,
            process: stopped,
          },
        );
      }

      const command = parsed.args.command ?? "";
      const decision = classifyShellCommand(command, { mode: "Ask" }).decision;
      if (decision === "Deny") {
        return jsonResult(
          { _tag: "ExpectedFailure" },
          {
            action: "start",
            error: "command denied by shell policy",
          },
        );
      }

      const started = yield* backgroundProcess.start({
        workspaceId: context.workspaceId,
        command,
        ...(parsed.args.cwd === undefined ? {} : { cwd: parsed.args.cwd }),
        timeoutMs: parsed.args.timeoutMs,
      });
      if (started.unavailable === true) {
        return jsonResult(
          { _tag: "ExpectedFailure" },
          {
            action: "start",
            processId: started.processId,
            status: started.status,
            exitCode: started.exitCode,
            outputTail: started.outputTail,
            error:
              "sandboxed background process runner is unavailable in this environment",
          },
        );
      }
      return jsonResult(
        { _tag: "Success" },
        {
          action: "start",
          processId: started.processId,
          status: started.status,
          command,
          cwd: parsed.args.cwd ?? ".",
          exitCode: started.exitCode,
          outputTail: started.outputTail,
        },
      );
    }),
};
