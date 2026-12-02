import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { productionSingleWorkspaceConfig } from "../src/main.js";
import { readSecret } from "../src/settings/external-service-secret-store.js";
import {
  ExternalServiceSettingsError,
  makeExternalServiceSettings,
  writeSecretAtomically,
} from "../src/settings/external-service-settings.js";
import {
  hasConfiguredModel,
  ModelSetupError,
  makeModelSetup,
} from "../src/settings/model-setup.js";
import {
  computeV1DeploymentFingerprints,
  evaluateQualificationBadge,
  loadQualifiedModelsManifest,
  probeV1DeploymentConnection,
  type QualifiedModelsManifest,
  resolveV1DeploymentBinding,
} from "../src/settings/provider-adapters-v1.js";
import {
  findArborConfigFile,
  providerDeploymentOfConfig,
} from "../src/settings/provider-config.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("external service settings, qualification manifest & model setup unlock", () => {
  it("allows post-first-run reconfiguration via model-setup while preserving runtime, deployments, search, and git creds", async () => {
    const root = makeTempDir("arbor-reconfig-");
    const configPath = join(root, "arbor.config.json");
    const settings = makeExternalServiceSettings({
      configPath,
      firstRunProcessExecutionMode: "NativeOsSupportedOnly",
    });
    settings.createModelDeployment({
      deploymentId: "dep-secondary",
      protocolFamily: "anthropic-messages",
      modelRef: "model-anthropic",
      endpoint: "https://api.anthropic.com",
      apiKey: "ant-secret-key-123456",
    });
    settings.upsertWebSearchSettings({
      providerKind: "tavily",
      endpoint: "https://api.tavily.com/search",
      apiKey: "tvly-secret-123456",
      enabled: true,
    });
    settings.upsertGitCredential({
      projectId: "prj_alpha",
      host: "github.com",
      username: "octocat",
      token: "ghp_token_123456",
    });

    const loaded = findArborConfigFileWithPath(configPath);
    const setup = makeModelSetup({
      configPath,
      configured: true,
      loaded,
      requestRestart: vi.fn(),
      checkConnection: async () => {},
    });

    await setup.save({
      endpoint: "https://api.openai.com/v1",
      model: "gpt-4o",
      apiKey: "sk-first-key-123456",
    });
    await setup.save({
      endpoint: "https://api.openai.com/v1",
      model: "gpt-4.1",
      apiKey: "sk-second-key-123456",
    });

    const listed = settings.listModelDeployments();
    expect(listed.configured).toBe(true);
    expect(listed.deployments.length).toBe(3);
    expect(
      listed.deployments.some((d) => d.deploymentId === "dep-secondary"),
    ).toBe(true);
    expect(settings.getWebSearchSettings()?.secretConfigured).toBe(true);
    expect(settings.resolveGitCredential("prj_alpha", "github.com")).toEqual({
      username: "octocat",
      token: "ghp_token_123456",
    });
    const rawConfig = JSON.parse(readFileSync(configPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(rawConfig.runtime).toEqual({
      processExecutionMode: {
        version: 1,
        processExecutionMode: "NativeOsSupportedOnly",
      },
    });
    expect(hasConfiguredModel(findArborConfigFileWithPath(configPath))).toBe(
      true,
    );
  });

  it("retains the saving concurrency mutex in model-setup", async () => {
    const root = makeTempDir("arbor-mutex-");
    const configPath = join(root, "arbor.config.json");
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const setup = makeModelSetup({
      configPath,
      configured: false,
      loaded: undefined,
      requestRestart: vi.fn(),
      checkConnection: () => gate,
    });
    const first = setup.save({
      endpoint: "https://api.openai.com/v1",
      model: "gpt-4o",
      apiKey: "sk-123456",
    });
    await expect(
      setup.save({
        endpoint: "https://api.openai.com/v1",
        model: "gpt-4o",
        apiKey: "sk-123456",
      }),
    ).rejects.toMatchObject({ code: "save-in-progress" });
    release();
    await first;
    expect(ModelSetupError).toBeDefined();
  });

  it("supports multi-deployment CRUD, default switching, legacy normalization, and 0600 atomic key rotation", () => {
    const root = makeTempDir("arbor-multi-dep-");
    const configPath = join(root, "arbor.config.json");
    const onConfiguredChange = vi.fn();
    const onDefaultDeploymentChange = vi.fn();
    const settings = makeExternalServiceSettings({
      configPath,
      onConfiguredChange,
      onDefaultDeploymentChange,
    });

    const d1 = settings.createModelDeployment({
      deploymentId: "dep-1",
      protocolFamily: "openai-responses",
      modelRef: "gpt-4.1",
      endpoint: "https://api.openai.com/v1",
      apiKey: "sk-primary-secret-value-1111",
    });
    expect(d1.isDefault).toBe(true);
    expect(d1.secretConfigured).toBe(true);
    expect(d1.secretHint).toBe("sk-…1111");
    expect(JSON.stringify(d1)).not.toContain("sk-primary-secret-value-1111");
    expect(onConfiguredChange).toHaveBeenCalledWith(true);

    const d2 = settings.createModelDeployment({
      deploymentId: "dep-2",
      protocolFamily: "gemini-generate-content",
      modelRef: "model-gemini",
      endpoint: "https://generativelanguage.googleapis.com/v1beta",
      wireModelName: "gemini-2.5-pro",
      apiKey: "gem-secret-value-2222",
      reasoning: { dialect: "gemini", effort: "high", enabled: true },
    });
    expect(d2.isDefault).toBe(false);

    // Rejects mismatched catalog modelRef
    expect(() =>
      settings.createModelDeployment({
        protocolFamily: "openai-responses",
        modelRef: "model-anthropic",
        endpoint: "https://api.openai.com/v1",
      }),
    ).toThrow(ExternalServiceSettingsError);

    // Atomic in-place key rotation keeps secretRef stable
    const beforeDoc = JSON.parse(readFileSync(configPath, "utf8")) as {
      provider: { secret: { ref: string; root: string } };
    };
    const rotated = settings.updateModelDeployment("dep-1", {
      protocolFamily: "openai-responses",
      modelRef: "gpt-4.1",
      endpoint: "https://api.openai.com/v1",
      apiKey: "sk-rotated-secret-value-9999",
    });
    expect(rotated.secretHint).toBe("sk-…9999");
    const keyPath = join(
      beforeDoc.provider.secret.root,
      beforeDoc.provider.secret.ref,
    );
    expect(readFileSync(keyPath, "utf8")).toBe("sk-rotated-secret-value-9999");
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(statSync(beforeDoc.provider.secret.root).mode & 0o777).toBe(0o700);
    expect(
      readFileSync(join(beforeDoc.provider.secret.root, ".gitignore"), "utf8"),
    ).toBe("*\n");

    // Default switching synchronizes config.provider
    settings.setDefaultModelDeployment("dep-2");
    expect(onDefaultDeploymentChange).toHaveBeenLastCalledWith("dep-2");
    const syncedDoc = JSON.parse(readFileSync(configPath, "utf8")) as {
      provider: {
        deploymentId: string;
        modelRef: string;
        wireModelName?: string;
      };
    };
    expect(syncedDoc.provider.deploymentId).toBe("dep-2");
    const { deployment } = providerDeploymentOfConfig(syncedDoc as never);
    expect(deployment.deploymentId).toBe("dep-2");

    // Deleting default promotes remaining deployment
    const delRes = settings.deleteModelDeployment("dep-2");
    expect(delRes).toEqual({
      deleted: true,
      deploymentId: "dep-2",
      defaultDeploymentId: "dep-1",
    });
    expect(settings.listModelDeployments().deployments.length).toBe(1);

    // Deleting final deployment marks unconfigured
    settings.deleteModelDeployment("dep-1");
    expect(existsSync(keyPath)).toBe(false);
    expect(settings.listModelDeployments()).toEqual({
      configured: false,
      defaultDeploymentId: null,
      deployments: [],
    });
  });

  it("normalizes legacy single-provider arbor.config.json and rejects symlinked secret targets", () => {
    const root = makeTempDir("arbor-legacy-");
    const configPath = join(root, "arbor.config.json");
    const secretRoot = `${configPath}.secrets`;
    writeSecretAtomically(secretRoot, "legacy.key", "sk-legacy-1234567890");
    writeFileSync(
      configPath,
      JSON.stringify({
        runtime: {
          processExecutionMode: {
            version: 1,
            processExecutionMode: "Disabled",
          },
        },
        provider: {
          deploymentId: "legacy-1",
          modelRef: "model-openai",
          endpoint: "https://api.openai.com/v1",
          wireModelName: "gpt-4o",
          secret: { kind: "file", root: secretRoot, ref: "legacy.key" },
        },
      }),
    );
    chmodSync(configPath, 0o600);
    const settings = makeExternalServiceSettings({ configPath });
    const list = settings.listModelDeployments();
    expect(list.configured).toBe(true);
    expect(list.defaultDeploymentId).toBe("legacy-1");
    expect(list.deployments[0]?.protocolFamily).toBe("openai-chat-completions");

    const decoy = join(root, "outside.txt");
    writeFileSync(decoy, "do-not-overwrite");
    symlinkSync(decoy, join(secretRoot, "evil-link.key"));
    expect(() =>
      writeSecretAtomically(secretRoot, "evil-link.key", "secret"),
    ).toThrow(ExternalServiceSettingsError);
  });

  it("manages websearch, per-project git HTTPS credentials, and secret-free disclosure", () => {
    const root = makeTempDir("arbor-ext-services-");
    const configPath = join(root, "arbor.config.json");
    const settings = makeExternalServiceSettings({ configPath });

    expect(settings.getWebSearchSettings()).toBeNull();
    expect(() =>
      settings.upsertWebSearchSettings({
        providerKind: "custom-json",
        enabled: true,
      }),
    ).toThrow(ExternalServiceSettingsError);

    const ws = settings.upsertWebSearchSettings({
      providerKind: "brave",
      endpoint: "https://api.search.brave.com/res/v1/web/search",
      apiKey: "brave-api-key-9999",
      enabled: true,
    });
    expect(ws).toEqual({
      providerKind: "brave",
      endpoint: "https://api.search.brave.com/res/v1/web/search",
      secretConfigured: true,
      enabled: true,
    });
    expect(settings.resolveWebSearchApiKey()).toBe("brave-api-key-9999");

    const git = settings.upsertGitCredential({
      projectId: "prj_123",
      host: "GitHub.COM",
      username: "builder",
      token: "ghp_secret_token_abc",
    });
    expect(git).toEqual({
      projectId: "prj_123",
      host: "github.com",
      username: "builder",
      secretConfigured: true,
    });
    expect(settings.listGitCredentials().length).toBe(1);
    expect(settings.resolveGitCredential("prj_123", "github.com")).toEqual({
      username: "builder",
      token: "ghp_secret_token_abc",
    });

    settings.createModelDeployment({
      deploymentId: "dep-open",
      protocolFamily: "openai-chat-completions",
      modelRef: "model-openai",
      endpoint: "https://api.openai.com/v1",
      apiKey: "sk-provider-secret-xyz",
    });
    const disclosure = settings.getExternalServiceDisclosure();
    expect(disclosure.providers).toEqual([
      {
        deploymentId: "dep-open",
        protocolFamily: "openai-chat-completions",
        endpoint: "https://api.openai.com/v1",
        qualificationBadge: "Experimental",
      },
    ]);
    expect(disclosure.webSearch).toEqual({
      providerKind: "brave",
      endpoint: "https://api.search.brave.com/res/v1/web/search",
      enabled: true,
    });
    expect(disclosure.gitCredentials).toEqual([
      { projectId: "prj_123", host: "github.com", secretConfigured: true },
    ]);
    const serialized = JSON.stringify(disclosure);
    expect(serialized).not.toContain("brave-api-key-9999");
    expect(serialized).not.toContain("ghp_secret_token_abc");
    expect(serialized).not.toContain("sk-provider-secret-xyz");

    expect(
      settings.deleteGitCredential({
        projectId: "prj_123",
        host: "github.com",
      }),
    ).toEqual({
      deleted: true,
      projectId: "prj_123",
      host: "github.com",
    });
    expect(
      settings.resolveGitCredential("prj_123", "github.com"),
    ).toBeUndefined();
  });

  it("verifies honest NOT_RUN default manifest and Verified vs Experimental badge invalidation", () => {
    const manifest = loadQualifiedModelsManifest();
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.releaseTarget).toBe("1.0.0");
    expect(manifest.entries.map((e) => e.protocolFamily).sort()).toEqual([
      "anthropic-messages",
      "gemini-generate-content",
      "openai-chat-completions",
      "openai-responses",
    ]);
    for (const entry of manifest.entries) {
      expect(entry.l3Status).toBe("NOT_RUN");
      const computed = computeV1DeploymentFingerprints({
        deploymentId: entry.deploymentId,
        protocolFamily: entry.protocolFamily,
        modelRef: entry.modelRef,
        wireModelName: entry.wireModelName,
        endpoint: entry.endpoint,
      });
      expect(computed.ok).toBe(true);
      if (computed.ok) {
        expect(entry.bindingFingerprint).toBe(computed.bindingFingerprint);
        expect(entry.protocolBindingFingerprint).toBe(
          computed.protocolBindingFingerprint,
        );
        expect(evaluateQualificationBadge(computed.binding, manifest)).toBe(
          "Experimental",
        );
      }
    }

    // Injected PROVEN manifest promotes matching binding, and invalidates on wireModel/endpoint/reasoning change
    const target = manifest.entries[1];
    expect(target).toBeDefined();
    if (!target) throw new Error("expected manifest entry");
    const provenManifest: QualifiedModelsManifest = {
      ...manifest,
      entries: [
        { ...target, l3Status: "PROVEN", allowCustomDeploymentId: true },
      ],
    };
    const matching = resolveV1DeploymentBinding({
      deploymentId: "user-custom-id",
      protocolFamily: target.protocolFamily,
      modelRef: target.modelRef,
      wireModelName: target.wireModelName,
      endpoint: target.endpoint,
      secretRef: "ref-1" as never,
    });
    expect(matching.ok).toBe(true);
    if (matching.ok) {
      expect(evaluateQualificationBadge(matching.binding, provenManifest)).toBe(
        "Verified",
      );
    }

    for (const mut of [
      { endpoint: "https://proxy.example/v1" },
      { wireModelName: "gpt-4o-mini" },
      { reasoning: { dialect: "openai" as const, effort: "high" as const } },
    ]) {
      const altered = resolveV1DeploymentBinding({
        deploymentId: "user-custom-id",
        protocolFamily: target.protocolFamily,
        modelRef: target.modelRef,
        wireModelName: mut.wireModelName ?? target.wireModelName,
        endpoint: mut.endpoint ?? target.endpoint,
        ...(mut.reasoning ? { reasoning: mut.reasoning } : {}),
        secretRef: "ref-1" as never,
      });
      expect(altered.ok).toBe(true);
      if (altered.ok) {
        expect(
          evaluateQualificationBadge(altered.binding, provenManifest),
        ).toBe("Experimental");
      }
    }
  });

  it("probes all 4 native protocols with tool definitions, redirect=error, and secret redaction", async () => {
    const cases = [
      {
        protocolFamily: "openai-chat-completions" as const,
        modelRef: "model-openai",
        endpoint: "https://api.openai.com/v1",
        expectedUrl: "https://api.openai.com/v1/chat/completions",
        headerCheck: (h: Record<string, string>) =>
          h.authorization === "Bearer sk-probe-test",
        bodyCheck: (b: Record<string, unknown>) => Array.isArray(b.tools),
        okBody: JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
      },
      {
        protocolFamily: "openai-responses" as const,
        modelRef: "gpt-4.1",
        endpoint: "https://api.openai.com/v1",
        expectedUrl: "https://api.openai.com/v1/responses",
        headerCheck: (h: Record<string, string>) =>
          h.authorization === "Bearer sk-probe-test",
        bodyCheck: (b: Record<string, unknown>) =>
          Array.isArray(b.tools) && Array.isArray(b.input),
        okBody:
          'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[]}}\n\n',
        contentType: "text/event-stream",
      },
      {
        protocolFamily: "anthropic-messages" as const,
        modelRef: "model-anthropic",
        endpoint: "https://api.anthropic.com",
        expectedUrl: "https://api.anthropic.com/v1/messages",
        headerCheck: (h: Record<string, string>) =>
          h["x-api-key"] === "sk-probe-test" &&
          h["anthropic-version"] === "2023-06-01",
        bodyCheck: (b: Record<string, unknown>) => Array.isArray(b.tools),
        okBody: JSON.stringify({
          id: "msg_1",
          type: "message",
          content: [{ type: "text", text: "OK" }],
        }),
      },
      {
        protocolFamily: "gemini-generate-content" as const,
        modelRef: "model-gemini",
        wireModelName: "gemini-2.5-pro",
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
        expectedUrl:
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
        headerCheck: (h: Record<string, string>) =>
          h["x-goog-api-key"] === "sk-probe-test",
        bodyCheck: (b: Record<string, unknown>) => Array.isArray(b.tools),
        okBody: JSON.stringify({
          candidates: [{ content: { parts: [{ text: "OK" }] } }],
        }),
      },
    ];

    for (const c of cases) {
      const mockFetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
        expect(url).toBe(c.expectedUrl);
        expect(init?.redirect).toBe("error");
        expect(c.headerCheck(init?.headers as Record<string, string>)).toBe(
          true,
        );
        expect(
          c.bodyCheck(
            JSON.parse(String(init?.body)) as Record<string, unknown>,
          ),
        ).toBe(true);
        return new Response(c.okBody, {
          status: 200,
          headers: c.contentType
            ? { "content-type": c.contentType }
            : { "content-type": "application/json" },
        });
      });

      const res = await probeV1DeploymentConnection({
        deploymentId: "dep-probe",
        protocolFamily: c.protocolFamily,
        modelRef: c.modelRef,
        ...(c.wireModelName ? { wireModelName: c.wireModelName } : {}),
        endpoint: c.endpoint,
        apiKey: "sk-probe-test",
        fetch: mockFetch,
      });
      expect(res.ok).toBe(true);
      expect(res.qualificationBadge).toBe("Experimental");
      expect(res.bindingFingerprint).toMatch(/^p16fp_[0-9a-f]{64}$/u);
    }

    // 401 & HTML 200 fail closed without leaking secrets
    const fail401 = await probeV1DeploymentConnection({
      deploymentId: "dep-fail",
      protocolFamily: "openai-responses",
      modelRef: "gpt-4.1",
      endpoint: "https://api.openai.com/v1",
      apiKey: "sk-secret-do-not-leak",
      fetch: async () =>
        new Response("bad key: sk-secret-do-not-leak", { status: 401 }),
    });
    expect(fail401.ok).toBe(false);
    expect(fail401.problemCode).toBe("auth/unauthenticated");
    expect(JSON.stringify(fail401)).not.toContain("sk-secret-do-not-leak");

    const html200 = await probeV1DeploymentConnection({
      deploymentId: "dep-html",
      protocolFamily: "anthropic-messages",
      modelRef: "model-anthropic",
      endpoint: "https://api.anthropic.com",
      apiKey: "sk-secret-do-not-leak",
      fetch: async () => new Response("<html>Login</html>", { status: 200 }),
    });
    expect(html200.ok).toBe(false);
    expect(html200.problemCode).toBe("provider/connection-failed");
  });

  it("deleting the last deployment leaves startup unconfigured without crashing when no runtime exists, and guards when runtime exists", () => {
    const root = makeTempDir("arbor-del-last-");
    const configPath = join(root, "arbor.config.json");
    const settings = makeExternalServiceSettings({ configPath });

    // Writing websearch/git credentials before any model does not create a broken arbor.config.json
    settings.upsertWebSearchSettings({
      providerKind: "tavily",
      endpoint: "https://api.tavily.com/search",
      apiKey: "tvly-pre-setup-key",
      enabled: true,
    });
    settings.upsertGitCredential({
      projectId: "prj_pre",
      host: "github.com",
      username: "bot",
      token: "ghp_pre_setup_token",
    });
    expect(existsSync(configPath)).toBe(false);
    expect(findArborConfigFileWithPath(configPath)).toBeUndefined();
    expect(productionConfigWithPath(configPath).deployment).toBeUndefined();

    // Create 1 deployment then delete it: arbor.config.json is cleanly unlinked and services remain intact
    settings.createModelDeployment({
      deploymentId: "dep-1",
      protocolFamily: "openai-responses",
      modelRef: "gpt-4.1",
      endpoint: "https://api.openai.com/v1",
      apiKey: "sk-delete-last-1234",
    });
    expect(existsSync(configPath)).toBe(true);
    expect(findArborConfigFileWithPath(configPath)?.ok).toBe(true);

    const del = settings.deleteModelDeployment("dep-1");
    expect(del).toEqual({
      deleted: true,
      deploymentId: "dep-1",
      defaultDeploymentId: null,
    });
    expect(existsSync(configPath)).toBe(false);
    expect(findArborConfigFileWithPath(configPath)).toBeUndefined();
    const startupCfg = productionConfigWithPath(configPath);
    expect(startupCfg.deployment).toBeUndefined();
    expect(settings.resolveWebSearchApiKey()).toBe("tvly-pre-setup-key");
    expect(settings.resolveGitCredential("prj_pre", "github.com")).toEqual({
      username: "bot",
      token: "ghp_pre_setup_token",
    });

    // When runtime configuration is active, deleting the last deployment is rejected cleanly without breaking arbor.config.json
    const rtRoot = makeTempDir("arbor-del-last-rt-");
    const rtConfigPath = join(rtRoot, "arbor.config.json");
    const rtSettings = makeExternalServiceSettings({
      configPath: rtConfigPath,
      firstRunProcessExecutionMode: "NativeOsSupportedOnly",
    });
    rtSettings.createModelDeployment({
      deploymentId: "dep-rt",
      protocolFamily: "openai-responses",
      modelRef: "gpt-4.1",
      endpoint: "https://api.openai.com/v1",
      apiKey: "sk-runtime-guard-1234",
    });
    expect(() => rtSettings.deleteModelDeployment("dep-rt")).toThrowError(
      expect.objectContaining({
        code: "invalid-request",
      }),
    );
    const loadedRt = findArborConfigFileWithPath(rtConfigPath);
    expect(loadedRt?.ok).toBe(true);
    if (loadedRt?.ok === true) {
      expect(
        loadedRt.config.runtime?.processExecutionMode?.processExecutionMode,
      ).toBe("NativeOsSupportedOnly");
    }
    const rtStartup = productionConfigWithPath(rtConfigPath);
    expect(rtStartup.deployment?.deploymentId).toBe("dep-rt");
  });

  it("blocks secret reads with storage-failed when .secrets directory permissions are weakened or symlinked", () => {
    const root = makeTempDir("arbor-secret-dir-perms-");
    const configPath = join(root, "arbor.config.json");
    const settings = makeExternalServiceSettings({ configPath });

    settings.upsertWebSearchSettings({
      providerKind: "brave",
      endpoint: "https://api.search.brave.com/res/v1/web/search",
      apiKey: "brave-secret-key-0001",
      enabled: true,
    });
    settings.upsertGitCredential({
      projectId: "prj_sec",
      host: "github.com",
      username: "ci",
      token: "ghp_secret_token_0002",
    });

    expect(settings.resolveWebSearchApiKey()).toBe("brave-secret-key-0001");
    expect(settings.resolveGitCredential("prj_sec", "github.com")?.token).toBe(
      "ghp_secret_token_0002",
    );
    expect(
      readSecret({
        kind: "file",
        root: settings.secretRoot,
        ref: "websearch.key",
      }),
    ).toBe("brave-secret-key-0001");

    chmodSync(settings.secretRoot, 0o755);
    try {
      expect(() =>
        readSecret({
          kind: "file",
          root: settings.secretRoot,
          ref: "websearch.key",
        }),
      ).toThrowError(expect.objectContaining({ code: "storage-failed" }));
      expect(() => settings.resolveWebSearchApiKey()).toThrowError(
        expect.objectContaining({ code: "storage-failed" }),
      );
      expect(() =>
        settings.resolveGitCredential("prj_sec", "github.com"),
      ).toThrowError(expect.objectContaining({ code: "storage-failed" }));
    } finally {
      chmodSync(settings.secretRoot, 0o700);
    }

    const realDir = join(root, "real-secrets");
    mkdirSync(realDir, { mode: 0o700 });
    writeSecretAtomically(realDir, "s.key", "secret-val");
    const symDir = join(root, "sym-secrets");
    symlinkSync(realDir, symDir);
    expect(() =>
      readSecret({ kind: "file", root: symDir, ref: "s.key" }),
    ).toThrowError(expect.objectContaining({ code: "storage-failed" }));
  });

  it("migrates legacy webSearch and gitCredentials from arbor.config.json to .services.json when creating a deployment", () => {
    const root = makeTempDir("arbor-legacy-services-");
    const configPath = join(root, "arbor.config.json");
    const secretRoot = `${configPath}.secrets`;
    const fRef = (ref: string, val: string) => {
      writeSecretAtomically(secretRoot, ref, val);
      return { kind: "file", root: secretRoot, ref };
    };
    const ws = {
      providerKind: "tavily" as const,
      endpoint: "https://api.tavily.com/search",
      enabled: true,
    };
    const git = {
      projectId: "prj_legacy",
      host: "github.com",
      username: "bot",
    };
    writeFileSync(
      configPath,
      JSON.stringify({
        provider: {
          deploymentId: "dep-legacy",
          protocolFamily: "openai-responses",
          modelRef: "gpt-4.1",
          endpoint: "https://api.openai.com/v1",
          secret: fRef("prov.key", "sk-legacy-prov-123456"),
        },
        webSearch: { ...ws, secret: fRef("ws.key", "tvly-legacy-key-123456") },
        gitCredentials: [
          { ...git, secret: fRef("git.key", "ghp_legacy_tok_123456") },
        ],
      }),
    );
    chmodSync(configPath, 0o600);
    const settings = makeExternalServiceSettings({ configPath });
    expect(existsSync(settings.servicesPath)).toBe(false);
    settings.createModelDeployment({
      deploymentId: "dep-new",
      protocolFamily: "anthropic-messages",
      modelRef: "model-anthropic",
      endpoint: "https://api.anthropic.com",
      apiKey: "ant-new-key-123456",
    });
    expect(existsSync(settings.servicesPath)).toBe(true);
    expect(settings.getWebSearchSettings()).toEqual({
      ...ws,
      secretConfigured: true,
    });
    expect(settings.resolveWebSearchApiKey()).toBe("tvly-legacy-key-123456");
    expect(settings.listGitCredentials()).toEqual([
      { ...git, secretConfigured: true },
    ]);
    expect(settings.resolveGitCredential("prj_legacy", "github.com")).toEqual({
      username: "bot",
      token: "ghp_legacy_tok_123456",
    });
  });
});

function findArborConfigFileWithPath(configPath: string) {
  const prev = process.env.ARBOR_CONFIG;
  process.env.ARBOR_CONFIG = configPath;
  try {
    return findArborConfigFile();
  } finally {
    if (prev === undefined) delete process.env.ARBOR_CONFIG;
    else process.env.ARBOR_CONFIG = prev;
  }
}

function productionConfigWithPath(configPath: string) {
  const prev = process.env.ARBOR_CONFIG;
  process.env.ARBOR_CONFIG = configPath;
  try {
    return productionSingleWorkspaceConfig();
  } finally {
    if (prev === undefined) delete process.env.ARBOR_CONFIG;
    else process.env.ARBOR_CONFIG = prev;
  }
}
