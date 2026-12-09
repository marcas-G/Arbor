import type { ToolDefinition } from "@arbor/ports";

const CODE_INTELLIGENCE_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: ["repo_map", "symbols", "diagnostics", "definition", "references"],
    },
    path: { type: "string", minLength: 1, maxLength: 512 },
    symbol: { type: "string", minLength: 1, maxLength: 200 },
    query: { type: "string", minLength: 1, maxLength: 200 },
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
    fileCount: { type: "integer" },
    symbolCount: { type: "integer" },
    truncated: { type: "boolean" },
    symbols: { type: "array" },
    diagnostics: { type: "array" },
    definitions: { type: "array" },
    references: { type: "array" },
    repoMapMarkdown: { type: "string" },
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
  hash: "code_intelligence-v2-ast-symbols-refs-diagnostics",
  description:
    "Inspect structural AST symbols (functions, classes, methods, interfaces, types), cross-file definitions and references, repo map summaries, and syntax/static diagnostics for the workspace or a workspace-relative path.",
  inputSchemaJson: CODE_INTELLIGENCE_INPUT_SCHEMA,
  resultSchemaJson: CODE_INTELLIGENCE_RESULT_SCHEMA,
  capabilityMetadata: ["fs:read"],
  sideEffectSemantics: "ReadOnly",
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
