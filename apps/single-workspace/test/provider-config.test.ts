import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStorePort, secretRef, ToolCatalogPort } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, type Layer } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { main } from "../src/main.js";
import {
  type ArborProviderConfigFile,
  bindProcessExecutionModeSnapshot,
  findArborConfigFile,
  processExecutionModeOfConfig,
  providerDeploymentOfConfig,
  resolveProcessExecutionMode,
} from "../src/settings/provider-config.js";

/**
 * Standard arbor.config.json loading (P16 `01` §5 source of truth).
 * Lookup precedence, secret kinds (env/file), and typed validation errors.
 */

const tempDirs: string[] = [];
let schema44Factory: Awaited<
  ReturnType<typeof createCurrentSchemaTestDatabaseFactory>
>;
const withConfig = (content: string): { dir: string; path: string } => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-config-"));
  tempDirs.push(dir);
  const path = join(dir, "arbor.config.json");
  writeFileSync(path, content);
  return { dir, path };
};

type ProductionConfigHasNoTrustedLocalSwitch =
  "testOnlyAllowTrustedLocalProcessExecution" extends keyof import("../src/composition.js").SingleWorkspaceConfig
    ? never
    : true;
const productionConfigHasNoTrustedLocalSwitch: ProductionConfigHasNoTrustedLocalSwitch = true;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

beforeAll(async () => {
  schema44Factory = await createCurrentSchemaTestDatabaseFactory();
}, 120_000);

afterAll(() => schema44Factory?.cleanup(), 120_000);

describe("arbor.config.json — standard provider configuration", () => {
  it("does not inherit a default model when an explicit fresh config location is selected", () => {
    const { dir } = withConfig(
      JSON.stringify({
        provider: { deploymentId: "unrelated", modelRef: "unrelated" },
      }),
    );
    const priorConfig = process.env.ARBOR_CONFIG;
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
    process.env.ARBOR_CONFIG = join(dir, "fresh-install.json");
    try {
      expect(findArborConfigFile()).toBeUndefined();
    } finally {
      cwd.mockRestore();
      if (priorConfig === undefined) delete process.env.ARBOR_CONFIG;
      else process.env.ARBOR_CONFIG = priorConfig;
    }
  });
  it("keeps the config-file process mode authoritative over programmatic overrides", () => {
    const startup = bindProcessExecutionModeSnapshot(
      {
        runtime: {
          processExecutionMode: {
            version: 1,
            processExecutionMode: "Disabled",
          },
        },
      },
      {
        processExecutionMode: "NativeOsSupportedOnly",
      },
    );
    expect(startup.processExecutionMode).toBe("Disabled");
  });

  it.effect(
    "does not let an untyped production override expose TrustedLocal shell",
    () =>
      Effect.gen(function* () {
        expect(productionConfigHasNoTrustedLocalSwitch).toBe(true);
        const database = schema44Factory.create();
        // This test is about the production composition boundary, not the
        // developer's real user configuration. An explicit missing path prevents
        // the test from inheriting ~/.config/arbor/arbor.config.json and turning
        // a valid NativeOsSupportedOnly shell into a false TrustedLocal failure.
        const { dir } = withConfig(
          JSON.stringify({
            provider: { deploymentId: "test-only", modelRef: "test-only" },
          }),
        );
        const priorConfig = process.env.ARBOR_CONFIG;
        process.env.ARBOR_CONFIG = join(dir, "fresh-install.json");
        const forgedConfig = {
          databaseFile: database.databaseFilename,
          processExecutionMode: "Disabled",
          testOnlyAllowTrustedLocalProcessExecution: true,
        } as unknown as import("../src/composition.js").SingleWorkspaceConfig;
        try {
          const visible = yield* Effect.provide(
            Effect.gen(function* () {
              const catalog = yield* ToolCatalogPort;
              return yield* catalog.visibleRefs();
            }),
            main(forgedConfig),
          );
          expect(visible.some((ref) => ref.name === "shell")).toBe(false);
        } finally {
          if (priorConfig === undefined) delete process.env.ARBOR_CONFIG;
          else process.env.ARBOR_CONFIG = priorConfig;
          database.cleanup();
        }
      }),
    120_000,
  );

  it("defaults the closed process mode to Disabled and accepts only its v1 shape", () => {
    expect(processExecutionModeOfConfig(undefined)).toBe("Disabled");
    expect(
      processExecutionModeOfConfig({
        runtime: {
          processExecutionMode: {
            version: 1,
            processExecutionMode: "NativeOsSupportedOnly",
          },
        },
      }),
    ).toBe("NativeOsSupportedOnly");
    expect(
      processExecutionModeOfConfig({
        runtime: {
          processExecutionMode: {
            version: 1,
            processExecutionMode: "Disabled",
          },
        },
      }),
    ).toBe("Disabled");
  });

  it.each([
    {
      runtime: {
        processExecutionMode: {
          version: 2,
          processExecutionMode: "NativeOsSupportedOnly",
        },
      },
    },
    {
      runtime: {
        processExecutionMode: {
          version: 1,
          processExecutionMode: "TrustedLocal",
        },
      },
    },
    {
      runtime: {
        processExecutionMode: {
          version: 1,
          processExecutionMode: "Disabled",
          enabled: true,
        },
      },
    },
    { runtime: { processExecutionMode: "NativeOsSupportedOnly" } },
    { runtime: null },
  ])(
    "fails closed for malformed or contradictory process mode %#",
    (config) => {
      expect(processExecutionModeOfConfig(config)).toBe("Disabled");
    },
  );

  it("a full env-secret config builds the ModelDeployment with SecretRef only", () => {
    const { path } = withConfig(
      JSON.stringify({
        provider: {
          deploymentId: "dep-env",
          modelRef: "model-openai",
          endpoint: "https://api.deepseek.com/v1",
          wireModelName: "deepseek-chat",
          reasoning: { dialect: "deepseek", effort: "high" },
          secret: { kind: "env", ref: "ARBOR_MODEL_API_KEY" },
          executionPolicyOverrides: { connectTimeoutMs: 10_000 },
        },
      }),
    );
    const priorConfig = process.env.ARBOR_CONFIG;
    process.env.ARBOR_CONFIG = path;
    try {
      const found = findArborConfigFile();
      expect(found?.ok).toBe(true);
      if (found?.ok !== true) return;
      const { deployment, secretStore } = providerDeploymentOfConfig(
        found.config,
      );
      expect(deployment.deploymentId).toBe("dep-env");
      expect(deployment.modelRef).toBe("model-openai");
      expect(deployment.endpoint).toBe("https://api.deepseek.com/v1");
      expect(deployment.wireModelName).toBe("deepseek-chat");
      expect(deployment.reasoning).toEqual({
        dialect: "deepseek",
        effort: "high",
      });
      expect(deployment.secretRef).toBe("ARBOR_MODEL_API_KEY");
      expect(deployment.executionPolicyOverrides).toEqual({
        connectTimeoutMs: 10_000,
      });
      // No raw credential ever crosses the config boundary.
      expect(JSON.stringify(deployment)).not.toMatch(/sk-/);
      expect(secretStore._tag).toBe("Env");
    } finally {
      if (priorConfig === undefined) {
        delete process.env.ARBOR_CONFIG;
      } else {
        process.env.ARBOR_CONFIG = priorConfig;
      }
    }
  });

  it("a file-secret config selects the File secret store with its root", () => {
    const { dir } = withConfig("{}");
    const config = {
      provider: {
        deploymentId: "dep-file",
        modelRef: "model-openai",
        endpoint: "http://10.0.0.5:8011/v1",
        wireModelName: "qwen3-8b",
        secret: { kind: "file", ref: "keys/deepseek.key", root: dir },
      },
    } as unknown as ArborProviderConfigFile;
    const { deployment, secretStore } = providerDeploymentOfConfig(config);
    expect(deployment.secretRef).toBe("keys/deepseek.key");
    expect(secretStore).toEqual({ _tag: "File", root: dir });
  });

  it("an inline key builds a sentinel SecretRef + process-local store; the value never enters the deployment", () => {
    const config = {
      provider: {
        deploymentId: "dep-inline",
        modelRef: "model-openai",
        endpoint: "https://api.deepseek.com/v1",
        wireModelName: "deepseek-chat",
        secret: { kind: "inline", value: "sk-test-inline-123" },
      },
    } as unknown as ArborProviderConfigFile;
    const { deployment, secretStore } = providerDeploymentOfConfig(config);
    expect(deployment.secretRef).toBe("arbor:inline-secret");
    expect(JSON.stringify(deployment)).not.toContain("sk-test-inline-123");
    expect(secretStore).toEqual({
      _tag: "Inline",
      material: "sk-test-inline-123",
    });
  });

  it.effect(
    "the inline secret store rejects every ref except its sentinel",
    () =>
      Effect.gen(function* () {
        const database = schema44Factory.create();
        const app = buildSingleWorkspaceLayer({
          databaseFile: database.databaseFilename,
          secretRef: secretRef("arbor:inline-secret"),
          secretStore: {
            _tag: "Inline",
            material: "sk-test-inline-123",
          },
        }) as unknown as Layer.Layer<SecretStorePort>;
        try {
          const failure = yield* Effect.provide(
            Effect.gen(function* () {
              const secrets = yield* SecretStorePort;
              return yield* Effect.flip(
                secrets.resolve(secretRef("another-provider-secret")),
              );
            }),
            app,
          );

          expect(failure).toEqual({
            _tag: "SecretNotFound",
            secretRef: "another-provider-secret",
          });
        } finally {
          database.cleanup();
        }
      }),
    120_000,
  );

  it("missing required fields produce a typed validation error", () => {
    const { path } = withConfig(
      JSON.stringify({ provider: { modelRef: "model-openai" } }),
    );
    const priorConfig = process.env.ARBOR_CONFIG;
    process.env.ARBOR_CONFIG = path;
    try {
      const found = findArborConfigFile();
      expect(found?.ok).toBe(false);
      if (found?.ok !== false) return;
      expect(found.error._tag).toBe("ProviderConfigInvalid");
      expect(found.error.reason).toContain("deploymentId");
    } finally {
      if (priorConfig === undefined) {
        delete process.env.ARBOR_CONFIG;
      } else {
        process.env.ARBOR_CONFIG = priorConfig;
      }
    }
  });

  it("invalid JSON never echoes nearby secret material in diagnostics", () => {
    const { path } = withConfig(
      '{"provider":{"secret":{"kind":"inline","value":"sk-sensitive-value"}',
    );
    const priorConfig = process.env.ARBOR_CONFIG;
    process.env.ARBOR_CONFIG = path;
    try {
      const found = findArborConfigFile();
      expect(found?.ok).toBe(false);
      if (found?.ok !== false) return;
      expect(found.error).toMatchObject({
        _tag: "ProviderConfigInvalid",
        reason: "JSON parse failed",
      });
      expect(JSON.stringify(found.error)).not.toContain("sk-sensitive-value");
    } finally {
      if (priorConfig === undefined) {
        delete process.env.ARBOR_CONFIG;
      } else {
        process.env.ARBOR_CONFIG = priorConfig;
      }
    }
  });

  it("malformed JSON produces a typed parse error, never a silent fallback", () => {
    const { path } = withConfig("{ not json");
    const priorConfig = process.env.ARBOR_CONFIG;
    process.env.ARBOR_CONFIG = path;
    try {
      const found = findArborConfigFile();
      expect(found?.ok).toBe(false);
    } finally {
      if (priorConfig === undefined) {
        delete process.env.ARBOR_CONFIG;
      } else {
        process.env.ARBOR_CONFIG = priorConfig;
      }
    }
  });

  it("an unauthentic endpoint may omit the secret entirely (authMode None exempt)", () => {
    const config = {
      provider: {
        deploymentId: "dep-llamacpp",
        modelRef: "model-openai",
        endpoint: "http://127.0.0.1:8011/v1",
        wireModelName: "qwen3-8b-q2k",
      },
    } as unknown as ArborProviderConfigFile;
    const { deployment, secretStore } = providerDeploymentOfConfig(config);
    expect(deployment.secretRef).toBeUndefined();
    expect(secretStore._tag).toBe("Env");
  });

  it("unlocks NativeOsSupportedOnly dynamically when qualified unless overrideMode is Disabled", () => {
    expect(
      resolveProcessExecutionMode({
        config: undefined,
        linuxWorkspaceWriteEnabledQualified: true,
      }),
    ).toBe("NativeOsSupportedOnly");

    expect(
      resolveProcessExecutionMode({
        config: {
          runtime: {
            processExecutionMode: {
              version: 1,
              processExecutionMode: "Disabled",
            },
          },
          provider: { deploymentId: "dep", modelRef: "model-openai" },
        },
        linuxWorkspaceWriteEnabledQualified: true,
      }),
    ).toBe("NativeOsSupportedOnly");

    expect(
      resolveProcessExecutionMode({
        config: {
          runtime: { overrideMode: "Disabled" },
          provider: { deploymentId: "dep", modelRef: "model-openai" },
        },
        linuxWorkspaceWriteEnabledQualified: true,
      }),
    ).toBe("Disabled");

    expect(
      resolveProcessExecutionMode({
        config: {
          runtime: null,
          provider: { deploymentId: "dep", modelRef: "model-openai" },
        },
        linuxWorkspaceWriteEnabledQualified: true,
      }),
    ).toBe("Disabled");

    expect(
      resolveProcessExecutionMode({
        config: {
          runtime: {
            processExecutionMode: {
              version: 1,
              processExecutionMode: "NativeOsSupportedOnly",
            },
          },
          provider: { deploymentId: "dep", modelRef: "model-openai" },
        },
        linuxWorkspaceWriteEnabledQualified: false,
      }),
    ).toBe("Disabled");
  });
});
