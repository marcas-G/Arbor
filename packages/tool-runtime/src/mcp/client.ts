import { createHash, randomBytes } from "node:crypto";
import type { PluginId, PluginVersion, ProjectId } from "@arbor/domain";
import type {
  ProjectToolRegistryService,
  SandboxProcessRunner,
  ToolDefinition,
  ToolExecutionContext,
  TransactionScope,
} from "@arbor/ports";
import { Effect } from "effect";
import type { ToolExecutor } from "../runtime.js";
import { bounded } from "../runtime.js";
import {
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  DEFAULT_MCP_MAX_RESPONSE_BYTES,
  type McpClientTransport,
  type McpFetch,
  type McpJsonRpcResponse,
  McpSandboxProviderUnavailableError,
  raceWithAbort,
  readBoundedMcpResponseText,
  SAFE_MCP_SEGMENT,
  sanitizeMcpDescription,
  sanitizeMcpQualifiedName,
  withTimeoutSignal,
} from "./client-helpers.js";

/**
 * MCP (Model Context Protocol) JSON-RPC 2.0 runtime (Issue 214 / #94):
 * - Streamable HTTP / SSE transport via `fetch`
 * - Sandboxed `stdio` JSON-RPC framing routed exclusively through
 *   `SandboxProcessRunner` (never direct `node:child_process`)
 * - OAuth 2.1 PKCE helper
 * - Arbor `ToolDefinition` & `ProjectToolRegistry` binding
 */

export {
  encodeJsonRpcNdjson,
  type McpClientTransport,
  type McpFetch,
  type McpJsonRpcRequest,
  type McpJsonRpcResponse,
  makeSandboxedStdioMcpTransport,
  makeStreamableHttpMcpTransport,
  parseJsonRpcFrames,
  sanitizeMcpDescription,
  sanitizeMcpQualifiedName,
} from "./client-helpers.js";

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
    if (this.transport.handlesHandshakePerRequest !== true) {
      this.initialized = true;
    }
    if (this.transport.notify !== undefined) {
      await this.transport
        .notify({ jsonrpc: "2.0", method: "notifications/initialized" }, signal)
        .catch(() => undefined);
    }
    return result ?? {};
  }

  async listTools(signal?: AbortSignal): Promise<ReadonlyArray<McpRemoteTool>> {
    if (
      this.transport.handlesHandshakePerRequest !== true &&
      !this.initialized
    ) {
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
    if (
      this.transport.handlesHandshakePerRequest !== true &&
      !this.initialized
    ) {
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
  readonly session?: McpClientSession;
  readonly resolveSession?: (input: {
    readonly context: ToolExecutionContext;
    readonly runProcess?: SandboxProcessRunner;
  }) => McpClientSession | undefined;
  readonly processCapability?: "SandboxProcess";
}): ToolExecutor => {
  const qualifiedName = sanitizeMcpQualifiedName(
    options.serverId,
    options.tool.name,
  );
  return {
    name: qualifiedName,
    write: true,
    ...(options.processCapability !== undefined
      ? { processCapability: options.processCapability }
      : {}),
    requiresApproval: () => true,
    execute: ({ intent, context, runProcess }) =>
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
        const activeSession =
          options.resolveSession !== undefined
            ? options.resolveSession({
                context,
                ...(runProcess !== undefined ? { runProcess } : {}),
              })
            : options.session;
        if (activeSession === undefined) {
          return {
            settlement: {
              _tag: "ExpectedFailure" as const,
              code: "mcp_sandbox_unavailable",
              summary:
                "No authorized sandbox process runner bound for the calling workspace",
            },
            observation: bounded(
              "No authorized sandbox process runner bound for the calling workspace",
            ),
            resultRef: null,
          };
        }
        try {
          const result = await activeSession.callTool(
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
          if (error instanceof McpSandboxProviderUnavailableError) {
            return {
              settlement: {
                _tag: "ExpectedFailure" as const,
              },
              observation: bounded(error.message),
              resultRef: null,
              sandboxProviderUnavailable: error.outcome,
            };
          }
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
