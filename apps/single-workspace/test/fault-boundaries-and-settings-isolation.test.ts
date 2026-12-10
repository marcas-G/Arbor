import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeWireModelNameResolver } from "../src/composition/runtime-model-options.js";
import { makeExpireExecutableApprovals } from "../src/production/daemon-sweeps.js";
import { makeProductionWebSearchPort } from "../src/runtime/production-tool-executors.js";
import {
  ExternalServiceSettingsError,
  makeExternalServiceSettings,
  writeSecretAtomically,
} from "../src/settings/external-service-settings.js";

describe("fault boundaries and external service settings isolation", () => {
  const dirs: string[] = [];
  const makeTempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("isolates webSearch/gitCredentials from inactive legacy deployments and allows deleting legacy deployments while failing closed on upsert/activate", async () => {
    const root = makeTempDir("arbor-legacy-isolation-");
    const configPath = join(root, "arbor.config.json");
    const settings = makeExternalServiceSettings({ configPath });
    const servicesPath = settings.servicesPath;
    const secretRoot = settings.secretRoot;
    writeSecretAtomically(secretRoot, "valid.key", "sk-valid-1234567890");
    writeSecretAtomically(secretRoot, "legacy.key", "sk-legacy-1234567890");
    writeSecretAtomically(secretRoot, "ws.key", "tvly-isolated-key-123456");
    writeSecretAtomically(secretRoot, "git.key", "ghp_isolated_tok_123456");

    writeFileSync(
      configPath,
      JSON.stringify({
        defaultDeploymentId: "dep-valid",
        deployments: [
          {
            deploymentId: "dep-valid",
            protocolFamily: "openai-responses",
            modelRef: "model-openai-responses",
            wireModelName: "gpt-4.1",
            endpoint: "https://api.openai.com/v1",
            secret: { kind: "file", root: secretRoot, ref: "valid.key" },
          },
          {
            deploymentId: "dep-legacy",
            protocolFamily: "openai-chat-completions",
            modelRef: "model-openai",
            endpoint: "https://api.openai.com/v1",
            secret: { kind: "file", root: secretRoot, ref: "legacy.key" },
          },
        ],
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      servicesPath,
      JSON.stringify({
        webSearch: {
          providerKind: "tavily",
          enabled: true,
          secret: { kind: "file", root: secretRoot, ref: "ws.key" },
        },
        gitCredentials: [
          {
            projectId: "prj_iso",
            host: "github.com",
            username: "bot",
            secret: { kind: "file", root: secretRoot, ref: "git.key" },
          },
        ],
      }),
      { mode: 0o600 },
    );

    // Decoupled readers succeed without touching or failing on deployments.
    expect(settings.getWebSearchSettings()).toEqual({
      providerKind: "tavily",
      secretConfigured: true,
      enabled: true,
    });
    expect(settings.listGitCredentials()).toEqual([
      {
        projectId: "prj_iso",
        host: "github.com",
        username: "bot",
        secretConfigured: true,
      },
    ]);

    // Inactive legacy deployment does not break listModelDeployments or disclosure.
    const listed = settings.listModelDeployments();
    expect(listed.defaultDeploymentId).toBe("dep-valid");
    expect(listed.deployments.map((d) => d.deploymentId)).toEqual([
      "dep-valid",
    ]);
    expect(
      settings
        .getExternalServiceDisclosure()
        .providers.map((p) => p.deploymentId),
    ).toEqual(["dep-valid"]);

    // Activating the legacy deployment fails closed.
    expect(() => settings.setDefaultModelDeployment("dep-legacy")).toThrow(
      ExternalServiceSettingsError,
    );

    // Deleting the legacy deployment succeeds and cleans it from arbor.config.json.
    expect(settings.deleteModelDeployment("dep-legacy")).toEqual({
      deleted: true,
      deploymentId: "dep-legacy",
      defaultDeploymentId: "dep-valid",
    });
    const savedConfig = JSON.parse(readFileSync(configPath, "utf8")) as {
      deployments: Array<{ deploymentId: string }>;
    };
    expect(savedConfig.deployments.map((d) => d.deploymentId)).toEqual([
      "dep-valid",
    ]);
    expect(existsSync(join(secretRoot, "legacy.key"))).toBe(false);

    // Creating a new deployment with openai-chat-completions still fails closed.
    try {
      settings.createModelDeployment({
        deploymentId: "dep-bad",
        protocolFamily: "openai-chat-completions" as never,
        modelRef: "model-openai",
        endpoint: "https://api.openai.com/v1",
        apiKey: "sk-bad-1234567890",
      });
      expect.unreachable("should fail closed on legacy protocolFamily");
    } catch (err) {
      expect(err).toBeInstanceOf(ExternalServiceSettingsError);
      expect((err as ExternalServiceSettingsError).code).toBe(
        "invalid-request",
      );
    }

    // makeWireModelNameResolver resolves from arbor.config.json and degrades on error.
    const resolveWire = makeWireModelNameResolver({
      config: { databaseFile: ":memory:", explicitConfigPath: configPath },
      hostConfigDir: root,
      deploymentBinding: undefined,
    });
    expect(resolveWire("model-openai-responses")).toBe("gpt-4.1");

    const brokenConfigPath = join(root, "broken.json");
    writeFileSync(brokenConfigPath, "{not-json", { mode: 0o600 });
    const resolveBroken = makeWireModelNameResolver({
      config: {
        databaseFile: ":memory:",
        explicitConfigPath: brokenConfigPath,
      },
      hostConfigDir: root,
      deploymentBinding: undefined,
    });
    expect(resolveBroken("model-openai-responses")).toBeUndefined();

    // makeProductionWebSearchPort maps settings errors to typed WebSearchRequestFailed instead of Defect.
    const throwingWebSearch = makeProductionWebSearchPort({
      settings: {
        getWebSearchSettings: () => {
          throw new Error("corrupt services.json");
        },
        resolveWebSearchApiKey: () => undefined,
      },
    });
    const searchFailure = await Effect.runPromise(
      Effect.flip(throwingWebSearch.search({ query: "arbor", maxResults: 3 })),
    );
    expect(searchFailure._tag).toBe("WebSearchRequestFailed");
  });

  it("makeExpireExecutableApprovals ignores transient LockTimeoutError instead of dying", async () => {
    const expire = makeExpireExecutableApprovals({
      config: { principal: "system:daemon" as never } as never,
      clock: { now: () => Effect.succeed("2026-12-10T00:00:00.000Z") },
      tx: {
        transact: () =>
          Effect.fail({
            _tag: "TransactionOperationalFailure",
            cause: { _tag: "LockTimeoutError", message: "SQLITE_BUSY" },
          }) as never,
      },
      executableApprovals: {
        expireDue: () => Effect.succeed([]),
      } as never,
    });
    await expect(Effect.runPromise(expire)).resolves.toBeUndefined();
  });
});
