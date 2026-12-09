import type { ToolDefinition } from "@arbor/ports";

const READ_ARTIFACT_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["artifactId"],
  additionalProperties: false,
  properties: {
    artifactId: { type: "string", minLength: 5, maxLength: 128 },
    startLine: { type: "integer", minimum: 1 },
    endLine: { type: "integer", minimum: 1 },
    offset: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: 14_000 },
  },
});

const READ_ARTIFACT_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["artifactId", "text", "truncated", "byteSize"],
  properties: {
    artifactId: { type: "string" },
    kind: { type: "string" },
    text: { type: "string" },
    truncated: { type: "boolean" },
    byteSize: { type: "integer" },
    totalChars: { type: "integer" },
    totalLines: { type: "integer" },
    hasMore: { type: "boolean" },
    nextOffset: { type: "integer" },
  },
});

const BACKGROUND_PROCESS_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: ["start", "list", "status", "logs", "stop"],
    },
    command: { type: "string", minLength: 1, maxLength: 8_000 },
    cwd: { type: "string", minLength: 1, maxLength: 1_024 },
    timeoutMs: { type: "integer", minimum: 1_000, maximum: 600_000 },
    processId: { type: "string", minLength: 1, maxLength: 128 },
    tailChars: { type: "integer", minimum: 1, maximum: 12_000 },
  },
});

const BACKGROUND_PROCESS_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["action"],
  properties: {
    action: { type: "string" },
    processId: { type: "string" },
    status: { type: "string" },
    exitCode: { type: ["integer", "null"] },
    outputTail: { type: "string" },
    truncated: { type: "boolean" },
    count: { type: "integer" },
    processes: { type: "array" },
  },
});

export const LOAD_SKILL_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["skillId"],
  additionalProperties: false,
  properties: {
    skillId: { type: "string", minLength: 1, maxLength: 128 },
    includeReferences: { type: "boolean" },
  },
});

export const LOAD_SKILL_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: [
    "skillId",
    "name",
    "description",
    "content",
    "references",
    "truncated",
  ],
  properties: {
    skillId: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
    content: { type: "string" },
    references: { type: "array", items: { type: "string" } },
    truncated: { type: "boolean" },
  },
});

export const LOAD_SKILL_DEFINITION: ToolDefinition = {
  name: "load_skill",
  version: "1",
  hash: "load_skill-v1-progressive-disclosure-readonly",
  description:
    "Load the full SKILL.md instructions and reference inventory for a discovered skill by skillId.",
  inputSchemaJson: LOAD_SKILL_INPUT_SCHEMA,
  resultSchemaJson: LOAD_SKILL_RESULT_SCHEMA,
  capabilityMetadata: ["fs:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

export const READ_ARTIFACT_DEFINITION: ToolDefinition = {
  name: "read_artifact",
  version: "1",
  hash: "read_artifact-v1-bounded-artifact-readback",
  description:
    "Read a bounded slice (by line range or character offset) of a persisted artifact (such as a truncated tool output or deliverable) by artifactId.",
  inputSchemaJson: READ_ARTIFACT_INPUT_SCHEMA,
  resultSchemaJson: READ_ARTIFACT_RESULT_SCHEMA,
  capabilityMetadata: ["fs:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

export const BACKGROUND_PROCESS_DEFINITION: ToolDefinition = {
  name: "background_process",
  version: "1",
  hash: "background_process-v1-managed-workspace-process",
  description:
    "Start, list, inspect logs/status of, or stop managed sandboxed background processes in the workspace (e.g., dev servers or long-running watchers).",
  inputSchemaJson: BACKGROUND_PROCESS_INPUT_SCHEMA,
  resultSchemaJson: BACKGROUND_PROCESS_RESULT_SCHEMA,
  capabilityMetadata: ["shell:exec"],
  sideEffectSemantics: "NonIdempotent",
  source: "Builtin",
};
