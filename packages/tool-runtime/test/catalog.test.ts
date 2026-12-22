import {
  ProjectToolRegistry,
  ToolCatalogPort,
  ToolDefinitionStore,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vitest";
import {
  BUILTIN_TOOLS,
  DELETE_DEFINITION,
  EDIT_DEFINITION,
  FETCH_DEFINITION,
  GLOB_DEFINITION,
  GREP_DEFINITION,
  LEGACY_SHELL_DEFINITION,
  MOVE_DEFINITION,
  SHELL_DEFINITION,
  ToolCatalogPortLive,
  ToolDefinitionStoreLive,
  WEBSEARCH_DEFINITION,
  WRITE_DEFINITION,
} from "../src/index.js";

const visibleNames = (shell = false, webSearch = false) =>
  [
    "read",
    "read_artifact",
    "list",
    "load_skill",
    "code_intelligence",
    "memory_read",
    "patch",
    "edit",
    "delete",
    "move",
    "fetch",
    ...(webSearch ? ["websearch"] : []),
    ...(shell ? ["shell", "background_process"] : []),
    ...(process.platform === "linux"
      ? ["write", "glob", "grep", "multi_edit"]
      : []),
  ].sort();

const emptyRegistry = Layer.succeed(ProjectToolRegistry, {
  register: () =>
    Effect.die("register is not used by the builtin-only catalog"),
  lookup: () => Effect.succeed(Option.none()),
  listRegisteredToolDefinitions: () => Effect.succeed([]),
});

const app = Layer.mergeAll(
  ToolDefinitionStoreLive,
  Layer.provide(
    ToolCatalogPortLive({
      processExecutionMode: "NativeOsSupportedOnly",
      nativeOsSupportedTupleAvailable: true,
    }),
    emptyRegistry,
  ),
);

const visibleRefs = (catalogLayer: Layer.Layer<ToolCatalogPort>) =>
  Effect.gen(function* () {
    const catalog = yield* ToolCatalogPort;
    return yield* catalog.visibleRefs();
  }).pipe(Effect.provide(catalogLayer));

const visibleNamesFrom = (refs: ReadonlyArray<{ readonly name: string }>) =>
  refs.map((ref) => ref.name).sort();

describe("tool catalog", () => {
  it.effect("hides every registered shell definition in Disabled mode", () => {
    const registry = Layer.succeed(ProjectToolRegistry, {
      register: () => Effect.die("register is not used"),
      lookup: () => Effect.succeed(Option.none()),
      listRegisteredToolDefinitions: () =>
        Effect.succeed([SHELL_DEFINITION, LEGACY_SHELL_DEFINITION]),
    });
    const disabledCatalog = Layer.provide(
      ToolCatalogPortLive({ processExecutionMode: "Disabled" }),
      registry,
    );
    return Effect.gen(function* () {
      const visible = yield* visibleRefs(disabledCatalog);
      expect(visibleNamesFrom(visible)).toEqual(visibleNames());
    });
  });

  it.effect(
    "keeps shell hidden in Native mode until a supported tuple is verified",
    () => {
      const nativeCatalog = Layer.provide(
        ToolCatalogPortLive({ processExecutionMode: "NativeOsSupportedOnly" }),
        emptyRegistry,
      );
      return Effect.gen(function* () {
        const visible = yield* visibleRefs(nativeCatalog);
        expect(visibleNamesFrom(visible)).toEqual(visibleNames());
      });
    },
  );

  it.effect(
    "exposes shell in Disabled only for an explicit test harness injection",
    () => {
      const testCatalog = Layer.provide(
        ToolCatalogPortLive({
          processExecutionMode: "Disabled",
          testOnlyAllowTrustedLocalProcessExecution: true,
        }),
        emptyRegistry,
      );
      return Effect.gen(function* () {
        const visible = yield* visibleRefs(testCatalog);
        expect(visibleNamesFrom(visible)).toEqual(visibleNames(true));
      });
    },
  );

  it.effect("hides websearch until a provider is explicitly configured", () => {
    const configured = Layer.provide(
      ToolCatalogPortLive({
        webSearchConfigured: true,
        processExecutionMode: "Disabled",
      }),
      emptyRegistry,
    );
    const unconfigured = Layer.provide(
      ToolCatalogPortLive({ processExecutionMode: "Disabled" }),
      emptyRegistry,
    );
    return Effect.gen(function* () {
      expect(visibleNamesFrom(yield* visibleRefs(unconfigured))).not.toContain(
        "websearch",
      );
      expect(visibleNamesFrom(yield* visibleRefs(configured))).toContain(
        "websearch",
      );
    });
  });

  it.effect("exposes committed registered project tools", () => {
    const projectTool = {
      name: "project-echo",
      version: "1",
      hash: "project-echo-v1",
      description: "test project tool",
      inputSchemaJson: '{"type":"object"}',
      resultSchemaJson: '{"type":"object"}',
      capabilityMetadata: ["fs:read"],
      sideEffectSemantics: "ReadOnly" as const,
      source: "Project" as const,
    };
    const registry = Layer.succeed(ProjectToolRegistry, {
      register: () => Effect.die("register is not used"),
      lookup: () => Effect.succeed(Option.none()),
      listRegisteredToolDefinitions: () => Effect.succeed([projectTool]),
    });
    const catalog = Layer.provide(
      ToolCatalogPortLive({
        projectId: "prj_test" as never,
        processExecutionMode: "Disabled",
      }),
      registry,
    );
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const catalogService = yield* ToolCatalogPort;
        const refs = yield* catalogService.visibleRefs();
        expect(refs.some((ref) => ref.name === "project-echo")).toBe(true);
        const result = yield* catalogService.resolveForModel({
          name: "project-echo",
          version: "1",
          hash: "project-echo-v1",
        });
        expect(result.description).toBe("test project tool");
      }).pipe(Effect.provide(catalog));
    });
  });

  it("exposes the builtin definitions with exact schemas", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const store = yield* ToolDefinitionStore;
          return yield* store.all();
        }),
        app,
      ),
    );
    expect(result.map((tool) => tool.name).sort()).toEqual([
      "background_process",
      "browser",
      "code_intelligence",
      "delete",
      "edit",
      "fetch",
      "glob",
      "grep",
      "list",
      "load_skill",
      "memory_read",
      "memory_write",
      "move",
      "multi_edit",
      "patch",
      "read",
      "read_artifact",
      "shell",
      "websearch",
      "write",
    ]);
    for (const tool of result) {
      expect(tool.inputSchemaJson.length).toBeGreaterThan(0);
      expect(tool.resultSchemaJson.length).toBeGreaterThan(0);
      expect(tool.hash).toContain(tool.name);
    }
  });

  it.each(["linux", "darwin", "win32"])(
    "only advertises descriptor-based tools on Linux (platform %s)",
    async (platform) => {
      const original = Object.getOwnPropertyDescriptor(process, "platform");
      try {
        Object.defineProperty(process, "platform", { value: platform });
        await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const catalog = yield* ToolCatalogPort;
              const store = yield* ToolDefinitionStore;
              const refs = yield* catalog.visibleRefs();
              for (const tool of [
                WRITE_DEFINITION,
                GLOB_DEFINITION,
                GREP_DEFINITION,
              ]) {
                const ref = {
                  name: tool.name,
                  version: tool.version,
                  hash: tool.hash,
                };
                expect(refs.some((entry) => entry.name === tool.name)).toBe(
                  platform === "linux",
                );
                const resolved = yield* Effect.result(
                  catalog.resolveForModel(ref),
                );
                expect(resolved._tag).toBe(
                  platform === "linux" ? "Success" : "Failure",
                );
                expect(
                  Option.isSome(
                    yield* store.definition(tool.name, tool.version),
                  ),
                ).toBe(true);
              }
            }),
            app,
          ),
        );
      } finally {
        if (original !== undefined)
          Object.defineProperty(process, "platform", original);
      }
    },
  );

  it("freezes the SideEffectSemantics per tool", () => {
    const byName = Object.fromEntries(
      BUILTIN_TOOLS.map((tool) => [tool.name, tool.sideEffectSemantics]),
    );
    expect(byName).toEqual({
      read: "ReadOnly",
      patch: "Idempotent",
      shell: "NonIdempotent",
      list: "ReadOnly",
      write: "Idempotent",
      glob: "ReadOnly",
      grep: "ReadOnly",
      edit: "Idempotent",
      multi_edit: "Idempotent",
      delete: "Idempotent",
      move: "Idempotent",
      fetch: "ReadOnly",
      websearch: "ReadOnly",
      load_skill: "ReadOnly",
      read_artifact: "ReadOnly",
      background_process: "NonIdempotent",
      browser: "NonIdempotent",
      code_intelligence: "ReadOnly",
      memory_read: "ReadOnly",
      memory_write: "Idempotent",
    });
    expect(SHELL_DEFINITION.version).toBe("3");
    expect(SHELL_DEFINITION.hash).not.toBe(LEGACY_SHELL_DEFINITION.hash);
    expect(LEGACY_SHELL_DEFINITION.version).toBe("2");
    expect(LEGACY_SHELL_DEFINITION.sideEffectSemantics).toBe("Reconcilable");
  });

  it("returns None for an unknown tool and refs from the catalog port", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const store = yield* ToolDefinitionStore;
          const catalog = yield* ToolCatalogPort;
          return {
            missing: yield* store.definition("nope", "1"),
            legacyShell: yield* store.definition("shell", "2"),
            retiredMemoryWrite: yield* store.definition("memory_write", "1"),
            currentShell: yield* store.definition("shell", "3"),
            refs: yield* catalog.visibleRefs(),
          };
        }),
        app,
      ),
    );
    expect(Option.isNone(result.missing)).toBe(true);
    expect(Option.isSome(result.legacyShell)).toBe(true);
    expect(Option.isSome(result.retiredMemoryWrite)).toBe(true);
    expect(Option.isSome(result.currentShell)).toBe(true);
    expect(result.refs.some((ref) => ref.name === "memory_write")).toBe(false);
    expect(result.refs.map((ref) => ref.name).sort()).toEqual(
      visibleNames(true),
    );
    expect(result.refs.filter((ref) => ref.name === "shell")).toEqual([
      {
        name: "shell",
        version: "3",
        hash: "shell-v3-unrestricted-non-idempotent",
      },
    ]);
    expect(EDIT_DEFINITION.version).toBe("1");
    expect(DELETE_DEFINITION.version).toBe("1");
    expect(MOVE_DEFINITION.version).toBe("1");
    expect(FETCH_DEFINITION.version).toBe("1");
    expect(WEBSEARCH_DEFINITION.version).toBe("1");
  });

  it("degrades safely when webSearchConfigured, extraDefinitions, or isRegisteredToolEnabled callbacks throw", async () => {
    const projectTool = {
      name: "project-throwing-check",
      version: "1",
      hash: "project-throwing-check-v1",
      description: "project tool",
      inputSchemaJson: '{"type":"object"}',
      resultSchemaJson: '{"type":"object"}',
      capabilityMetadata: ["fs:read"],
      sideEffectSemantics: "ReadOnly" as const,
      source: "Project" as const,
    };
    const registry = Layer.succeed(ProjectToolRegistry, {
      register: () => Effect.die("register is not used"),
      lookup: () => Effect.succeed(Option.none()),
      listRegisteredToolDefinitions: () => Effect.succeed([projectTool]),
    });
    const catalogLayer = Layer.provide(
      ToolCatalogPortLive({
        projectId: "prj_test" as never,
        processExecutionMode: "Disabled",
        webSearchConfigured: () => {
          throw new Error("corrupt external service config");
        },
        extraDefinitions: () => {
          throw new Error("mcp bridge unavailable");
        },
        isRegisteredToolEnabled: () => {
          throw new Error("toggle lookup failed");
        },
      }),
      registry,
    );
    const refs = await Effect.runPromise(
      Effect.gen(function* () {
        const catalog = yield* ToolCatalogPort;
        return yield* catalog.visibleRefs();
      }).pipe(Effect.provide(catalogLayer)),
    );
    expect(refs.some((ref) => ref.name === "websearch")).toBe(false);
    expect(refs.some((ref) => ref.name === "project-throwing-check")).toBe(
      false,
    );
    expect(refs.some((ref) => ref.name === "read")).toBe(true);
  });

  it.effect(
    "gates the browser tool on both shell availability and explicit browserAvailable",
    () => {
      const noBrowser = Layer.provide(
        ToolCatalogPortLive({
          processExecutionMode: "NativeOsSupportedOnly",
          nativeOsSupportedTupleAvailable: true,
        }),
        emptyRegistry,
      );
      const disabledShell = Layer.provide(
        ToolCatalogPortLive({
          processExecutionMode: "Disabled",
          browserAvailable: true,
        }),
        emptyRegistry,
      );
      const enabledBoth = Layer.provide(
        ToolCatalogPortLive({
          processExecutionMode: "NativeOsSupportedOnly",
          nativeOsSupportedTupleAvailable: true,
          browserAvailable: true,
        }),
        emptyRegistry,
      );
      return Effect.gen(function* () {
        expect(visibleNamesFrom(yield* visibleRefs(noBrowser))).not.toContain(
          "browser",
        );
        expect(
          visibleNamesFrom(yield* visibleRefs(disabledShell)),
        ).not.toContain("browser");
        expect(visibleNamesFrom(yield* visibleRefs(enabledBoth))).toContain(
          "browser",
        );
      });
    },
  );
});
