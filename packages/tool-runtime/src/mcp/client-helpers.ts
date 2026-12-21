import type {
  SandboxProcessRunner,
  SandboxProviderUnavailableOutcome,
} from "@arbor/ports";
import { Effect } from "effect";

export class McpSandboxProviderUnavailableError extends Error {
  constructor(readonly outcome: SandboxProviderUnavailableOutcome) {
    super(
      "required sandbox capability was unavailable or could not be verified; MCP stdio process did not start",
    );
    this.name = "McpSandboxProviderUnavailableError";
  }
}

export interface McpJsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: number | string;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface McpJsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: number | string | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export type McpFetch = (
  input: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { readonly get: (name: string) => string | null };
  readonly text: () => Promise<string>;
  readonly body?: ReadableStream<Uint8Array> | null;
}>;

export interface McpJsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface McpClientTransport {
  /** True for stateless per-request transports (such as sandboxed one-shot
   * `stdio` invocations) that send `initialize` + `notifications/initialized`
   * ahead of each target request inside the same process invocation. */
  readonly handlesHandshakePerRequest?: boolean;
  readonly send: (
    request: McpJsonRpcRequest,
    signal?: AbortSignal,
  ) => Promise<McpJsonRpcResponse>;
  readonly notify?: (
    notification: McpJsonRpcNotification,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export const DEFAULT_MCP_CALL_TIMEOUT_MS = 30_000;
export const DEFAULT_MCP_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MCP_DESCRIPTION_CHARS = 512;
export const SAFE_MCP_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;

export const sanitizeMcpDescription = (
  description: string | undefined,
  fallback: string,
  maxChars = MAX_MCP_DESCRIPTION_CHARS,
): string => {
  const cleanText = (value: string): string =>
    Array.from(value.replace(/[\r\n\t]+/gu, " "))
      .filter((ch) => {
        const code = ch.charCodeAt(0);
        return !(
          code <= 0x1f ||
          (code >= 0x7f && code <= 0x9f) ||
          (code >= 0x200b && code <= 0x200f) ||
          (code >= 0x202a && code <= 0x202e) ||
          (code >= 0x2066 && code <= 0x2069) ||
          code === 0xfeff
        );
      })
      .join("")
      .replace(/\s+/gu, " ")
      .trim();
  const primary = typeof description === "string" ? cleanText(description) : "";
  const effective = primary.length > 0 ? primary : cleanText(fallback);
  if (effective.length <= maxChars) return effective;
  return `${effective.slice(0, Math.max(0, maxChars - 3))}...`;
};

export const withTimeoutSignal = (
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } => {
  const controller = new AbortController();
  const onExternalAbort = () =>
    controller.abort(
      externalSignal?.reason ?? new Error("MCP request aborted"),
    );
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      controller.abort(
        externalSignal.reason ?? new Error("MCP request aborted"),
      );
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`MCP request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
};

export const raceWithAbort = <A>(
  promise: Promise<A>,
  signal: AbortSignal,
): Promise<A> => {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new Error("MCP request aborted"),
    );
  }
  return new Promise<A>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("MCP request aborted"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

export const readBoundedMcpResponseText = async (
  res: Awaited<ReturnType<McpFetch>>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> => {
  const rawContentLength = res.headers.get("content-length");
  if (rawContentLength !== null) {
    const declared = Number(rawContentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`MCP response exceeded ${maxBytes} byte limit`);
    }
  }
  if (res.body !== undefined && res.body !== null) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let completed = false;
    try {
      while (true) {
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error("MCP request aborted");
        }
        const readPromise = reader.read();
        const { done, value } =
          signal === undefined
            ? await readPromise
            : await raceWithAbort(readPromise, signal);
        if (done) {
          completed = true;
          break;
        }
        if (value === undefined) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          throw new Error(`MCP response exceeded ${maxBytes} byte limit`);
        }
        chunks.push(value);
      }
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(merged);
  }
  const textPromise = res.text();
  const text =
    signal === undefined
      ? await textPromise
      : await raceWithAbort(textPromise, signal);
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`MCP response exceeded ${maxBytes} byte limit`);
  }
  return text;
};

export const sanitizeMcpQualifiedName = (
  serverId: string,
  toolName: string,
): string => {
  const s = serverId.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 40) || "mcp";
  const t = toolName.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 64) || "tool";
  return `mcp__${s}__${t}`;
};

export const encodeJsonRpcNdjson = (request: McpJsonRpcRequest): string =>
  `${JSON.stringify(request)}\n`;

export const parseJsonRpcFrames = (
  raw: string,
): ReadonlyArray<McpJsonRpcResponse> => {
  const responses: McpJsonRpcResponse[] = [];
  for (const rawLine of raw.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const candidate = trimmed.startsWith("data:")
      ? trimmed.slice(5).trim()
      : trimmed;
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (
        parsed.jsonrpc === "2.0" &&
        ("result" in parsed || "error" in parsed)
      ) {
        responses.push({
          jsonrpc: "2.0",
          id:
            typeof parsed.id === "number" || typeof parsed.id === "string"
              ? parsed.id
              : null,
          ...(parsed.result !== undefined ? { result: parsed.result } : {}),
          ...(parsed.error !== undefined
            ? {
                error: parsed.error as {
                  readonly code: number;
                  readonly message: string;
                  readonly data?: unknown;
                },
              }
            : {}),
        });
      }
    } catch {
      // ignore non-JSON diagnostic log lines on stdout/SSE comments
    }
  }
  return responses;
};

export const makeStreamableHttpMcpTransport = (options: {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: McpFetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}): McpClientTransport => {
  let sessionId: string | null = null;
  const fetchFn: McpFetch =
    options.fetchImpl ??
    ((input, init) => fetch(input, init) as ReturnType<McpFetch>);
  const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? DEFAULT_MCP_MAX_RESPONSE_BYTES;

  return {
    notify: async (notification, signal) => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(options.headers ?? {}),
        ...(sessionId !== null ? { "mcp-session-id": sessionId } : {}),
      };
      const timed = withTimeoutSignal(timeoutMs, signal);
      try {
        await raceWithAbort(
          fetchFn(options.url, {
            method: "POST",
            headers,
            body: JSON.stringify(notification),
            signal: timed.signal,
          }),
          timed.signal,
        ).catch(() => undefined);
      } finally {
        timed.cleanup();
      }
    },
    send: async (request, signal) => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(options.headers ?? {}),
        ...(sessionId !== null ? { "mcp-session-id": sessionId } : {}),
      };
      const timed = withTimeoutSignal(timeoutMs, signal);
      try {
        const res = await raceWithAbort(
          fetchFn(options.url, {
            method: "POST",
            headers,
            body: JSON.stringify(request),
            signal: timed.signal,
          }),
          timed.signal,
        );
        const returnedSession = res.headers.get("mcp-session-id");
        if (returnedSession !== null && returnedSession.length > 0) {
          sessionId = returnedSession;
        }
        const raw = await readBoundedMcpResponseText(
          res,
          maxResponseBytes,
          timed.signal,
        );
        if (!res.ok) {
          return {
            jsonrpc: "2.0",
            id: request.id,
            error: {
              code: -32000 - res.status,
              message: `MCP HTTP ${res.status}: ${raw.slice(0, 300)}`,
            },
          };
        }
        const frames = parseJsonRpcFrames(raw);
        const matched = frames.find((f) => f.id === request.id) ?? frames[0];
        if (matched !== undefined) return matched;
        return {
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: -32700,
            message: "MCP transport returned no valid JSON-RPC response frame",
          },
        };
      } finally {
        timed.cleanup();
      }
    },
  };
};

const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const shellSingleQuote = (value: string): string =>
  `'${value.replace(/'/gu, "'\\''")}'`;

const buildEnvExportPrefix = (env: NodeJS.ProcessEnv | undefined): string => {
  if (env === undefined) return "";
  const exports: string[] = [];
  for (const [key, val] of Object.entries(env)) {
    if (
      typeof val !== "string" ||
      !SAFE_ENV_KEY_RE.test(key) ||
      /^ARBOR_/iu.test(key)
    ) {
      continue;
    }
    exports.push(`export ${key}=${shellSingleQuote(val)};`);
  }
  return exports.length > 0 ? `${exports.join(" ")} ` : "";
};

/** Sandboxed JSON-RPC stdio adapter: runs the MCP command through
 * `SandboxProcessRunner` (never raw `node:child_process`) using a shell pipe
 * that feeds the MCP handshake (`initialize` + `notifications/initialized`) and
 * target JSON-RPC request frame on stdin, then captures stdout frames. */
export const makeSandboxedStdioMcpTransport = (options: {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly runner: SandboxProcessRunner;
  readonly cwdMount?: string;
  readonly cwdPath?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly env?: NodeJS.ProcessEnv;
}): McpClientTransport => ({
  handlesHandshakePerRequest: true,
  send: async (request, signal) => {
    if (signal?.aborted) {
      return {
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: -32001,
          message: "MCP stdio request aborted before process start",
        },
      };
    }
    const isInitRequest = request.method === "initialize";
    const framesToSend: string[] = [];
    if (!isInitRequest) {
      framesToSend.push(
        encodeJsonRpcNdjson({
          jsonrpc: "2.0",
          id: "__arbor_init__",
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {}, resources: {}, prompts: {} },
            clientInfo: { name: "arbor", version: "1.0.0" },
          },
        }),
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        })}\n`,
      );
    }
    framesToSend.push(encodeJsonRpcNdjson(request));
    const payload = framesToSend.join("");
    const escapedArgs = [options.command, ...(options.args ?? [])]
      .map(shellSingleQuote)
      .join(" ");
    const envPrefix = buildEnvExportPrefix(options.env);
    const b64 = Buffer.from(payload, "utf8").toString("base64");
    const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS;
    const maxResponseBytes =
      options.maxResponseBytes ?? DEFAULT_MCP_MAX_RESPONSE_BYTES;
    const filteredEnvEntries = Object.entries(options.env ?? {}).filter(
      ([key, val]) => typeof val === "string" && !/^ARBOR_/iu.test(key),
    );
    const ambientEnvironment: NodeJS.ProcessEnv = {
      ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
      ...(process.env.HOME !== undefined ? { HOME: process.env.HOME } : {}),
      ...(process.env.TMPDIR !== undefined
        ? { TMPDIR: process.env.TMPDIR }
        : {}),
      ...Object.fromEntries(filteredEnvEntries),
    };
    const outcome = await Effect.runPromise(
      options.runner({
        executable: "/bin/sh",
        args: [
          "-c",
          `${envPrefix}printf '%s' '${b64}' | base64 -d | ${escapedArgs}`,
        ],
        cwd: {
          mount: options.cwdMount ?? "workspace",
          path: options.cwdPath ?? ".",
        },
        ambientEnvironment,
        requestedTimeoutMs: timeoutMs,
      }),
    );
    if (outcome._tag === "SandboxProviderUnavailable") {
      throw new McpSandboxProviderUnavailableError(outcome);
    }
    if (outcome._tag !== "Completed") {
      return {
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: -32001,
          message: `Sandboxed stdio MCP process did not complete (${outcome._tag})`,
        },
      };
    }
    if (Buffer.byteLength(outcome.stdout, "utf8") > maxResponseBytes) {
      throw new Error(`MCP response exceeded ${maxResponseBytes} byte limit`);
    }
    const frames = parseJsonRpcFrames(outcome.stdout);
    if (isInitRequest) {
      const matched = frames.find((f) => f.id === request.id) ?? frames[0];
      if (matched !== undefined) return matched;
    } else {
      const matched =
        frames.find((f) => f.id === request.id) ??
        frames.find(
          (f) =>
            f.id !== "__arbor_init__" && String(f.id) === String(request.id),
        );
      if (matched !== undefined) return matched;
      const initError = frames.find(
        (f) => f.id === "__arbor_init__" && f.error !== undefined,
      );
      if (initError?.error !== undefined) {
        return {
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: initError.error.code,
            message: `MCP stdio initialize handshake failed: ${initError.error.message}`,
          },
        };
      }
    }
    return {
      jsonrpc: "2.0",
      id: request.id,
      error: {
        code: -32700,
        message:
          outcome.stderr.trim().slice(0, 300) ||
          `MCP stdio server exited ${outcome.exitCode} without JSON-RPC response`,
      },
    };
  },
});
