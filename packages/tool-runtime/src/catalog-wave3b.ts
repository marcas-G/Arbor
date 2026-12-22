import type { ToolDefinition } from "@arbor/ports";

const CODE_INTELLIGENCE_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: [
        "repo_map",
        "symbols",
        "diagnostics",
        "definition",
        "references",
        "hover",
      ],
    },
    path: { type: "string", minLength: 1, maxLength: 512 },
    symbol: { type: "string", minLength: 1, maxLength: 200 },
    query: { type: "string", minLength: 1, maxLength: 200 },
    line: { type: "integer", minimum: 1 },
    character: { type: "integer", minimum: 1 },
    kind: {
      type: "string",
      enum: [
        "function",
        "class",
        "interface",
        "type",
        "const",
        "method",
        "enum",
      ],
    },
    exportedOnly: { type: "boolean" },
    maxFiles: { type: "integer", minimum: 1, maximum: 500 },
    maxSymbols: { type: "integer", minimum: 1, maximum: 400 },
  },
});

const CODE_INTELLIGENCE_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["action", "fileCount", "symbolCount", "symbols", "diagnostics"],
  properties: {
    action: { type: "string" },
    engine: { type: "string", enum: ["lsp", "fallback-ast"] },
    serverName: { type: "string" },
    fileCount: { type: "integer" },
    symbolCount: { type: "integer" },
    truncated: { type: "boolean" },
    symbols: { type: "array" },
    diagnostics: { type: "array" },
    definitions: { type: "array" },
    references: { type: "array" },
    hover: { type: ["object", "null"] },
    repoMapMarkdown: { type: "string" },
  },
});

const BROWSER_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: [
        "navigate",
        "screenshot",
        "click",
        "fill",
        "select",
        "press",
        "evaluate",
        "console_logs",
        "network_errors",
        "close",
      ],
    },
    url: { type: "string", minLength: 1, maxLength: 2048 },
    selector: { type: "string", minLength: 1, maxLength: 500 },
    value: { type: "string", maxLength: 8_000 },
    key: { type: "string", minLength: 1, maxLength: 64 },
    expression: { type: "string", minLength: 1, maxLength: 4_000 },
    fullPage: { type: "boolean" },
    clear: { type: "boolean" },
    timeoutMs: { type: "integer", minimum: 500, maximum: 30_000 },
  },
});

const BROWSER_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["action", "ok"],
  properties: {
    action: { type: "string" },
    ok: { type: "boolean" },
    url: { type: "string" },
    title: { type: "string" },
    statusCode: { type: ["integer", "null"] },
    blobRef: { type: "string" },
    mimeType: { type: "string" },
    byteSize: { type: "integer" },
    value: {},
    logs: { type: "array" },
    errors: { type: "array" },
    closed: { type: "boolean" },
  },
});

const MEMORY_READ_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "string", minLength: 1, maxLength: 64 },
    category: {
      type: "string",
      enum: ["architecture", "convention", "pitfall", "command", "preference"],
    },
    query: { type: "string", minLength: 1, maxLength: 200 },
    limit: { type: "integer", minimum: 1, maximum: 100 },
  },
});

const MEMORY_READ_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: [
    "totalCount",
    "returnedCount",
    "truncated",
    "entries",
    "hasMemoryMarkdown",
  ],
  properties: {
    totalCount: { type: "integer" },
    returnedCount: { type: "integer" },
    truncated: { type: "boolean" },
    entries: { type: "array" },
    hasMemoryMarkdown: { type: "boolean" },
  },
});

const MEMORY_WRITE_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["upsert", "remove"] },
    id: { type: "string", minLength: 1, maxLength: 64 },
    category: {
      type: "string",
      enum: ["architecture", "convention", "pitfall", "command", "preference"],
    },
    title: { type: "string", minLength: 1, maxLength: 200 },
    content: { type: "string", minLength: 1, maxLength: 8_000 },
  },
});

const MEMORY_WRITE_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["action"],
  properties: {
    action: { type: "string" },
    id: { type: "string" },
    entry: { type: "object" },
    totalCount: { type: "integer" },
    removed: { type: "boolean" },
    remainingCount: { type: "integer" },
  },
});

export const CODE_INTELLIGENCE_DEFINITION: ToolDefinition = {
  name: "code_intelligence",
  version: "1",
  hash: "code_intelligence-v3-lsp-ast-symbols-refs-hover-diagnostics",
  description:
    "Query real LSP compiler intelligence (definitions, references, hover types, document symbols, type diagnostics) with automatic structural AST fallback and repo map summaries.",
  inputSchemaJson: CODE_INTELLIGENCE_INPUT_SCHEMA,
  resultSchemaJson: CODE_INTELLIGENCE_RESULT_SCHEMA,
  capabilityMetadata: ["fs:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

export const BROWSER_DEFINITION: ToolDefinition = {
  name: "browser",
  version: "1",
  hash: "browser-v1-sandboxed-headless-inspection",
  description:
    "Control a sandboxed headless browser restricted to active workspace Dev Preview loopback URLs or validated public https:// URLs: navigate, interact (click/fill/select/press), capture PNG screenshots persisted to blob storage, evaluate bounded JS, and inspect console/network errors.",
  inputSchemaJson: BROWSER_INPUT_SCHEMA,
  resultSchemaJson: BROWSER_RESULT_SCHEMA,
  capabilityMetadata: ["shell:exec", "net:read"],
  sideEffectSemantics: "NonIdempotent",
  source: "Builtin",
};

export const MEMORY_READ_DEFINITION: ToolDefinition = {
  name: "memory_read",
  version: "1",
  hash: "memory_read-v1-project-memory-readonly",
  description:
    "Query persistent project memory entries (.arbor/memory.json) by id, category, or search substring.",
  inputSchemaJson: MEMORY_READ_INPUT_SCHEMA,
  resultSchemaJson: MEMORY_READ_RESULT_SCHEMA,
  capabilityMetadata: ["fs:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

const FETCH_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["url"],
  additionalProperties: false,
  properties: {
    url: { type: "string", minLength: 1, maxLength: 4096 },
    format: { enum: ["text", "markdown", "raw"] },
    maxChars: { type: "integer", minimum: 1, maximum: 100_000 },
    timeoutMs: { type: "integer", minimum: 1, maximum: 30_000 },
  },
});

const FETCH_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: [
    "url",
    "content",
    "contentType",
    "untrustedExternalContent",
    "provenance",
    "truncated",
  ],
  properties: {
    url: { type: "string" },
    content: { type: "string" },
    contentType: { type: "string" },
    untrustedExternalContent: { type: "boolean" },
    provenance: { const: "ExternalUntrustedWebContent" },
    truncated: { type: "boolean" },
  },
});

const WEBSEARCH_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["query"],
  additionalProperties: false,
  properties: {
    query: { type: "string", minLength: 1, maxLength: 500 },
    maxResults: { type: "integer", minimum: 1, maximum: 10 },
  },
});

const WEBSEARCH_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: [
    "providerKind",
    "querySummary",
    "sourceUrls",
    "results",
    "untrustedExternalContent",
    "provenance",
    "truncated",
  ],
  properties: {
    providerKind: { type: "string" },
    querySummary: { type: "string" },
    sourceUrls: { type: "array", items: { type: "string" } },
    results: { type: "array" },
    untrustedExternalContent: { type: "boolean" },
    provenance: { const: "ExternalUntrustedWebContent" },
    truncated: { type: "boolean" },
  },
});

export const FETCH_DEFINITION: ToolDefinition = {
  name: "fetch",
  version: "1",
  hash: "fetch-v1-public-http-untrusted",
  description:
    "Read bounded public HTTP or HTTPS content as untrusted external material.",
  inputSchemaJson: FETCH_INPUT_SCHEMA,
  resultSchemaJson: FETCH_RESULT_SCHEMA,
  capabilityMetadata: ["net:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

export const WEBSEARCH_DEFINITION: ToolDefinition = {
  name: "websearch",
  version: "1",
  hash: "websearch-v1-configured-provider-untrusted",
  description:
    "Search through the configured web-search provider and return untrusted source material.",
  inputSchemaJson: WEBSEARCH_INPUT_SCHEMA,
  resultSchemaJson: WEBSEARCH_RESULT_SCHEMA,
  capabilityMetadata: ["net:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

export const MEMORY_WRITE_DEFINITION: ToolDefinition = {
  name: "memory_write",
  version: "1",
  hash: "memory_write-v1-project-memory-write",
  description:
    "Persist or remove durable project memory entries (.arbor/memory.json and .arbor/MEMORY.md) covering architecture, conventions, pitfalls, commands, or preferences.",
  inputSchemaJson: MEMORY_WRITE_INPUT_SCHEMA,
  resultSchemaJson: MEMORY_WRITE_RESULT_SCHEMA,
  capabilityMetadata: ["fs:write"],
  sideEffectSemantics: "Idempotent",
  source: "Builtin",
};
