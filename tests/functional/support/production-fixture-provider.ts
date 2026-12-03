import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  childExitDiagnostic,
  childHasExited,
} from "./daemon-process-lifecycle.js";

export const MAX_DAEMON_ERROR_CHARS = 12_000;
export const MAX_DAEMON_ERROR_ENTRIES = 24;
export const SAFE_TYPED_ERROR_FIELDS = [
  "tag",
  "stage",
  "reason",
  "name",
  "code",
] as const;

const SAFE_STARTUP_PHASES = new Set([
  "layer.construction.before",
  "layer.construction.after",
  "p39.layer-path-validation.before",
  "p39.layer-path-validation.after",
  "p39.schema-validation.before",
  "p39.schema-validation.after",
  "p39.runtime-path-validation.before",
  "p39.runtime-path-validation.after",
  "p39.writer-permit-acquire.before",
  "p39.writer-permit-acquire.after",
  "production-daemon-service.acquired",
  "daemon.start.before",
  "daemon.start.after",
  "daemon.migrate.before",
  "daemon.migrate.after",
  "daemon.startup-recovery.before",
  "daemon.startup-recovery.after",
  "web-transport.bind.before",
  "web-transport.bind.after",
  "daemon.process.exit",
]);

export const safeStartupPhaseEvent = (
  line: string,
): Readonly<Record<string, string | number>> | undefined => {
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (
      value.tag !== "AH19_STARTUP_PHASE" ||
      typeof value.phase !== "string" ||
      !SAFE_STARTUP_PHASES.has(value.phase)
    ) {
      return undefined;
    }
    return {
      phase: value.phase,
      ...(typeof value.elapsedMs === "number" &&
      Number.isFinite(value.elapsedMs)
        ? { elapsedMs: value.elapsedMs }
        : {}),
      ...(typeof value.pid === "number" && Number.isSafeInteger(value.pid)
        ? { pid: value.pid }
        : {}),
      ...(typeof value.exitCode === "number" &&
      Number.isSafeInteger(value.exitCode)
        ? { exitCode: value.exitCode }
        : {}),
    };
  } catch {
    return undefined;
  }
};

export const extractReconciliationReasonCode = (text: string): string => {
  const match =
    /\b["']?reasonCode["']?\s*[:=]\s*["']?(P39_[A-Z0-9_]{1,80})["']?/u.exec(
      text,
    );
  return match?.[1] ?? "unknown";
};

export const extractReconciliationFailureCode = (text: string): string => {
  const match =
    /\b["']?code["']?\s*[:=]\s*["']?(P39_[A-Z0-9_]{1,80})["']?/u.exec(text);
  return match?.[1] ?? "unknown";
};

export const redactDaemonText = (value: string): string =>
  value
    .replaceAll("test-only", "[REDACTED]")
    .replace(/https?:\/\/[^\s"'<>]+/giu, "[URL]")
    .replace(
      /(authorization["']?\s*[:=]\s*["']?bearer\s+)["']?[^"'\s,;]+/giu,
      "$1[REDACTED]",
    )
    .replace(
      /((?:api[_-]?key|token|secret)["']?\s*[:=]\s*["']?)[^"'\s,;]+/giu,
      "$1[REDACTED]",
    )
    .replace(/(?:[a-z]:[\\/]|\\\\)[^\s"'<>),;}\]]+/giu, "[PATH]")
    .replace(
      /(?<![\w:])\/(?:[^/\s"'<>),;}\]]+\/)*[^/\s"'<>),;}\]]+/gu,
      "[PATH]",
    )
    .slice(-MAX_DAEMON_ERROR_CHARS);

export const sanitizeDiagnosticValue = (value: string): string =>
  redactDaemonText(value)
    .replace(/(?:[a-z]:\\|\\\\)[^\s,;)}\]]+/giu, "[PATH]")
    .replace(/https?:\/\/[^\s"'<>]+/giu, "[URL]")
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/[^\p{L}\p{N}_.:/ -]/gu, "?")
    .trim()
    .slice(0, 160);

export const extractSafeTypedError = (
  text: string,
): Readonly<
  Partial<Record<(typeof SAFE_TYPED_ERROR_FIELDS)[number], string>>
> => {
  const result: Partial<
    Record<(typeof SAFE_TYPED_ERROR_FIELDS)[number], string>
  > = {};
  for (const field of SAFE_TYPED_ERROR_FIELDS) {
    const labels = field === "tag" ? ["_tag", "tag"] : [field];
    for (const label of labels) {
      const matcher = new RegExp(
        `\\b["']?${label}["']?\\s*[:=]\\s*(?:["']([^"']{1,512})["']|([A-Za-z0-9_.:/-]{1,160}))`,
        "gu",
      );
      const match = matcher.exec(text);
      const candidate = match?.[1] ?? match?.[2];
      if (candidate !== undefined) {
        result[field] = sanitizeDiagnosticValue(candidate);
        break;
      }
    }
  }
  return result;
};

export interface CapturedProviderMessage {
  readonly role?: string;
  readonly content?: string;
  readonly tool_call_id?: string;
  readonly tool_calls?: ReadonlyArray<{
    readonly id?: string;
    readonly type?: string;
    readonly function?: {
      readonly name?: string;
      readonly arguments?: string;
    };
  }>;
}

export interface CapturedProviderCall {
  readonly messages: ReadonlyArray<CapturedProviderMessage>;
  readonly tools: ReadonlyArray<{
    readonly name?: string;
    readonly function?: { readonly name?: string };
  }>;
}

const extractContentText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (typeof part === "object" && part !== null) {
        const rec = part as Record<string, unknown>;
        if (typeof rec.text === "string") return rec.text;
      }
      return JSON.stringify(part);
    })
    .join("\n");
};

export const normalizeResponsesProviderCall = (
  body: Record<string, unknown>,
): CapturedProviderCall => {
  const messages: CapturedProviderMessage[] = [];
  if (typeof body.instructions === "string" && body.instructions.length > 0) {
    messages.push({ role: "system", content: body.instructions });
  }
  const input = Array.isArray(body.input) ? body.input : undefined;
  if (input !== undefined) {
    for (const rawItem of input) {
      if (typeof rawItem !== "object" || rawItem === null) continue;
      const item = rawItem as Record<string, unknown>;
      if (item.type === "function_call") {
        const callId =
          typeof item.call_id === "string" ? item.call_id : undefined;
        const name = typeof item.name === "string" ? item.name : undefined;
        const args =
          typeof item.arguments === "string" ? item.arguments : undefined;
        messages.push({
          role: "assistant",
          content: "",
          tool_calls: [
            {
              ...(callId !== undefined ? { id: callId } : {}),
              type: "function",
              function: {
                ...(name !== undefined ? { name } : {}),
                ...(args !== undefined ? { arguments: args } : {}),
              },
            },
          ],
        });
      } else if (item.type === "function_call_output") {
        const callId =
          typeof item.call_id === "string" ? item.call_id : undefined;
        const output =
          typeof item.output === "string"
            ? item.output
            : JSON.stringify(item.output ?? "");
        messages.push({
          role: "tool",
          ...(callId !== undefined ? { tool_call_id: callId } : {}),
          content: output,
        });
      } else if (typeof item.role === "string") {
        messages.push({
          role: item.role === "developer" ? "system" : item.role,
          content: extractContentText(item.content),
        });
      }
    }
  } else if (Array.isArray(body.messages)) {
    for (const rawMsg of body.messages) {
      if (typeof rawMsg === "object" && rawMsg !== null) {
        messages.push(rawMsg as CapturedProviderMessage);
      }
    }
  }
  const rawTools = Array.isArray(body.tools) ? body.tools : [];
  const tools = rawTools.map((rawTool) => {
    const tool = (
      typeof rawTool === "object" && rawTool !== null ? rawTool : {}
    ) as {
      readonly name?: string;
      readonly function?: { readonly name?: string };
    };
    const name = tool.name ?? tool.function?.name;
    return {
      ...tool,
      ...(name !== undefined ? { name, function: { name } } : {}),
    };
  });
  return { messages, tools };
};

export type ScriptedProviderResponse =
  | string
  | { readonly _tag: "Text"; readonly text: string }
  | {
      readonly _tag: "ToolCall";
      readonly name: string;
      readonly arguments: unknown;
    }
  | {
      readonly _tag: "ToolCalls";
      readonly calls: ReadonlyArray<{
        readonly name: string;
        readonly arguments: unknown;
      }>;
    }
  | { readonly _tag: "ContextLimit" }
  | { readonly _tag: "HttpError"; readonly status: number };

export type ProviderResponseGate = (
  call: CapturedProviderCall,
  index: number,
) => Promise<"respond" | "abort" | undefined>;

export interface ProductionFixtureSetupProbeEvent {
  readonly stage: "after-clone" | "provider-started";
  readonly directory: string;
  readonly providerPort?: number;
}

export const waitFor = async <A>(
  read: () => Promise<A>,
  predicate: (value: A) => boolean,
  timeoutMs = 30_000,
): Promise<A> => {
  const deadline = Date.now() + timeoutMs;
  let last: A | undefined;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch {
      // Process startup and restart races are retried until the public bound.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`functional timeout; last=${String(last)}`);
};

export const waitForDaemonReadiness = async (
  child: ChildProcess,
  baseUrl: string,
  daemonErrorSummary: () => string,
  readinessFetch: typeof fetch,
  timeoutMs = 60_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (childHasExited(child)) {
      throw new Error(
        `functional daemon exited before HTTP readiness; ${childExitDiagnostic(child)}; stderr=${daemonErrorSummary() || "<empty>"}`,
      );
    }
    const remainingMs = deadline - Date.now();
    const abortController = new AbortController();
    const requestTimer = setTimeout(
      () => abortController.abort(),
      Math.min(1_000, remainingMs),
    );
    try {
      const response = await readinessFetch(baseUrl, {
        signal: abortController.signal,
      });
      if (response.ok) {
        if (childHasExited(child)) {
          throw new Error(
            `functional daemon exited before HTTP readiness; ${childExitDiagnostic(child)}; stderr=${daemonErrorSummary() || "<empty>"}`,
          );
        }
        if (Date.now() < deadline) return;
        lastError = new Error(
          "HTTP readiness completed after overall deadline",
        );
      } else {
        lastError = new Error(`HTTP readiness returned ${response.status}`);
      }
    } catch (error) {
      if (childHasExited(child)) {
        throw new Error(
          `functional daemon exited before HTTP readiness; ${childExitDiagnostic(child)}; stderr=${daemonErrorSummary() || "<empty>"}`,
          { cause: error },
        );
      }
      lastError = error;
    } finally {
      clearTimeout(requestTimer);
    }
    const backoffMs = Math.min(100, deadline - Date.now());
    if (backoffMs > 0) {
      await new Promise((resolveWait) => setTimeout(resolveWait, backoffMs));
    }
  }
  throw new Error(
    `functional daemon HTTP readiness timed out after ${timeoutMs}ms; last=${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
};

const sseFrame = (event: string, data: unknown): string =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export const sendTextResponse = (
  response: import("node:http").ServerResponse,
  text: string,
) => {
  const responseId = `resp_${randomUUID().replaceAll("-", "")}`;
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(
    sseFrame("response.created", {
      type: "response.created",
      response: { id: responseId },
    }),
  );
  response.write(
    sseFrame("response.output_text.delta", {
      type: "response.output_text.delta",
      output_index: 0,
      delta: text,
    }),
  );
  response.end(
    sseFrame("response.completed", {
      type: "response.completed",
      response: {
        id: responseId,
        status: "completed",
        usage: {
          input_tokens: 10,
          output_tokens: 5,
        },
      },
    }),
  );
};

export const sendContextLimitResponse = (
  response: import("node:http").ServerResponse,
) => {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.end(
    sseFrame("error", {
      type: "error",
      error: {
        message: "context length exceeded",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    }),
  );
};

export const sendToolCallsResponse = (
  response: import("node:http").ServerResponse,
  calls: ReadonlyArray<{ readonly name: string; readonly arguments: unknown }>,
) => {
  if (calls.length === 0)
    throw new Error("tool response needs at least one call");
  const responseId = `resp_${randomUUID().replaceAll("-", "")}`;
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(
    sseFrame("response.created", {
      type: "response.created",
      response: { id: responseId },
    }),
  );
  for (const [index, call] of calls.entries()) {
    const callId = `call_${randomUUID().replaceAll("-", "")}`;
    const itemId = `fc_${randomUUID().replaceAll("-", "")}`;
    const argsJson = JSON.stringify(call.arguments);
    response.write(
      sseFrame("response.output_item.added", {
        type: "response.output_item.added",
        output_index: index,
        item: {
          type: "function_call",
          id: itemId,
          call_id: callId,
          name: call.name,
          arguments: "",
        },
      }),
    );
    response.write(
      sseFrame("response.function_call_arguments.delta", {
        type: "response.function_call_arguments.delta",
        output_index: index,
        item_id: itemId,
        delta: argsJson,
      }),
    );
    response.write(
      sseFrame("response.output_item.done", {
        type: "response.output_item.done",
        output_index: index,
        item: {
          type: "function_call",
          id: itemId,
          call_id: callId,
          name: call.name,
          arguments: argsJson,
        },
      }),
    );
  }
  response.end(
    sseFrame("response.completed", {
      type: "response.completed",
      response: {
        id: responseId,
        status: "completed",
        usage: {
          input_tokens: 10,
          output_tokens: 5,
        },
      },
    }),
  );
};

const sendToolResponse = (
  response: import("node:http").ServerResponse,
  name: string,
  argumentsValue: unknown,
) => sendToolCallsResponse(response, [{ name, arguments: argumentsValue }]);

export const startProvider = (
  reply: (
    call: CapturedProviderCall,
    index: number,
  ) => ScriptedProviderResponse,
  onResponseSent?: (call: CapturedProviderCall, index: number) => void,
  beforeResponse?: ProviderResponseGate,
) =>
  new Promise<{
    readonly server: Server;
    readonly port: number;
    readonly calls: CapturedProviderCall[];
  }>((resolveStart, rejectStart) => {
    const calls: CapturedProviderCall[] = [];
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url?.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "functional-model",
                context_window: 16_384,
                max_output_tokens: 2_048,
              },
            ],
          }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void (async () => {
          const body = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          ) as Record<string, unknown>;
          const call = normalizeResponsesProviderCall(body);
          calls.push(call);
          const responseIndex = calls.length - 1;
          const scripted = reply(call, responseIndex);
          const gateResult = await beforeResponse?.(call, responseIndex);
          if (gateResult === "abort" || response.destroyed) {
            response.destroy();
            return;
          }
          if (typeof scripted === "string") {
            sendTextResponse(response, scripted);
            onResponseSent?.(call, responseIndex);
            return;
          }
          switch (scripted._tag) {
            case "Text":
              sendTextResponse(response, scripted.text);
              onResponseSent?.(call, responseIndex);
              return;
            case "ToolCall":
              sendToolResponse(response, scripted.name, scripted.arguments);
              onResponseSent?.(call, responseIndex);
              return;
            case "ToolCalls":
              sendToolCallsResponse(response, scripted.calls);
              onResponseSent?.(call, responseIndex);
              return;
            case "ContextLimit":
              sendContextLimitResponse(response);
              onResponseSent?.(call, responseIndex);
              return;
            case "HttpError":
              response.writeHead(scripted.status, {
                "content-type": "application/json",
              });
              response.end(
                JSON.stringify({ error: { message: "scripted unavailable" } }),
              );
              onResponseSent?.(call, responseIndex);
              return;
          }
        })().catch((error: unknown) => {
          response.destroy(
            error instanceof Error ? error : new Error(String(error)),
          );
        });
      });
    });
    const onListening = () => {
      server.removeListener("error", onStartError);
      const address = server.address();
      resolveStart({
        server,
        port:
          typeof address === "object" && address !== null ? address.port : -1,
        calls,
      });
    };
    const onStartError = (error: Error) => {
      if (server.listening) {
        server.close(() => rejectStart(error));
      } else {
        rejectStart(error);
      }
    };
    server.once("error", onStartError);
    server.listen(0, "127.0.0.1", onListening);
  });
