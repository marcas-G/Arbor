import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasConfiguredModel,
  ModelSetupError,
  makeModelSetup,
} from "../src/settings/model-setup.js";
import { deploymentFromEnv } from "../src/settings/runtime-context.js";

const directories: string[] = [];
const configuration = () => {
  const root = mkdtempSync(join(tmpdir(), "arbor-model-setup-"));
  directories.push(root);
  const configPath = join(root, "arbor.config.json");
  const requestRestart = vi.fn();
  return {
    configPath,
    requestRestart,
    service: makeModelSetup({
      configPath,
      configured: false,
      loaded: undefined,
      requestRestart,
    }),
  };
};
afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const input = {
  endpoint: "https://provider.example/v1",
  model: "real-model",
  apiKey: "private-key-for-test",
};

describe("first-run model configuration", () => {
  it("checks the real protocol before saving a durable SecretRef and private credential", async () => {
    const { service, configPath, requestRestart } = configuration();
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ id: "resp_1", output_text: "OK" }), {
          status: 200,
        }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    await service.save(input);
    expect(fetch).toHaveBeenCalledWith(
      `${input.endpoint}/responses`,
      expect.objectContaining({ redirect: "error" }),
    );
    const raw = readFileSync(configPath, "utf8");
    expect(raw).not.toContain(input.apiKey);
    const config = JSON.parse(raw);
    expect(config.runtime).toBeUndefined();
    const secret = join(
      config.provider.secret.root,
      config.provider.secret.ref,
    );
    expect(readFileSync(secret, "utf8")).toBe(input.apiKey);
    expect(statSync(secret).mode & 0o777).toBe(0o600);
    expect(statSync(config.provider.secret.root).mode & 0o777).toBe(0o700);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(
      readFileSync(join(config.provider.secret.root, ".gitignore"), "utf8"),
    ).toBe("*\n");
    expect(service.status()).toEqual({ configured: false, model: null });
    expect(requestRestart).not.toHaveBeenCalled();
    expect(JSON.stringify(service.status())).not.toContain(input.apiKey);
  });

  it("records NativeOsSupportedOnly for a new config only after the launcher has qualified the host", async () => {
    const root = mkdtempSync(join(tmpdir(), "arbor-model-setup-qualified-"));
    directories.push(root);
    const configPath = join(root, "arbor.config.json");
    const service = makeModelSetup({
      configPath,
      configured: false,
      loaded: undefined,
      firstRunProcessExecutionMode: "NativeOsSupportedOnly",
      requestRestart: vi.fn(),
      checkConnection: async () => {},
    });

    await service.save(input);

    expect(JSON.parse(readFileSync(configPath, "utf8")).runtime).toEqual({
      processExecutionMode: {
        version: 1,
        processExecutionMode: "NativeOsSupportedOnly",
      },
    });
  });

  it("does not save or expose upstream secret-bearing errors on failed authentication", async () => {
    const { service, configPath } = configuration();
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(`echo: ${input.apiKey}`, { status: 401 })),
      ),
    );
    let failure: unknown;
    try {
      await service.save(input);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ModelSetupError);
    expect((failure as ModelSetupError).code).toBe("authentication-failed");
    expect(String(failure)).not.toContain(input.apiKey);
    expect(existsSync(configPath)).toBe(false);
  });

  it("rejects insecure remote endpoints, embedded credentials and query strings before sending a key", async () => {
    const { service } = configuration();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const endpoint of [
      "http://remote.example/v1",
      "https://user:pass@provider.example/v1",
      "https://provider.example/v1?key=secret",
    ]) {
      await expect(service.save({ ...input, endpoint })).rejects.toMatchObject({
        code: "invalid-endpoint",
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not let a 200 HTML/error reply masquerade as a working model", async () => {
    const { service, configPath } = configuration();
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: "not a model response" }), {
            status: 200,
          }),
        ),
      ),
    );
    await expect(service.save(input)).rejects.toMatchObject({
      code: "invalid-provider-response",
    });
    expect(existsSync(configPath)).toBe(false);
  });

  it("writes first-run config into ARBOR_DATA_DIR when ARBOR_CONFIG and configPath are omitted", async () => {
    const root = mkdtempSync(join(tmpdir(), "arbor-model-setup-datadir-"));
    directories.push(root);
    vi.stubEnv("ARBOR_CONFIG", "");
    vi.stubEnv("ARBOR_DB", "");
    vi.stubEnv("ARBOR_DATA_DIR", root);

    const service = makeModelSetup({
      configured: false,
      loaded: undefined,
      firstRunProcessExecutionMode: "Disabled",
      requestRestart: vi.fn(),
      checkConnection: async () => {},
    });

    await service.save(input);

    const savedPath = join(root, "config.json");
    expect(existsSync(savedPath)).toBe(true);
    const saved = JSON.parse(readFileSync(savedPath, "utf8"));
    expect(saved.runtime).toBeUndefined();
    expect(saved.provider.executionPolicyOverrides).toEqual({
      connectTimeoutMs: 45_000,
    });
    vi.unstubAllEnvs();
  });

  it("distinguishes upstream 5xx overload from 4xx rejection and 429 rate-limit errors", async () => {
    const { service, configPath } = configuration();
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: "server_is_overloaded" }), {
            status: 503,
          }),
        ),
      ),
    );
    await expect(service.save(input)).rejects.toMatchObject({
      code: "provider-unavailable",
      httpStatus: 503,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response("rate limited", { status: 429 })),
      ),
    );
    await expect(service.save(input)).rejects.toMatchObject({
      code: "provider-rate-limited",
      httpStatus: 429,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("bad model", { status: 404 }))),
    );
    await expect(service.save(input)).rejects.toMatchObject({
      code: "provider-rejected",
      httpStatus: 400,
    });
    expect(existsSync(configPath)).toBe(false);
  });

  it("sends max_output_tokens for OpenAI Responses connection check", async () => {
    const { service } = configuration();
    let capturedBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: { body?: string }) => {
        capturedBody = JSON.parse(init?.body ?? "{}") as Record<
          string,
          unknown
        >;
        return Promise.resolve(
          new Response(JSON.stringify({ id: "resp_2", output_text: "OK" }), {
            status: 200,
          }),
        );
      }),
    );
    await service.save({ ...input, model: "gpt-5-mini" });
    expect(capturedBody?.max_output_tokens).toBe(16);
    expect(capturedBody?.max_tokens).toBeUndefined();
  });

  it("supports anthropic-messages and google-gemini first-run setup through /model-setup", async () => {
    const ant = configuration();
    const antFetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ id: "msg_1", type: "message", content: [] }),
          { status: 200 },
        ),
      ),
    );
    vi.stubGlobal("fetch", antFetch);
    await ant.service.save({
      protocol: "anthropic-messages",
      endpoint: "https://api.anthropic.com",
      model: "claude-sonnet-4-5",
      apiKey: "ant-test-key",
    });
    expect(antFetch).toHaveBeenCalledWith(
      "https://api.anthropic.com/v1/messages",
      expect.objectContaining({ redirect: "error" }),
    );
    const antCfg = JSON.parse(readFileSync(ant.configPath, "utf8"));
    expect(antCfg.provider.protocolFamily).toBe("anthropic-messages");
    expect(antCfg.provider.modelRef).toBe("model-anthropic");

    const gem = configuration();
    const gemFetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ candidates: [{ content: {} }] }), {
          status: 200,
        }),
      ),
    );
    vi.stubGlobal("fetch", gemFetch);
    await gem.service.save({
      protocol: "google-gemini",
      endpoint: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-2.5-pro",
      apiKey: "gem-test-key",
    });
    expect(gemFetch).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
      expect.objectContaining({ redirect: "error" }),
    );
    const gemCfg = JSON.parse(readFileSync(gem.configPath, "utf8"));
    expect(gemCfg.provider.protocolFamily).toBe("gemini-generate-content");
    expect(gemCfg.provider.modelRef).toBe("model-gemini");
  });

  it("omits secretRef on keyless loopback deploymentFromEnv and rejects unsafe schemes or testecho", () => {
    vi.stubEnv("ARBOR_MODEL_BASE_URL", "http://127.0.0.1:11434/v1");
    vi.stubEnv("ARBOR_MODEL_NAME", "qwen2.5-coder");
    vi.stubEnv("ARBOR_MODEL_API_KEY", "");
    const dep = deploymentFromEnv();
    expect(dep).toBeDefined();
    expect(dep?.secretRef).toBeUndefined();

    vi.stubEnv("ARBOR_MODEL_BASE_URL", "file://localhost/etc/passwd");
    expect(deploymentFromEnv()).toBeUndefined();
    expect(hasConfiguredModel(undefined)).toBe(false);

    vi.stubEnv("ARBOR_MODEL_BASE_URL", "http://remote.example.com/v1");
    vi.stubEnv("ARBOR_MODEL_API_KEY", "sk-test");
    expect(hasConfiguredModel(undefined)).toBe(false);
    vi.unstubAllEnvs();

    expect(
      hasConfiguredModel({
        ok: true,
        path: "/tmp/arbor.config.json",
        config: {
          version: 1,
          provider: {
            deploymentId: "dep_1",
            modelRef: "model-testecho",
            endpoint: "http://127.0.0.1:8080/v1",
            wireModelName: "echo",
          },
        } as never,
      }),
    ).toBe(false);
  });
});
