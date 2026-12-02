/**
 * Shared API DTO contracts for Batch 3 (Issues 214, 215, 216):
 * MCP servers, Plugin bundles, Lifecycle Hooks, Code Intelligence (Repo Map &
 * LSP diagnostics/symbols), Background Processes, and Interactive Terminal.
 */

export type McpTransportKind = "streamable-http" | "sse" | "stdio";

export interface McpOAuthConfigDto {
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly connected: boolean;
}

export interface McpServerConfigDto {
  readonly id: string;
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly enabled: boolean;
  readonly url?: string;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly envKeys?: ReadonlyArray<string>;
  readonly headersConfigured?: boolean;
  readonly oauth?: McpOAuthConfigDto;
  readonly scope: "global" | "workspace";
}

export interface McpToolDescriptorDto {
  readonly serverId: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly description: string;
  readonly inputSchemaJson: string;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly uiResourceUri?: string;
}

export interface McpServersResponseDto {
  readonly servers: ReadonlyArray<McpServerConfigDto>;
  readonly discoveredTools: ReadonlyArray<McpToolDescriptorDto>;
}

export interface PluginBundleDto {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly scope: "global" | "workspace";
  readonly sourcePath: string;
  readonly skillCount: number;
  readonly agentCount: number;
  readonly hookCount: number;
  readonly mcpServerCount: number;
}

export interface PluginBundlesResponseDto {
  readonly plugins: ReadonlyArray<PluginBundleDto>;
}

export type LifecycleHookEvent =
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "PreCompact"
  | "PreClaimCompletion"
  | "OnStop";

export interface LifecycleHookRuleDto {
  readonly id: string;
  readonly event: LifecycleHookEvent;
  readonly enabled: boolean;
  readonly matcher?: string;
  readonly kind: "command" | "webhook";
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly webhookUrl?: string;
  readonly timeoutMs?: number;
  readonly failClosed?: boolean;
}

export interface LifecycleHooksConfigDto {
  readonly hooks: ReadonlyArray<LifecycleHookRuleDto>;
}

export interface CodeSymbolDto {
  readonly name: string;
  readonly kind:
    | "function"
    | "class"
    | "interface"
    | "type"
    | "const"
    | "method"
    | "enum";
  readonly path: string;
  readonly line: number;
  readonly exported: boolean;
  readonly signature: string;
}

export interface CodeDiagnosticDto {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly source: string;
}

export interface WorkspaceCodeIntelligenceDto {
  readonly workspaceId: string;
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly repoMapMarkdown: string;
  readonly symbols: ReadonlyArray<CodeSymbolDto>;
  readonly diagnostics: ReadonlyArray<CodeDiagnosticDto>;
}

export interface BackgroundProcessDto {
  readonly processId: string;
  readonly workspaceId: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: "running" | "exited" | "stopped";
  readonly exitCode: number | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly outputTail: string;
}

export interface WorkspaceTerminalRunRequestDto {
  readonly workspaceId: string;
  readonly command: string;
  readonly cwd?: string;
  readonly background?: boolean;
  readonly timeoutMs?: number;
}

export interface WorkspaceTerminalRunResponseDto {
  readonly ok: boolean;
  readonly processId?: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly background: boolean;
}
