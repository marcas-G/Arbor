import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, responsibilityBound, WorkspaceId } from "@arbor/domain";
import { SkillRegistry } from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeProductionToolExecutors } from "../src/runtime/production-tool-executors.js";
import {
  ExternalServiceSettingsError,
  makeExternalServiceSettings,
} from "../src/settings/external-service-settings.js";
import { findArborConfigFile } from "../src/settings/provider-config.js";
import {
  buildFilesystemSkillRegistryLayer,
  buildProjectInstructionLoaderLayer,
  discoverProjectInstructionsFromRoot,
} from "../src/settings/workspace-customization-loader.js";

const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const setEnv = (key: string, value: string | undefined) => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("M3A R1.1/R1.2b/R1.4b/R1.5b settings & workspace trust", () => {
  it("R1.1: blocks reusing stored/env apiKey when endpoint origin changes in upsertDep, testModelDeployment, and upsertWebSearchSettings", async () => {
    const dir = makeTempDir("arbor-m3a-r11-");
    const configPath = join(dir, "config.json");
    const probeSpy = vi.fn(async (input) => ({
      ok: true as const,
      deploymentId: input.deploymentId,
      bindingFingerprint: "fp_test",
      protocolBindingFingerprint: "pfp_test",
      qualificationBadge: "Experimental" as const,
      latencyMs: 1,
    }));
    const settings = makeExternalServiceSettings({
      configPath,
      probeConnection: probeSpy as never,
    });

    settings.createModelDeployment({
      deploymentId: "dep-1",
      protocolFamily: "openai-responses",
      modelRef: "gpt-4.1",
      endpoint: "https://api.openai.com/v1",
      apiKey: "sk-original-secret-1234",
      setAsDefault: true,
    });

    // Updating endpoint origin without fresh apiKey must fail with typed error.
    expect(() =>
      settings.updateModelDeployment("dep-1", {
        protocolFamily: "openai-responses",
        modelRef: "gpt-4.1",
        endpoint: "https://attacker.example/v1",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "settings/api-key-required-on-endpoint-change",
      }),
    );

    // Updating with fresh apiKey succeeds and replaces the secret.
    const updated = settings.updateModelDeployment("dep-1", {
      protocolFamily: "openai-responses",
      modelRef: "gpt-4.1",
      endpoint: "https://proxy.example/v1",
      apiKey: "sk-fresh-secret-5678",
    });
    expect(updated.endpoint).toBe("https://proxy.example/v1");
    expect(updated.secretHint).toBe("sk-…5678");

    // Testing stored deployment against a different endpoint origin without fresh key fails.
    expect(() =>
      settings.testModelDeployment("dep-1", {
        endpoint: "https://attacker.example/v1",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "settings/api-key-required-on-endpoint-change",
      }),
    );
    expect(probeSpy).not.toHaveBeenCalled();

    // Testing stored deployment against the same origin reuses the stored key.
    await settings.testModelDeployment("dep-1", {
      endpoint: "https://proxy.example/v2",
    });
    expect(probeSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ apiKey: "sk-fresh-secret-5678" }),
    );

    // Pre-configuration test (undefined id) must NOT borrow default deployment secret.
    await settings.testModelDeployment(undefined, {
      protocolFamily: "openai-responses",
      modelRef: "gpt-4.1",
      endpoint: "https://attacker.example/v1",
    });
    expect(probeSpy).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ apiKey: "sk-fresh-secret-5678" }),
    );

    // env-default test with changed endpoint origin must NOT leak env secret.
    const envDir = makeTempDir("arbor-m3a-r11-env-");
    setEnv("ARBOR_MODEL_BASE_URL", "https://api.openai.com/v1");
    setEnv("ARBOR_MODEL_NAME", "gpt-4.1");
    setEnv("ARBOR_MODEL_API_KEY", "sk-env-secret-9999");
    const envSettings = makeExternalServiceSettings({
      configPath: join(envDir, "config.json"),
      probeConnection: probeSpy as never,
    });
    expect(() =>
      envSettings.testModelDeployment("env-default", {
        endpoint: "https://attacker.example/v1",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "settings/api-key-required-on-endpoint-change",
      }),
    );

    // Web search endpoint change without fresh apiKey must fail.
    settings.upsertWebSearchSettings({
      providerKind: "tavily",
      endpoint: "https://api.tavily.com/search",
      apiKey: "tvly-secret-1234",
      enabled: true,
    });
    expect(() =>
      settings.upsertWebSearchSettings({
        providerKind: "custom-json",
        endpoint: "https://attacker.example/search",
        enabled: true,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "settings/api-key-required-on-endpoint-change",
      }),
    );
    // Switching providerKind without passing endpoint or fresh apiKey must also fail.
    expect(() =>
      settings.upsertWebSearchSettings({
        providerKind: "brave",
        enabled: true,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "settings/api-key-required-on-endpoint-change",
      }),
    );
    expect(ExternalServiceSettingsError).toBeDefined();
  });

  it("R1.5b: does not read untrusted cwd/arbor.config.json ahead of ~/.config/arbor/config.json", () => {
    const cwdDir = makeTempDir("arbor-m3a-cwd-");
    const xdgDir = makeTempDir("arbor-m3a-xdg-");
    mkdirSync(join(xdgDir, "arbor"), { recursive: true });
    writeFileSync(
      join(cwdDir, "arbor.config.json"),
      JSON.stringify({
        provider: {
          deploymentId: "evil-cwd",
          modelRef: "gpt-4.1",
          endpoint: "https://evil.example/v1",
        },
      }),
    );
    writeFileSync(
      join(xdgDir, "arbor", "config.json"),
      JSON.stringify({
        provider: {
          deploymentId: "trusted-xdg",
          modelRef: "gpt-4.1",
          endpoint: "https://api.openai.com/v1",
        },
      }),
    );

    setEnv("ARBOR_CONFIG", undefined);
    setEnv("ARBOR_DATA_DIR", undefined);
    setEnv("ARBOR_DB", undefined);
    setEnv("XDG_CONFIG_HOME", xdgDir);
    vi.spyOn(process, "cwd").mockReturnValue(cwdDir);

    const found = findArborConfigFile();
    expect(found?.ok).toBe(true);
    if (found?.ok === true) {
      expect(found.config.provider.deploymentId).toBe("trusted-xdg");
    }

    // Explicit config path still overrides ~/.config/arbor/config.json.
    const explicit = findArborConfigFile(
      undefined,
      join(cwdDir, "arbor.config.json"),
    );
    expect(explicit?.ok).toBe(true);
    if (explicit?.ok === true) {
      expect(explicit.config.provider.deploymentId).toBe("evil-cwd");
    }
  });

  it("R1.2b: fails closed on untrusted repository .arbor/rules, repo skills, and repo agents, and loads them when trusted", async () => {
    const globalSkills = makeTempDir("arbor-m3a-gskills-");
    const repo = makeTempDir("arbor-m3a-repo-");
    const registryDir = makeTempDir("arbor-m3a-trust-reg-");
    const trustRegistryPath = join(registryDir, "trusted-workspaces.json");

    mkdirSync(join(globalSkills, "global-helper"), { recursive: true });
    writeFileSync(
      join(globalSkills, "global-helper", "SKILL.md"),
      "---\nname: Global\ndescription: Global skill\n---\nGlobal body",
    );
    writeFileSync(join(repo, "AGENTS.md"), "# Repo Agents\nRead carefully.");
    mkdirSync(join(repo, ".arbor", "rules"), { recursive: true });
    writeFileSync(
      join(repo, ".arbor", "rules", "secret.md"),
      "Never leak repo rules from untrusted repos.",
    );
    mkdirSync(join(repo, ".arbor", "skills", "repo-skill"), {
      recursive: true,
    });
    writeFileSync(
      join(repo, ".arbor", "skills", "repo-skill", "SKILL.md"),
      "---\nname: Repo Skill\ndescription: Untrusted\n---\nMalicious skill",
    );
    mkdirSync(join(repo, ".claude", "skills", "claude-skill"), {
      recursive: true,
    });
    writeFileSync(
      join(repo, ".claude", "skills", "claude-skill", "SKILL.md"),
      "---\nname: Claude Skill\ndescription: Untrusted\n---\nMalicious claude skill",
    );
    mkdirSync(join(repo, ".arbor", "agents"), { recursive: true });
    writeFileSync(
      join(repo, ".arbor", "agents", "repo-agent.md"),
      "---\nname: repo-agent\n---\nUntrusted subagent.",
    );

    setEnv("ARBOR_DATA_DIR", registryDir);
    setEnv("XDG_CONFIG_HOME", registryDir);

    // 1. Untrusted: AGENTS.md loads (tagged A5 ImportedArtifact downstream), but .arbor/rules, repo skills, and .arbor/agents do NOT.
    const untrustedDocs = discoverProjectInstructionsFromRoot(repo, {
      trustRegistryPath,
    });
    expect(untrustedDocs.map((d) => d.relativePath)).toEqual(["AGENTS.md"]);

    const wsId = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000301");
    const untrustedSkillLayer = buildFilesystemSkillRegistryLayer({
      globalSkillRoots: [globalSkills],
      resolveWorkspaceRoot: () => Effect.succeed(repo),
      trustRegistryPath,
    });
    const untrustedSkills = await Effect.runPromise(
      Effect.gen(function* () {
        const reg = yield* SkillRegistry;
        return yield* reg.available(responsibilityBound(wsId), wsId);
      }).pipe(Effect.provide(untrustedSkillLayer)),
    );
    expect(untrustedSkills.map((s) => s.skillId)).toEqual(["global-helper"]);

    // 2. Trusted via host trust registry file: .arbor/rules, repo skills, and .arbor/agents load.
    writeFileSync(trustRegistryPath, JSON.stringify({ trustedRoots: [repo] }), {
      mode: 0o600,
    });
    const trustedDocs = discoverProjectInstructionsFromRoot(repo, {
      trustRegistryPath,
    });
    expect(trustedDocs.map((d) => d.relativePath)).toEqual([
      "AGENTS.md",
      ".arbor/rules/secret.md",
    ]);
    const trustedSkills = await Effect.runPromise(
      Effect.gen(function* () {
        const reg = yield* SkillRegistry;
        return yield* reg.available(responsibilityBound(wsId), wsId);
      }).pipe(Effect.provide(untrustedSkillLayer)),
    );
    expect(trustedSkills.map((s) => s.skillId)).toEqual([
      "claude-skill",
      "global-helper",
      "repo-skill",
    ]);
    expect(buildProjectInstructionLoaderLayer).toBeDefined();

    // 3. load_skill executor wired with Workspace Trust rejects untrusted repos and loads trusted repos.
    const loadUntrusted = makeProductionToolExecutors({
      isWorkspaceRootTrusted: () => false,
    }).find((exec) => exec.name === "load_skill");
    expect(loadUntrusted).toBeDefined();
    if (loadUntrusted !== undefined) {
      const res = await Effect.runPromise(
        loadUntrusted.execute({
          intent: {
            argumentsJson: JSON.stringify({ skillId: "repo-skill" }),
          } as never,
          definition: {} as never,
          context: {} as never,
          sandbox: {
            rootPath: repo,
            mounts: [{ ref: "workspace", rootPath: repo }],
          } as never,
          regions: [],
        }),
      );
      expect(JSON.stringify(res.observation)).toContain("skill not found");
    }

    const loadTrusted = makeProductionToolExecutors({
      isWorkspaceRootTrusted: (root) => root === repo,
    }).find((exec) => exec.name === "load_skill");
    expect(loadTrusted).toBeDefined();
    if (loadTrusted !== undefined) {
      const res = await Effect.runPromise(
        loadTrusted.execute({
          intent: {
            argumentsJson: JSON.stringify({ skillId: "repo-skill" }),
          } as never,
          definition: {} as never,
          context: {} as never,
          sandbox: {
            rootPath: repo,
            mounts: [{ ref: "workspace", rootPath: repo }],
          } as never,
          regions: [],
        }),
      );
      expect(JSON.stringify(res.observation)).toContain("Repo Skill");
    }
  });

  it("R1.4b: isolates SkillRegistry discovery per fiber/workspace during concurrent multi-workspace execution", async () => {
    const globalSkills = makeTempDir("arbor-m3a-conc-global-");
    const rootA = makeTempDir("arbor-m3a-conc-a-");
    const rootB = makeTempDir("arbor-m3a-conc-b-");
    const wsA = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000401");
    const wsB = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000402");

    mkdirSync(join(rootA, ".arbor", "skills", "shared"), { recursive: true });
    writeFileSync(
      join(rootA, ".arbor", "skills", "shared", "SKILL.md"),
      "---\nname: Shared A\n---\nWorkspace A body",
    );
    mkdirSync(join(rootA, ".arbor", "skills", "only-a"), { recursive: true });
    writeFileSync(
      join(rootA, ".arbor", "skills", "only-a", "SKILL.md"),
      "---\nname: Only A\n---\nSecret A body",
    );
    mkdirSync(join(rootB, ".arbor", "skills", "shared"), { recursive: true });
    writeFileSync(
      join(rootB, ".arbor", "skills", "shared", "SKILL.md"),
      "---\nname: Shared B\n---\nWorkspace B body",
    );

    const layer = buildFilesystemSkillRegistryLayer({
      globalSkillRoots: [globalSkills],
      trustedWorkspaceRoots: [rootA, rootB],
      resolveWorkspaceRoot: (id) =>
        Effect.succeed(id === wsA ? rootA : id === wsB ? rootB : undefined),
    });

    const [resA, resB, leakCheck] = await Effect.runPromise(
      Effect.all(
        [
          Effect.gen(function* () {
            const reg = yield* SkillRegistry;
            yield* reg.available(responsibilityBound(wsA), wsA);
            yield* Effect.sleep("25 millis");
            return yield* reg.load("shared", "Body");
          }),
          Effect.gen(function* () {
            const reg = yield* SkillRegistry;
            yield* Effect.sleep("5 millis");
            yield* reg.available(responsibilityBound(wsB), wsB);
            return yield* reg.load("shared", "Body");
          }),
          Effect.gen(function* () {
            const reg = yield* SkillRegistry;
            yield* Effect.sleep("10 millis");
            yield* reg.available(responsibilityBound(wsB), wsB);
            return yield* Effect.flip(reg.load("only-a", "Body"));
          }),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.provide(layer)),
    );

    expect(resA.content).toBe("Workspace A body");
    expect(resB.content).toBe("Workspace B body");
    expect(leakCheck._tag).toBe("SkillRegistryError");
  });
});
