import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODEL_CATALOG } from "@arbor/model-context";
import { secretRef } from "@arbor/ports";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  makeProviderHotReloadController,
  resolveProviderSelection,
} from "../src/composition/provider-and-repos.js";
import { makeExternalServiceSettings } from "../src/settings/external-service-settings.js";
import {
  hasConfiguredModel,
  makeModelSetup,
} from "../src/settings/model-setup.js";
import { findArborConfigFile } from "../src/settings/provider-config.js";
import { PROVIDER_REGISTRY_TABLE } from "../src/settings/provider-registry.table.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  delete process.env.ARBOR_CONFIG;
  delete process.env.ARBOR_MODEL_BASE_URL;
  delete process.env.ARBOR_MODEL_NAME;
  delete process.env.ARBOR_MODEL_API_KEY;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("BE-P0-06, BE-P0-07 & BE-P1-20: native adapters, hot reload, and keyless loopback", () => {
  it("registers all 4 native adapters and catalog families and resolves custom modelRefs", () => {
    expect(PROVIDER_REGISTRY_TABLE.map((a) => a.adapterId)).toEqual([
      "provider-openai",
      "provider-openai-responses",
      "provider-anthropic",
      "provider-gemini",
    ]);

    for (const modelRef of [
      "model-openai",
      "model-openai-responses",
      "model-anthropic",
      "model-gemini",
    ]) {
      expect(
        DEFAULT_MODEL_CATALOG.entries.some((e) => e.modelRef === modelRef),
      ).toBe(true);
    }

    const customDeepseek = resolveProviderSelection(
      {
        databaseFile: ":memory:",
        modelRef: "deepseek-chat",
        providerProtocolFamily: "openai-chat-completions",
        deployment: {
          deploymentId: "dep-deepseek",
          modelRef: "deepseek-chat",
          endpoint: "https://api.deepseek.com",
          wireModelName: "deepseek-chat",
          secretRef: secretRef("DEEPSEEK_API_KEY"),
        },
        requireRealProvider: true,
      },
      {},
    );
    expect(customDeepseek.modelAdapter.adapterId).toBe("provider-openai");
    expect(customDeepseek.deploymentBinding?.deployment.modelRef).toBe(
      "deepseek-chat",
    );

    const customAnthropic = resolveProviderSelection(
      {
        databaseFile: ":memory:",
        modelRef: "claude-sonnet-custom",
        providerProtocolFamily: "anthropic-messages",
        deployment: {
          deploymentId: "dep-claude",
          modelRef: "claude-sonnet-custom",
          endpoint: "https://api.anthropic.com",
          wireModelName: "claude-sonnet-4-20250514",
          secretRef: secretRef("ANTHROPIC_API_KEY"),
        },
        requireRealProvider: true,
      },
      {},
    );
    expect(customAnthropic.modelAdapter.adapterId).toBe("provider-anthropic");
  });

  it("unblocks modelSetup waitUntilConfigured and hot-reloads ProviderPort when settings change", async () => {
    const dir = makeTempDir("arbor-hot-reload-");
    const configPath = join(dir, "arbor.config.json");
    const setup = makeModelSetup({
      loaded: undefined,
      configured: false,
      configPath,
      firstRunProcessExecutionMode: "NativeOsSupportedOnly",
      requestRestart: vi.fn(),
    });
    expect(setup.configured).toBe(false);

    const hotReload = makeProviderHotReloadController();
    expect(hotReload.getProviderPort()).toBeUndefined();

    let unblocked = false;
    const waitPromise = setup.waitUntilConfigured?.().then(() => {
      unblocked = true;
    });

    const settings = makeExternalServiceSettings({
      configPath,
      firstRunProcessExecutionMode: "NativeOsSupportedOnly",
      onConfiguredChange: (configured) => {
        if (configured) hotReload.reloadFromConfigPath(configPath);
        setup.notifyConfiguredChange?.(configured);
      },
      onDeploymentConfigChange: () => {
        hotReload.reloadFromConfigPath(configPath);
      },
    });

    settings.createModelDeployment({
      deploymentId: "dep-local-ollama",
      protocolFamily: "openai-chat-completions",
      modelRef: "llama3.2",
      endpoint: "http://127.0.0.1:11434/v1",
      wireModelName: "llama3.2",
    });

    await waitPromise;
    expect(unblocked).toBe(true);
    expect(setup.configured).toBe(true);
    expect(setup.status()).toEqual({ configured: true, model: "llama3.2" });
    expect(hotReload.getProviderPort()).toBeDefined();
    expect(hotReload.getSecretStorePort()).toBeDefined();
  });

  it("allows keyless loopback local models and surfaces env-configured models in listModelDeployments", () => {
    const dir = makeTempDir("arbor-loopback-");
    const configPath = join(dir, "arbor.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        provider: {
          deploymentId: "dep-ollama",
          protocolFamily: "openai-chat-completions",
          modelRef: "model-openai",
          endpoint: "http://127.0.0.1:11434/v1",
          wireModelName: "llama3.2",
        },
      }),
    );
    process.env.ARBOR_CONFIG = configPath;
    expect(hasConfiguredModel(findArborConfigFile())).toBe(true);

    // Env-configured fallback when config file does not exist
    const emptyConfigPath = join(dir, "missing.config.json");
    process.env.ARBOR_MODEL_BASE_URL = "http://127.0.0.1:11434/v1";
    process.env.ARBOR_MODEL_NAME = "qwen2.5-coder";
    const settings = makeExternalServiceSettings({
      configPath: emptyConfigPath,
    });
    const listed = settings.listModelDeployments();
    expect(listed.configured).toBe(true);
    expect(listed.deployments[0]).toMatchObject({
      deploymentId: "env-default",
      wireModelName: "qwen2.5-coder",
      isDefault: true,
    });
  });
});
