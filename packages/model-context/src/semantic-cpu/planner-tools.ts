import type {
  ModelFacingControlToolDefinition,
  ModelFacingToolDefinition,
} from "@arbor/ports";

const fnv = (input: string): string => {
  let value = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    value ^= input.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, "0");
};

export const DISPATCH_EXECUTOR_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["mode", "goal"],
  properties: {
    mode: {
      type: "string",
      enum: ["WarmMain", "ParallelReadOnly", "PureExtract"],
      description:
        "WarmMain for coherent read/edit/test semantic chunks; ParallelReadOnly for concurrent independent read-only investigations (0 write/shell); PureExtract for 0-tool structured extraction over existing register/.blobs inputs.",
    },
    goal: {
      type: "string",
      minLength: 1,
      description:
        "Self-contained closed-loop semantic objective (e.g., locate bug in foo.ts, patch it, and run targeted tests). Do not micromanage single read/edit roundtrips.",
    },
    scope: {
      type: "array",
      items: { type: "string" },
      description: "Optional file paths, directories, or symbols to focus on.",
    },
    reset_executor: {
      type: "boolean",
      description:
        "Optional. Set true only when switching to an unrelated major phase to start WarmMain on a fresh clean prefix.",
    },
    dst: {
      type: "string",
      description: "Optional local SSA register name for this step result.",
    },
    inputs: {
      type: "array",
      items: { type: "string" },
      description: "Optional SSA register references to pass into the step.",
    },
    after: {
      type: "array",
      items: { type: "string" },
      description: "Optional local register dependencies within this packet.",
    },
    response_schema_json: {
      type: "string",
      description:
        "Optional JSON schema string for PureExtract structured output.",
    },
    allow_large: {
      type: "boolean",
      description:
        "Optional. Allow PureExtract operand above default 64 KiB guard up to hard cap.",
    },
  },
});

export const MEM_TOOL_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["action", "key"],
  properties: {
    action: {
      type: "string",
      enum: ["LOAD", "STORE", "INVALIDATE"],
      description:
        "Session-scoped WorkingNotes operation (Plan-mode permitted, 0 source writes). Use reserved key 'local_plan' for your current execution plan.",
    },
    key: {
      type: "string",
      minLength: 1,
    },
    val: {
      description:
        "Value to store (for STORE). Supports exact '$reg' zero-copy BlobRef passthrough.",
    },
    expected_version: {
      type: "integer",
      minimum: 0,
      description: "Optional optimistic CAS version check.",
    },
    reason: {
      type: "string",
      description: "Optional invalidation reason (for INVALIDATE).",
    },
    inputs: {
      type: "array",
      items: { type: "string" },
      description: "Optional SSA register references referenced by val.",
    },
    dst: {
      type: "string",
      description: "Optional local SSA register destination for LOAD.",
    },
  },
});

export const WORKSPACE_MEMORY_READ_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["slug"],
  properties: {
    slug: {
      type: "string",
      minLength: 1,
      description:
        "Topic slug listed in MEMORY.md (read-only long-term workspace memory stored in Arbor data dir).",
    },
    dst: {
      type: "string",
      description: "Optional local SSA register destination.",
    },
  },
});

export const WAIT_EXTERNAL_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["reason"],
  properties: {
    reason: {
      type: "string",
      minLength: 1,
      description:
        "Concise summary of the external child deliveries or events awaited. Transitions workspace silently to SUSPENDED_WAIT_EXTERNAL (0 red badge, 0 idle LLM).",
    },
    watch_workspace_refs: {
      type: "array",
      items: { type: "string" },
      description: "Optional scoped refs of child workspaces being awaited.",
    },
    correlation_id: {
      type: "string",
      description: "Optional idempotency correlation tag.",
    },
  },
});

export const TRANSFORM_TOOL_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["operator", "input"],
  properties: {
    operator: {
      type: "string",
      enum: ["slice", "grep", "jq", "diff", "template", "stats"],
      description:
        "Zero-AI deterministic streaming-safe transform operator (max 16 MiB, 5s).",
    },
    input: {
      description:
        "Input text, JSON, or '$reg' register/blob reference (declared in inputs).",
    },
    secondary_input: {
      description: "Optional second text input (required for 'diff').",
    },
    start_line: { type: "integer", minimum: 1 },
    end_line: { type: "integer", minimum: 1 },
    pattern: { type: "string" },
    flags: { type: "string" },
    path: { type: "string" },
    template: { type: "string" },
    variables: { type: "object" },
    inputs: {
      type: "array",
      items: { type: "string" },
    },
    dst: { type: "string" },
  },
});

export const READ_BLOB_TOOL_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["blob_id"],
  properties: {
    blob_id: {
      type: "string",
      minLength: 1,
      description:
        "SHA-256 blob identifier (or 'blob:<sha256>') returned by an offloaded >4 KiB tool result or report.",
    },
    offset_bytes: {
      type: "integer",
      minimum: 0,
      description: "Optional starting UTF-8 byte offset (default 0).",
    },
    max_bytes: {
      type: "integer",
      minimum: 1,
      maximum: 65536,
      description:
        "Optional maximum bytes to return in one read (default 16384, max 65536).",
    },
  },
});

export const ASSERT_TOOL_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["checker"],
  properties: {
    checker: {
      type: "string",
      enum: [
        "file_exists",
        "json_valid",
        "regex_match",
        "contains_text",
        "non_empty",
        "shell_command",
      ],
      description:
        "Layer-1 Executor self-check assertion. 'shell_command' runs behind Full Fence BARRIER as non-idempotent shell@3 (forbidden in Plan mode). Never replaces IndependentVerifier.",
    },
    target: { type: "string" },
    pattern: { type: "string" },
    expected: { type: "string" },
    command: { type: "string" },
    inputs: {
      type: "array",
      items: { type: "string" },
    },
    dst: { type: "string" },
  },
});

const makeControlDef = (input: {
  readonly stableId: string;
  readonly name: string;
  readonly description: string;
  readonly schemaJson: string;
  readonly version: string;
  readonly requiredCapability: string;
}): ModelFacingControlToolDefinition => ({
  ...input,
  hash: fnv(
    `${input.stableId}@${input.version}:${input.name}:${input.schemaJson}`,
  ),
  legacyNames: [],
});

export const SEMANTIC_CPU_PLANNER_CONTROL_TOOLS: ReadonlyArray<ModelFacingControlToolDefinition> =
  [
    makeControlDef({
      stableId: "core.control.dispatch-executor",
      name: "dispatch_executor",
      description:
        "Dispatch a self-contained semantic micro-instruction to the Semantic Executor (WarmMain for coherent read/edit/test chunks, ParallelReadOnly for concurrent read-only codebase inspection, PureExtract for 0-tool extraction over existing registers/.blobs).",
      schemaJson: DISPATCH_EXECUTOR_SCHEMA,
      version: "1",
      requiredCapability: "agent:dispatch-executor",
    }),
    makeControlDef({
      stableId: "core.control.mem",
      name: "mem",
      description:
        "Read, store, or invalidate bounded session-scoped WorkingNotes (32 entries / 16,000 chars; allowed in Plan mode; use key 'local_plan' for your active step plan).",
      schemaJson: MEM_TOOL_SCHEMA,
      version: "1",
      requiredCapability: "agent:working-notes",
    }),
    makeControlDef({
      stableId: "core.control.workspace-memory-read",
      name: "workspace_memory_read",
      description:
        "Read an on-demand long-term workspace memory topic file listed in MEMORY.md (untrusted advisory notes).",
      schemaJson: WORKSPACE_MEMORY_READ_SCHEMA,
      version: "1",
      requiredCapability: "agent:memory-read",
    }),
    makeControlDef({
      stableId: "core.control.wait-external",
      name: "wait_external",
      description:
        "Suspend this Workspace silently (SUSPENDED_WAIT_EXTERNAL, zero red badge, zero idle LLM calls) until watched child deliveries, escalations, or settlements arrive.",
      schemaJson: WAIT_EXTERNAL_SCHEMA,
      version: "1",
      requiredCapability: "agent:wait",
    }),
  ];

export const SEMANTIC_CPU_EXECUTOR_KERNEL_TOOLS: ReadonlyArray<ModelFacingToolDefinition> =
  [
    {
      name: "transform",
      version: "1",
      hash: fnv(`core.kernel.transform@1:${TRANSFORM_TOOL_SCHEMA}`),
      description:
        "Run a 0-AI streaming-safe deterministic transform (slice, grep, jq, diff, template, stats) over inline text or registered '$ref' blob inputs.",
      schemaJson: TRANSFORM_TOOL_SCHEMA,
      sideEffectSemantics: "ReadOnly",
      capabilityMetadata: ["fs:read"],
    },
    {
      name: "read_blob",
      version: "1",
      hash: fnv(`core.kernel.read_blob@1:${READ_BLOB_TOOL_SCHEMA}`),
      description:
        "Read a bounded byte slice from an offloaded .blobs handle by blob_id (use with transform for large logs or diffs).",
      schemaJson: READ_BLOB_TOOL_SCHEMA,
      sideEffectSemantics: "ReadOnly",
      capabilityMetadata: ["fs:read"],
    },
    {
      name: "assert",
      version: "1",
      hash: fnv(`core.kernel.assert@1:${ASSERT_TOOL_SCHEMA}`),
      description:
        "Run a Layer-1 Executor self-check assertion (static check or Full-Fence shell_command). Never replaces IndependentVerifier.",
      schemaJson: ASSERT_TOOL_SCHEMA,
      sideEffectSemantics: "NonIdempotent",
      capabilityMetadata: ["shell:exec"],
    },
  ];
