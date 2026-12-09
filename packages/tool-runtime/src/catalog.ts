import {
  type ProjectId,
  ProjectToolRegistry,
  ToolCatalogPort,
  type ToolDefinition,
  type ToolDefinitionRef,
  ToolDefinitionStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import {
  BACKGROUND_PROCESS_DEFINITION,
  READ_ARTIFACT_DEFINITION,
} from "./catalog-wave1c.js";

export { BACKGROUND_PROCESS_DEFINITION, READ_ARTIFACT_DEFINITION };

/** P4 `01` §1, `08`; DID v1.25 EWB. Exact input/result schemas are
 * frozen contract for each tool version. */

const TARGET_SCHEMA = {
  type: "object",
  required: ["mount", "path"],
  additionalProperties: false,
  properties: {
    mount: { type: "string", minLength: 1 },
    path: { type: "string", minLength: 1 },
  },
} as const;

const READ_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["target"],
  additionalProperties: false,
  properties: {
    target: TARGET_SCHEMA,
    startLine: { type: "integer", minimum: 1 },
    endLine: { type: "integer", minimum: 1 },
    offset: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 0 },
  },
});

const READ_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["text", "truncated", "byteSize"],
  properties: {
    text: { type: "string" },
    truncated: { type: "boolean" },
    byteSize: { type: "integer" },
  },
});

const PATCH_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["target", "unifiedDiff"],
  additionalProperties: false,
  properties: {
    target: TARGET_SCHEMA,
    unifiedDiff: { type: "string" },
  },
});

const PATCH_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["applied", "hunks", "created"],
  properties: {
    applied: { type: "boolean" },
    hunks: { type: "integer" },
    created: { type: "boolean" },
  },
});

const SHELL_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["command", "cwd"],
  additionalProperties: false,
  properties: {
    command: { type: "string" },
    cwd: TARGET_SCHEMA,
    timeoutMs: { type: "integer", minimum: 1 },
  },
});

const SHELL_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["exitCode", "stdoutRef", "stderrRef", "truncated"],
  properties: {
    exitCode: { type: "integer" },
    stdoutRef: { type: "string" },
    stderrRef: { type: "string" },
    truncated: { type: "boolean" },
  },
});

const LIST_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["target"],
  additionalProperties: false,
  properties: {
    target: TARGET_SCHEMA,
    depth: { type: "integer", minimum: 0 },
  },
});

const LIST_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["entries", "truncated"],
  properties: {
    entries: { type: "array", items: { type: "string" } },
    truncated: { type: "boolean" },
  },
});

const WRITE_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["target", "content"],
  additionalProperties: false,
  properties: {
    target: TARGET_SCHEMA,
    content: { type: "string", maxLength: 5_000_000 },
  },
});

const WRITE_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["written", "created", "byteSize"],
  properties: {
    written: { type: "boolean" },
    created: { type: "boolean" },
    byteSize: { type: "integer" },
  },
});

const GLOB_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["target", "pattern"],
  additionalProperties: false,
  properties: {
    target: TARGET_SCHEMA,
    pattern: { type: "string", minLength: 1, maxLength: 500 },
    maxResults: { type: "integer", minimum: 1, maximum: 500 },
    maxDepth: { type: "integer", minimum: 0, maximum: 32 },
  },
});

const GLOB_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["matches", "truncated"],
  properties: {
    matches: { type: "array", items: { type: "string" } },
    truncated: { type: "boolean" },
  },
});

const GREP_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["target", "query"],
  additionalProperties: false,
  properties: {
    target: TARGET_SCHEMA,
    query: { type: "string", minLength: 1, maxLength: 500 },
    caseSensitive: { type: "boolean" },
    maxResults: { type: "integer", minimum: 1, maximum: 200 },
    maxDepth: { type: "integer", minimum: 0, maximum: 32 },
    beforeContext: { type: "integer", minimum: 0, maximum: 10 },
    afterContext: { type: "integer", minimum: 0, maximum: 10 },
    includeGlobs: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 200 },
      maxItems: 20,
    },
    respectGitignore: { type: "boolean" },
  },
});

const GREP_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["matches", "truncated"],
  properties: {
    matches: {
      type: "array",
      items: {
        type: "object",
        required: ["path", "line", "column", "text"],
        properties: {
          path: { type: "string" },
          line: { type: "integer" },
          column: { type: "integer" },
          text: { type: "string" },
        },
      },
    },
    truncated: { type: "boolean" },
  },
});

const EDIT_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["target", "oldString", "newString"],
  additionalProperties: false,
  properties: {
    target: TARGET_SCHEMA,
    oldString: { type: "string", minLength: 1 },
    newString: { type: "string" },
    replaceAll: { type: "boolean" },
  },
});

const EDIT_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["replaced", "count", "byteSize"],
  properties: {
    replaced: { type: "boolean" },
    count: { type: "integer" },
    byteSize: { type: "integer" },
  },
});

const MULTI_EDIT_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["target", "edits"],
  additionalProperties: false,
  properties: {
    target: TARGET_SCHEMA,
    edits: {
      type: "array",
      minItems: 1,
      maxItems: 50,
      items: {
        type: "object",
        required: ["oldString", "newString"],
        additionalProperties: false,
        properties: {
          oldString: { type: "string", minLength: 1 },
          newString: { type: "string" },
          replaceAll: { type: "boolean" },
        },
      },
    },
  },
});

const MULTI_EDIT_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["applied", "editsApplied", "replacements", "byteSize"],
  properties: {
    applied: { type: "boolean" },
    editsApplied: { type: "integer" },
    replacements: { type: "integer" },
    byteSize: { type: "integer" },
  },
});

const DELETE_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["target"],
  additionalProperties: false,
  properties: {
    target: TARGET_SCHEMA,
    recursive: { type: "boolean" },
  },
});

const DELETE_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["deleted", "directory"],
  properties: {
    deleted: { type: "boolean" },
    directory: { type: "boolean" },
  },
});

const MOVE_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["source", "target"],
  additionalProperties: false,
  properties: {
    source: TARGET_SCHEMA,
    target: TARGET_SCHEMA,
    overwrite: { type: "boolean" },
  },
});

const MOVE_RESULT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["moved", "directory"],
  properties: {
    moved: { type: "boolean" },
    directory: { type: "boolean" },
  },
});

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

const LOAD_SKILL_INPUT_SCHEMA = JSON.stringify({
  type: "object",
  required: ["skillId"],
  additionalProperties: false,
  properties: {
    skillId: { type: "string", minLength: 1, maxLength: 128 },
    includeReferences: { type: "boolean" },
  },
});

const LOAD_SKILL_RESULT_SCHEMA = JSON.stringify({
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

export const READ_DEFINITION: ToolDefinition = {
  name: "read",
  version: "2",
  hash: "read-v2-mount-relative",
  description:
    "Read a bounded slice of a workspace-relative file by 1-based inclusive line range (startLine/endLine) or character offset/limit. Use mount 'workspace' for the current coding worktree.",
  inputSchemaJson: READ_INPUT_SCHEMA,
  resultSchemaJson: READ_RESULT_SCHEMA,
  capabilityMetadata: ["fs:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

export const PATCH_DEFINITION: ToolDefinition = {
  name: "patch",
  version: "2",
  hash: "patch-v2-mount-relative-create",
  description:
    "Create or update one workspace-relative file with an idempotent unified diff. The unifiedDiff may also use the common single-file *** Begin Patch / *** Add File or *** Update File format.",
  inputSchemaJson: PATCH_INPUT_SCHEMA,
  resultSchemaJson: PATCH_RESULT_SCHEMA,
  capabilityMetadata: ["fs:write"],
  sideEffectSemantics: "Idempotent",
  source: "Builtin",
};

export const LEGACY_SHELL_DEFINITION: ToolDefinition = {
  name: "shell",
  version: "2",
  hash: "shell-v2-mount-relative-cwd",
  description:
    "Run a policy-checked shell command with a workspace-relative cwd.",
  inputSchemaJson: SHELL_INPUT_SCHEMA,
  resultSchemaJson: SHELL_RESULT_SCHEMA,
  capabilityMetadata: ["shell:exec"],
  sideEffectSemantics: "Reconcilable",
  source: "Builtin",
};

export const SHELL_DEFINITION: ToolDefinition = {
  ...LEGACY_SHELL_DEFINITION,
  version: "3",
  hash: "shell-v3-unrestricted-non-idempotent",
  sideEffectSemantics: "NonIdempotent",
};

/** P12 `12` §6: a non-`read`/`patch`/`shell` builtin, added through the
 * generic `ToolDefinition` + `ToolExecutor` seam (P4 pipeline unchanged). */
export const LIST_DEFINITION: ToolDefinition = {
  name: "list",
  version: "2",
  hash: "list-v2-mount-relative",
  description:
    "List a workspace-relative directory, bounded by depth. Use target { mount: 'workspace', path: '.' } for the root.",
  inputSchemaJson: LIST_INPUT_SCHEMA,
  resultSchemaJson: LIST_RESULT_SCHEMA,
  capabilityMetadata: ["fs:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

export const WRITE_DEFINITION: ToolDefinition = {
  name: "write",
  version: "1",
  hash: "write-v1-mount-relative-atomic-idempotent",
  description:
    "Create or replace a workspace-relative text file, creating missing parent directories inside the writable mount.",
  inputSchemaJson: WRITE_INPUT_SCHEMA,
  resultSchemaJson: WRITE_RESULT_SCHEMA,
  capabilityMetadata: ["fs:write"],
  sideEffectSemantics: "Idempotent",
  source: "Builtin",
};

export const GLOB_DEFINITION: ToolDefinition = {
  name: "glob",
  version: "1",
  hash: "glob-v1-mount-relative-bounded",
  description:
    "Find files under a workspace-relative directory using a bounded glob pattern.",
  inputSchemaJson: GLOB_INPUT_SCHEMA,
  resultSchemaJson: GLOB_RESULT_SCHEMA,
  capabilityMetadata: ["fs:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

export const GREP_DEFINITION: ToolDefinition = {
  name: "grep",
  version: "1",
  hash: "grep-v1-mount-relative-bounded",
  description:
    "Search text files under a workspace-relative directory with a bounded regular expression.",
  inputSchemaJson: GREP_INPUT_SCHEMA,
  resultSchemaJson: GREP_RESULT_SCHEMA,
  capabilityMetadata: ["fs:read"],
  sideEffectSemantics: "ReadOnly",
  source: "Builtin",
};

export const EDIT_DEFINITION: ToolDefinition = {
  name: "edit",
  version: "1",
  hash: "edit-v1-mount-relative-unique-replace",
  description:
    "Replace an exact string in one workspace-relative text file. Repeated matches require replaceAll.",
  inputSchemaJson: EDIT_INPUT_SCHEMA,
  resultSchemaJson: EDIT_RESULT_SCHEMA,
  capabilityMetadata: ["fs:write"],
  sideEffectSemantics: "Idempotent",
  source: "Builtin",
};

export const MULTI_EDIT_DEFINITION: ToolDefinition = {
  name: "multi_edit",
  version: "1",
  hash: "multi_edit-v1-mount-relative-atomic-batch",
  description:
    "Atomically apply multiple sequential string replacements to a single workspace-relative file with full rollback on any failed hunk.",
  inputSchemaJson: MULTI_EDIT_INPUT_SCHEMA,
  resultSchemaJson: MULTI_EDIT_RESULT_SCHEMA,
  capabilityMetadata: ["fs:write"],
  sideEffectSemantics: "Idempotent",
  source: "Builtin",
};

export const DELETE_DEFINITION: ToolDefinition = {
  name: "delete",
  version: "1",
  hash: "delete-v1-mount-relative-protected",
  description:
    "Delete a workspace-relative file or explicitly recursive directory, excluding the workspace root and .git.",
  inputSchemaJson: DELETE_INPUT_SCHEMA,
  resultSchemaJson: DELETE_RESULT_SCHEMA,
  capabilityMetadata: ["fs:write"],
  sideEffectSemantics: "Idempotent",
  source: "Builtin",
};

export const MOVE_DEFINITION: ToolDefinition = {
  name: "move",
  version: "1",
  hash: "move-v1-mount-relative-dual-boundary",
  description:
    "Move one workspace-relative file or directory with source and destination boundary checks.",
  inputSchemaJson: MOVE_INPUT_SCHEMA,
  resultSchemaJson: MOVE_RESULT_SCHEMA,
  capabilityMetadata: ["fs:write"],
  sideEffectSemantics: "Idempotent",
  source: "Builtin",
};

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

export const BUILTIN_TOOLS: ReadonlyArray<ToolDefinition> = [
  READ_DEFINITION,
  WRITE_DEFINITION,
  EDIT_DEFINITION,
  MULTI_EDIT_DEFINITION,
  PATCH_DEFINITION,
  DELETE_DEFINITION,
  MOVE_DEFINITION,
  LIST_DEFINITION,
  GLOB_DEFINITION,
  GREP_DEFINITION,
  SHELL_DEFINITION,
  FETCH_DEFINITION,
  WEBSEARCH_DEFINITION,
  LOAD_SKILL_DEFINITION,
  READ_ARTIFACT_DEFINITION,
  BACKGROUND_PROCESS_DEFINITION,
];

export const ToolDefinitionStoreLive: Layer.Layer<ToolDefinitionStore> =
  Layer.succeed(ToolDefinitionStore, {
    definition: (name: string, version: string) => {
      const found = [...BUILTIN_TOOLS, LEGACY_SHELL_DEFINITION].find(
        (tool) => tool.name === name && tool.version === version,
      );
      return Effect.succeed(
        found === undefined ? Option.none() : Option.some(found),
      );
    },
    all: () => Effect.succeed(BUILTIN_TOOLS),
  });

/** P12 cross-contract completeness correction (`01` §5.2 / `07` §2):
 * composition config for the catalog union. `projectId` is supplied by the
 * Composition Root; absent means the catalogued set is the builtins only. */
export interface ToolCatalogConfig {
  readonly projectId?: ProjectId;
  readonly resolveProjectIds?: () => Effect.Effect<ReadonlyArray<ProjectId>>;
  readonly extraDefinitions?: () => ReadonlyArray<ToolDefinition>;
  readonly isRegisteredToolEnabled?: (tool: ToolDefinition) => boolean;
  readonly webSearchConfigured?: boolean | (() => boolean);
  readonly processExecutionMode?: "Disabled" | "NativeOsSupportedOnly";
  /** True only when composition verified the exact release-qualified tuple. */
  readonly nativeOsSupportedTupleAvailable?: boolean;
  /** Test harness only: opt into the existing explicit TrustedLocal contract. */
  readonly testOnlyAllowTrustedLocalProcessExecution?: boolean;
}

const mergeCatalogDefinitions = (
  builtins: ReadonlyArray<ToolDefinition>,
  registered: ReadonlyArray<ToolDefinition>,
  extra: ReadonlyArray<ToolDefinition>,
): ReadonlyArray<ToolDefinition> => {
  const builtinNames = new Set(builtins.map((tool) => tool.name));
  const nonBuiltinByName = new Map<string, ToolDefinition>();
  for (const tool of [...registered, ...extra]) {
    if (!builtinNames.has(tool.name)) {
      nonBuiltinByName.set(tool.name, tool);
    }
  }
  return [...builtins, ...nonBuiltinByName.values()];
};

const loadRegisteredDefinitions = (
  registry: import("@arbor/ports").ProjectToolRegistryService,
  config: ToolCatalogConfig,
): Effect.Effect<ReadonlyArray<ToolDefinition>> =>
  Effect.gen(function* () {
    if (config.projectId !== undefined) {
      const defs = yield* registry
        .listRegisteredToolDefinitions(config.projectId)
        .pipe(Effect.orDie);
      return config.isRegisteredToolEnabled === undefined
        ? defs
        : defs.filter(config.isRegisteredToolEnabled);
    }
    if (config.resolveProjectIds !== undefined) {
      const projectIds = yield* config.resolveProjectIds();
      const loaded: ToolDefinition[] = [];
      for (const projectId of projectIds) {
        const defs = yield* registry
          .listRegisteredToolDefinitions(projectId)
          .pipe(Effect.orDie);
        loaded.push(
          ...(config.isRegisteredToolEnabled === undefined
            ? defs
            : defs.filter(config.isRegisteredToolEnabled)),
        );
      }
      return loaded;
    }
    return [];
  });

export const ToolDefinitionStoreWithRegistryLive = (
  config: ToolCatalogConfig = {},
): Layer.Layer<ToolDefinitionStore, never, ProjectToolRegistry> =>
  Layer.effect(
    ToolDefinitionStore,
    Effect.gen(function* () {
      const registry = yield* ProjectToolRegistry;
      const allDefinitions = () =>
        Effect.map(loadRegisteredDefinitions(registry, config), (registered) =>
          mergeCatalogDefinitions(
            BUILTIN_TOOLS,
            registered,
            config.extraDefinitions?.() ?? [],
          ),
        );
      return ToolDefinitionStore.of({
        definition: (name: string, version: string) =>
          Effect.map(allDefinitions(), (defs) => {
            const found = [...defs, LEGACY_SHELL_DEFINITION].find(
              (tool) => tool.name === name && tool.version === version,
            );
            return found === undefined ? Option.none() : Option.some(found);
          }),
        all: () => allDefinitions(),
      });
    }),
  );

const toRef = (tool: ToolDefinition): ToolDefinitionRef => ({
  name: tool.name,
  version: tool.version,
  hash: tool.hash,
});

const matchesRef = (tool: ToolDefinition, ref: ToolDefinitionRef): boolean =>
  tool.name === ref.name &&
  tool.version === ref.version &&
  tool.hash === ref.hash;

/**
 * `CataloguedTools = Builtins ∪ CommittedRegisteredProjectToolDefinitions`.
 *
 * `visibleRefs()` and `resolveForModel(ref)` derive from the same union. The
 * union is composed here (the catalog implementation) from the
 * `ProjectToolRegistry` port; Model Context depends only on `ToolCatalogPort`.
 * The registry read is committed-read (no `TransactionScope`). A durable-read
 * failure cannot be represented in the frozen `ToolCatalogPortService` error
 * channels (`visibleRefs` has `E = never`; `resolveForModel` has
 * `E = ToolCatalogError`), so it is raised as a defect (`Effect.orDie`), never
 * a silent placeholder.
 */
export const ToolCatalogPortLive = (
  config: ToolCatalogConfig = {},
): Layer.Layer<ToolCatalogPort, never, ProjectToolRegistry> =>
  Layer.effect(
    ToolCatalogPort,
    Effect.gen(function* () {
      const registry = yield* ProjectToolRegistry;
      const shellAvailable =
        config.testOnlyAllowTrustedLocalProcessExecution === true ||
        (config.processExecutionMode === "NativeOsSupportedOnly" &&
          config.nativeOsSupportedTupleAvailable === true);
      const isWebSearchConfigured = (): boolean =>
        typeof config.webSearchConfigured === "function"
          ? config.webSearchConfigured() === true
          : config.webSearchConfigured === true;
      const releaseTools = (tools: ReadonlyArray<ToolDefinition>) => {
        const webSearchAvailable = isWebSearchConfigured();
        return tools.filter(
          (tool) =>
            (shellAvailable ||
              (tool.name !== "shell" && tool.name !== "background_process")) &&
            (webSearchAvailable || tool.name !== "websearch") &&
            (process.platform === "linux" ||
              tool.source !== "Builtin" ||
              ![
                "write",
                "glob",
                "grep",
                "edit",
                "multi_edit",
                "delete",
                "move",
              ].includes(tool.name)),
        );
      };

      const catalogued = (): Effect.Effect<ReadonlyArray<ToolDefinition>> =>
        Effect.map(loadRegisteredDefinitions(registry, config), (registered) =>
          releaseTools(
            mergeCatalogDefinitions(
              BUILTIN_TOOLS,
              registered,
              config.extraDefinitions?.() ?? [],
            ),
          ),
        );

      return ToolCatalogPort.of({
        visibleRefs: () =>
          catalogued().pipe(Effect.map((tools) => tools.map(toRef))),
        resolveForModel: (ref) =>
          Effect.gen(function* () {
            const tools = yield* catalogued();
            const found = tools.find((tool) => matchesRef(tool, ref));
            if (found === undefined) {
              return yield* Effect.fail({
                _tag: "ToolNotRegistered" as const,
                ref,
              });
            }
            return {
              name: found.name,
              description: found.description,
              schemaJson: found.inputSchemaJson,
              version: found.version,
              hash: found.hash,
              capabilityMetadata: found.capabilityMetadata,
              sideEffectSemantics: found.sideEffectSemantics,
            };
          }),
      });
    }),
  );
