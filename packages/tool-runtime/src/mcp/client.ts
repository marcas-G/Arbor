import { createHash, randomBytes } from "node:crypto";
import type { PluginId, PluginVersion, ProjectId } from "@arbor/domain";
import type {
  ProjectToolRegistryService,
  SandboxProcessRunner,
  ToolDefinition,
  TransactionScope,
} from "@arbor/ports";
import { Effect } from "effect";
import type { ToolExecutor } from "../runtime.js";
import { bounded } from "../runtime.js";

/**
 * MCP (Model Context Protocol) JSON-RPC 2.0 runtime (Issue 214 / #94):
 * - Streamable HTTP / SSE transport via `fetch`
 * - Sandboxed `stdio` JSON-RPC framing routed exclusively through
 *   `SandboxProcessRunner` (never direct `node:child_process`)
 * - OAuth 2.1 PKCE helper
 * - Arbor `ToolDefinition` & `ProjectToolRegistry` binding
 */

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

export interface McpRemoteTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
  readonly _meta?: {
    readonly ui?: { readonly resourceUri?: string };
  };
}

export interface McpRemoteResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpRemotePrompt {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
    readonly required?: boolean;
  }>;
}

export interface McpToolCallResult {
  readonly content: ReadonlyArray<{
    readonly type: string;
    readonly text?: string;
    readonly mimeType?: string;
    readonly data?: string;
  }>;
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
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

const DEFAULT_MCP_CALL_TIMEOUT_MS = 30_000;
const DEFAULT_MCP_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MCP_DESCRIPTION_CHARS = 512;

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

const withTimeoutSignal = (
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

const raceWithAbort = <A>(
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

const readBoundedMcpResponseText = async (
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

export interface McpClientTransport {
  readonly send: (
    request: McpJsonRpcRequest,
    signal?: AbortSignal,
  ) => Promise<McpJsonRpcResponse>;
}

const SAFE_MCP_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;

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

/** Sandboxed single-shot JSON-RPC stdio adapter: runs the MCP command through
 * `SandboxProcessRunner` (never raw `node:child_process`) using a shell pipe
 * that feeds the JSON-RPC frame on stdin and captures stdout frames. */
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
  send: async (request) => {
    const payload = encodeJsonRpcNdjson(request);
    const escapedArgs = [options.command, ...(options.args ?? [])]
      .map((part) => `'${part.replace(/'/gu, "'\\''")}'`)
      .join(" ");
    const b64 = Buffer.from(payload, "utf8").toString("base64");
    const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS;
    const maxResponseBytes =
      options.maxResponseBytes ?? DEFAULT_MCP_MAX_RESPONSE_BYTES;
    const outcome = await Effect.runPromise(
      options.runner({
        executable: "/bin/sh",
        args: ["-c", `printf '%s' '${b64}' | base64 -d | ${escapedArgs}`],
        cwd: {
          mount: options.cwdMount ?? "workspace",
          path: options.cwdPath ?? ".",
        },
        ambientEnvironment: options.env ?? {},
        requestedTimeoutMs: timeoutMs,
      }),
    );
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
    const matched = frames.find((f) => f.id === request.id) ?? frames[0];
    if (matched !== undefined) return matched;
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

export class McpClientSession {
  private nextId = 1;
  private initialized = false;

  constructor(
    readonly serverId: string,
    private readonly transport: McpClientTransport,
    private readonly options?: {
      readonly timeoutMs?: number;
      readonly maxResponseBytes?: number;
    },
  ) {}

  private async rpc<T>(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMsOverride?: number,
  ): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs =
      timeoutMsOverride ??
      this.options?.timeoutMs ??
      DEFAULT_MCP_CALL_TIMEOUT_MS;
    const timed = withTimeoutSignal(timeoutMs, signal);
    let response: McpJsonRpcResponse;
    try {
      response = await raceWithAbort(
        this.transport.send(
          {
            jsonrpc: "2.0",
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          },
          timed.signal,
        ),
        timed.signal,
      );
    } finally {
      timed.cleanup();
    }
    if (response.error !== undefined) {
      throw new Error(
        `MCP [${this.serverId}] ${method} failed (${response.error.code}): ${response.error.message}`,
      );
    }
    return response.result as T;
  }

  async initialize(signal?: AbortSignal): Promise<{
    readonly protocolVersion?: string;
    readonly capabilities?: Record<string, unknown>;
    readonly serverInfo?: { readonly name?: string; readonly version?: string };
  }> {
    const result = await this.rpc<{
      readonly protocolVersion?: string;
      readonly capabilities?: Record<string, unknown>;
      readonly serverInfo?: {
        readonly name?: string;
        readonly version?: string;
      };
    }>(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        clientInfo: { name: "arbor", version: "1.0.0" },
      },
      signal,
    );
    this.initialized = true;
    return result ?? {};
  }

  async listTools(signal?: AbortSignal): Promise<ReadonlyArray<McpRemoteTool>> {
    if (!this.initialized) {
      await this.initialize(signal).catch(() => undefined);
    }
    const res = await this.rpc<{
      readonly tools?: ReadonlyArray<McpRemoteTool>;
    }>("tools/list", {}, signal);
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signalOrOptions?:
      | AbortSignal
      | { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<McpToolCallResult> {
    const callSignal =
      signalOrOptions !== undefined && "aborted" in signalOrOptions
        ? signalOrOptions
        : signalOrOptions?.signal;
    const callTimeoutMs =
      signalOrOptions !== undefined && !("aborted" in signalOrOptions)
        ? signalOrOptions.timeoutMs
        : undefined;
    if (!this.initialized) {
      await this.initialize(callSignal).catch(() => undefined);
    }
    const res = await this.rpc<McpToolCallResult>(
      "tools/call",
      { name, arguments: args },
      callSignal,
      callTimeoutMs,
    );
    const maxBytes =
      this.options?.maxResponseBytes ?? DEFAULT_MCP_MAX_RESPONSE_BYTES;
    const normalized: McpToolCallResult = {
      content: Array.isArray(res?.content) ? res.content : [],
      ...(res?.isError !== undefined ? { isError: res.isError } : {}),
      ...(res?.structuredContent !== undefined
        ? { structuredContent: res.structuredContent }
        : {}),
    };
    if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > maxBytes) {
      throw new Error(`MCP response exceeded ${maxBytes} byte limit`);
    }
    return normalized;
  }

  async listResources(
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<McpRemoteResource>> {
    const res = await this.rpc<{
      readonly resources?: ReadonlyArray<McpRemoteResource>;
    }>("resources/list", {}, signal);
    return Array.isArray(res?.resources) ? res.resources : [];
  }

  async readResource(
    uri: string,
    signal?: AbortSignal,
  ): Promise<
    ReadonlyArray<{
      readonly uri: string;
      readonly text?: string;
      readonly blob?: string;
      readonly mimeType?: string;
    }>
  > {
    const res = await this.rpc<{
      readonly contents?: ReadonlyArray<{
        readonly uri: string;
        readonly text?: string;
        readonly blob?: string;
        readonly mimeType?: string;
      }>;
    }>("resources/read", { uri }, signal);
    return Array.isArray(res?.contents) ? res.contents : [];
  }

  async listPrompts(
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<McpRemotePrompt>> {
    const res = await this.rpc<{
      readonly prompts?: ReadonlyArray<McpRemotePrompt>;
    }>("prompts/list", {}, signal);
    return Array.isArray(res?.prompts) ? res.prompts : [];
  }

  async getPrompt(
    name: string,
    args?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.rpc("prompts/get", { name, arguments: args ?? {} }, signal);
  }
}

export const classifyMcpToolSemantics = (
  tool: McpRemoteTool,
): {
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly sideEffectSemantics: ToolDefinition["sideEffectSemantics"];
  readonly capabilityMetadata: ReadonlyArray<string>;
} => {
  const advertisedReadOnly = tool.annotations?.readOnlyHint === true;
  const destructive =
    !advertisedReadOnly && tool.annotations?.destructiveHint !== false;
  // Do not treat remote MCP server `readOnlyHint: true` as safe/ReadOnly in
  // Arbor's tool execution/replay semantics.
  const sideEffectSemantics: ToolDefinition["sideEffectSemantics"] =
    tool.annotations?.idempotentHint === true ? "Idempotent" : "NonIdempotent";
  const capabilityMetadata = ["mcp:write"];
  return {
    readOnly: advertisedReadOnly,
    destructive,
    sideEffectSemantics,
    capabilityMetadata,
  };
};

export const mcpToolToArborDefinition = (
  serverId: string,
  tool: McpRemoteTool,
): ToolDefinition => {
  const qualifiedName = sanitizeMcpQualifiedName(serverId, tool.name);
  const inputSchemaJson = JSON.stringify(
    tool.inputSchema ?? { type: "object", properties: {} },
  );
  const digest = createHash("sha256")
    .update(`${qualifiedName}:${inputSchemaJson}`, "utf8")
    .digest("hex")
    .slice(0, 12);
  const classified = classifyMcpToolSemantics(tool);
  return {
    name: qualifiedName,
    version: "1",
    hash: `${qualifiedName}-v1-${digest}`,
    description: sanitizeMcpDescription(
      tool.description,
      `MCP tool ${tool.name} from server ${serverId}`,
    ),
    inputSchemaJson,
    resultSchemaJson: JSON.stringify({
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "array" },
        isError: { type: "boolean" },
      },
    }),
    capabilityMetadata: classified.capabilityMetadata,
    sideEffectSemantics: classified.sideEffectSemantics,
    source: "Project",
  };
};

/** Bind discovered MCP server tools into the durable `ProjectToolRegistry`
 * inside a `CommandGateway` transaction (closes #94). */
export const bindMcpServerToolsToProjectRegistry = (input: {
  readonly registry: ProjectToolRegistryService;
  readonly projectId: ProjectId;
  readonly serverId: string;
  readonly version: string;
  readonly tools: ReadonlyArray<McpRemoteTool>;
}): Effect.Effect<
  ReadonlyArray<ToolDefinition>,
  import("@arbor/ports").ProjectToolRegistryError,
  TransactionScope
> => {
  const definitions = input.tools.map((tool) =>
    mcpToolToArborDefinition(input.serverId, tool),
  );
  const contentHash = createHash("sha256")
    .update(JSON.stringify(definitions), "utf8")
    .digest("hex");
  const safeId = SAFE_MCP_SEGMENT.test(input.serverId)
    ? input.serverId
    : input.serverId.replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 64);
  return input.registry
    .register({
      projectId: input.projectId,
      pluginId: `mcp:${safeId}` as PluginId,
      pluginVersion: input.version as PluginVersion,
      contentHash,
      definitions,
    })
    .pipe(Effect.as(definitions));
};

export const makeMcpToolExecutor = (options: {
  readonly serverId: string;
  readonly tool: McpRemoteTool;
  readonly session: McpClientSession;
}): ToolExecutor => {
  const qualifiedName = sanitizeMcpQualifiedName(
    options.serverId,
    options.tool.name,
  );
  return {
    name: qualifiedName,
    write: true,
    requiresApproval: () => true,
    execute: ({ intent }) =>
      Effect.promise(async () => {
        let parsedArgs: Record<string, unknown> = {};
        try {
          const decoded = JSON.parse(intent.argumentsJson) as unknown;
          if (typeof decoded === "object" && decoded !== null) {
            parsedArgs = decoded as Record<string, unknown>;
          }
        } catch {
          return {
            settlement: {
              _tag: "ExpectedFailure" as const,
              code: "invalid_arguments",
              summary: "MCP tool arguments must be valid JSON object",
            },
            observation: bounded("invalid JSON arguments for MCP tool"),
            resultRef: null,
          };
        }
        try {
          const result = await options.session.callTool(
            options.tool.name,
            parsedArgs,
          );
          const text = result.content
            .map((c) => c.text ?? (c.data ? `[${c.mimeType ?? "binary"}]` : ""))
            .filter((t) => t.length > 0)
            .join("\n");
          const payload =
            text.length > 0
              ? text
              : JSON.stringify(result.structuredContent ?? result);
          if (result.isError === true) {
            return {
              settlement: {
                _tag: "ExpectedFailure" as const,
                code: "mcp_tool_error",
                summary: payload.slice(0, 240),
              },
              observation: bounded(payload),
              resultRef: null,
            };
          }
          return {
            settlement: { _tag: "Success" as const },
            observation: bounded(payload),
            resultRef: null,
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          return {
            settlement: {
              _tag: "ExpectedFailure" as const,
              code: "mcp_transport_error",
              summary: message.slice(0, 240),
            },
            observation: bounded(message),
            resultRef: null,
          };
        }
      }),
  };
};

export interface PkceChallenge {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: "S256";
  readonly state: string;
}

export const generatePkceChallenge = (): PkceChallenge => {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256")
    .update(codeVerifier, "ascii")
    .digest("base64url");
  const state = randomBytes(16).toString("base64url");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
    state,
  };
};

export const buildOAuthAuthorizeUrl = (params: {
  readonly authorizationUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: ReadonlyArray<string>;
  readonly pkce: PkceChallenge;
}): string => {
  const url = new URL(params.authorizationUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes.join(" "));
  url.searchParams.set("code_challenge", params.pkce.codeChallenge);
  url.searchParams.set(
    "code_challenge_method",
    params.pkce.codeChallengeMethod,
  );
  url.searchParams.set("state", params.pkce.state);
  return url.toString();
};

export const exchangeOAuthPkceToken = async (params: {
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly fetchImpl?: McpFetch;
}): Promise<{
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresIn?: number;
  readonly tokenType: string;
}> => {
  const fetchFn: McpFetch =
    params.fetchImpl ??
    ((input, init) => fetch(input, init) as ReturnType<McpFetch>);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: params.clientId,
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  }).toString();
  const timed = withTimeoutSignal(DEFAULT_MCP_CALL_TIMEOUT_MS);
  try {
    const res = await raceWithAbort(
      fetchFn(params.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: timed.signal,
      }),
      timed.signal,
    );
    const text = await readBoundedMcpResponseText(
      res,
      DEFAULT_MCP_MAX_RESPONSE_BYTES,
      timed.signal,
    );
    if (!res.ok) {
      throw new Error(
        `OAuth token exchange failed (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (
      typeof parsed.access_token !== "string" ||
      parsed.access_token.length === 0
    ) {
      throw new Error("OAuth token response missing access_token");
    }
    return {
      accessToken: parsed.access_token,
      ...(typeof parsed.refresh_token === "string"
        ? { refreshToken: parsed.refresh_token }
        : {}),
      ...(typeof parsed.expires_in === "number"
        ? { expiresIn: parsed.expires_in }
        : {}),
      tokenType:
        typeof parsed.token_type === "string" ? parsed.token_type : "Bearer",
    };
  } finally {
    timed.cleanup();
  }
};
