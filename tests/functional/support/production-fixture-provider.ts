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

export interface CapturedProviderCall {
  readonly messages: ReadonlyArray<{ role?: string; content?: string }>;
  readonly tools: ReadonlyArray<{ function?: { name?: string } }>;
}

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

const sendTextResponse = (
  response: import("node:http").ServerResponse,
  text: string,
) => {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: text },
          finish_reason: null,
        },
      ],
      usage: null,
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      },
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
};

const sendContextLimitResponse = (
  response: import("node:http").ServerResponse,
) => {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.end(
    `data: ${JSON.stringify({
      error: {
        message: "context length exceeded",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    })}\n\n`,
  );
};

const sendToolCallsResponse = (
  response: import("node:http").ServerResponse,
  calls: ReadonlyArray<{ readonly name: string; readonly arguments: unknown }>,
) => {
  if (calls.length === 0)
    throw new Error("tool response needs at least one call");
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: calls.map((call, index) => ({
              index,
              id: `call_${randomUUID().replaceAll("-", "")}`,
              type: "function",
              function: {
                name: call.name,
                arguments: JSON.stringify(call.arguments),
              },
            })),
          },
          finish_reason: null,
        },
      ],
      usage: null,
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      },
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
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
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages?: CapturedProviderCall["messages"];
            tools?: CapturedProviderCall["tools"];
          };
          const call = {
            messages: body.messages ?? [],
            tools: body.tools ?? [],
          } satisfies CapturedProviderCall;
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
