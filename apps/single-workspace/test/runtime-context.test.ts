import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { productionSingleWorkspaceConfig } from "../src/main.js";
import { defaultSandboxAuthorityPaths } from "../src/sandbox/sandbox-authority-default.js";
import {
  defaultArborConfigPath,
  findArborConfigFile,
} from "../src/settings/provider-config.js";
import {
  resolveArborConfigDir,
  resolveDaemonRuntimePaths,
  resolveVerificationRuntimeDirectory,
} from "../src/settings/runtime-context.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("single daemon runtime context resolution", () => {
  it("resolves sandbox authority paths from ARBOR_DB instead of falling back to XDG_DATA_HOME", () => {
    const root = makeTempDir("arbor-ctx-auth-");
    const hostXdg = join(root, "host-xdg");
    const isolatedDir = join(root, "isolated-db");
    vi.stubEnv("ARBOR_SANDBOX_AUTHORITY_DIR", "");
    vi.stubEnv("ARBOR_DATA_DIR", "");
    vi.stubEnv("ARBOR_DB", join(isolatedDir, "arbor.db"));
    vi.stubEnv("XDG_DATA_HOME", hostXdg);

    const paths = defaultSandboxAuthorityPaths();
    expect(paths.protectedRoot).toBe(resolve(isolatedDir, "sandbox-authority"));
  });

  it("prefers ARBOR_SANDBOX_AUTHORITY_DIR, then ARBOR_DATA_DIR, then ARBOR_DB, then XDG_DATA_HOME", () => {
    const root = makeTempDir("arbor-ctx-auth-prec-");
    const explicitAuthority = join(root, "explicit-auth");
    const dataDir = join(root, "data-dir");
    const xdgData = join(root, "xdg-data");

    vi.stubEnv("ARBOR_SANDBOX_AUTHORITY_DIR", explicitAuthority);
    vi.stubEnv("ARBOR_DATA_DIR", dataDir);
    vi.stubEnv("ARBOR_DB", join(root, "other", "arbor.db"));
    vi.stubEnv("XDG_DATA_HOME", xdgData);
    expect(defaultSandboxAuthorityPaths().protectedRoot).toBe(
      resolve(explicitAuthority),
    );

    vi.stubEnv("ARBOR_SANDBOX_AUTHORITY_DIR", "");
    expect(defaultSandboxAuthorityPaths().protectedRoot).toBe(
      resolve(dataDir, "sandbox-authority"),
    );

    vi.stubEnv("ARBOR_DATA_DIR", "");
    vi.stubEnv("ARBOR_DB", "");
    expect(defaultSandboxAuthorityPaths().protectedRoot).toBe(
      resolve(xdgData, "arbor", "sandbox-authority"),
    );

    // Dual-read fallback when legacy Arbor/sandbox-authority exists and new does not
    mkdirSync(join(xdgData, "Arbor", "sandbox-authority"), { recursive: true });
    expect(defaultSandboxAuthorityPaths().protectedRoot).toBe(
      resolve(xdgData, "Arbor", "sandbox-authority"),
    );
  });

  it("prevents findArborConfigFile from borrowing ./arbor.config.json or ~/.config when ARBOR_DB or ARBOR_DATA_DIR is set", () => {
    const root = makeTempDir("arbor-ctx-cfg-");
    const cwdDir = join(root, "cwd");
    const homeDir = join(root, "home");
    const isolatedDir = join(root, "isolated");
    mkdirSync(cwdDir, { recursive: true });
    mkdirSync(join(homeDir, ".config", "arbor"), { recursive: true });
    mkdirSync(isolatedDir, { recursive: true });

    const foreignConfig = JSON.stringify({
      provider: { deploymentId: "foreign", modelRef: "model-openai" },
    });
    writeFileSync(join(cwdDir, "arbor.config.json"), foreignConfig);
    writeFileSync(
      join(homeDir, ".config", "arbor", "arbor.config.json"),
      foreignConfig,
    );

    vi.spyOn(process, "cwd").mockReturnValue(cwdDir);
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("ARBOR_CONFIG", "");
    vi.stubEnv("ARBOR_DATA_DIR", "");
    vi.stubEnv("ARBOR_DB", join(isolatedDir, "arbor.db"));

    expect(findArborConfigFile()).toBeUndefined();
    expect(defaultArborConfigPath()).toBe(resolve(isolatedDir, "config.json"));

    vi.stubEnv("ARBOR_DB", "");
    vi.stubEnv("ARBOR_DATA_DIR", isolatedDir);
    expect(findArborConfigFile()).toBeUndefined();
    expect(defaultArborConfigPath()).toBe(resolve(isolatedDir, "config.json"));
  });

  it("fails closed when ARBOR_DATA_DIR and ARBOR_DB disagree and honors ARBOR_BLOB_DIR", () => {
    const root = makeTempDir("arbor-ctx-daemon-");
    const dirA = join(root, "dir-a");
    const dirB = join(root, "dir-b");
    const customBlobDir = join(root, "blobs");

    vi.stubEnv("ARBOR_DATA_DIR", dirA);
    vi.stubEnv("ARBOR_DB", join(dirB, "arbor.db"));
    expect(() => resolveDaemonRuntimePaths()).toThrow(
      /ARBOR_DATA_DIR.*ARBOR_DB/u,
    );
    expect(() => productionSingleWorkspaceConfig()).toThrow(
      /ARBOR_DATA_DIR.*ARBOR_DB/u,
    );

    vi.stubEnv("ARBOR_DB", "");
    vi.stubEnv("ARBOR_BLOB_DIR", customBlobDir);
    const resolved = resolveDaemonRuntimePaths();
    expect(resolved.databaseFile).toBe(resolve(dirA, "arbor.db"));
    expect(resolved.blobRoot).toBe(resolve(customBlobDir));
    const config = productionSingleWorkspaceConfig();
    expect(config.databaseFile).toBe(resolve(dirA, "arbor.db"));
    expect(config.blobRoot).toBe(resolve(customBlobDir));
  });

  it("resolves verification runtime directory inside user data dir without falling back to /tmp", () => {
    const root = makeTempDir("arbor-ctx-verify-");
    const explicitVerify = join(root, "verify-explicit");
    const dataDir = join(root, "data");
    const dbFile = join(root, "db-parent", "arbor.db");
    const xdgData = join(root, "xdg");

    vi.stubEnv("ARBOR_VERIFICATION_RUNTIME_DIR", explicitVerify);
    vi.stubEnv("ARBOR_DATA_DIR", dataDir);
    vi.stubEnv("XDG_DATA_HOME", xdgData);
    expect(resolveVerificationRuntimeDirectory(dbFile)).toBe(
      resolve(explicitVerify),
    );

    vi.stubEnv("ARBOR_VERIFICATION_RUNTIME_DIR", "");
    expect(resolveVerificationRuntimeDirectory(dbFile)).toBe(
      resolve(dataDir, "verification-runs"),
    );

    vi.stubEnv("ARBOR_DATA_DIR", "");
    expect(resolveVerificationRuntimeDirectory(dbFile)).toBe(
      resolve(root, "db-parent", "verification-runs"),
    );

    expect(resolveVerificationRuntimeDirectory(":memory:")).toBe(
      resolve(xdgData, "arbor", "verification-runs"),
    );
  });

  it("honors XDG_CONFIG_HOME consistently across runtime-context and provider-config", () => {
    const root = makeTempDir("arbor-ctx-xdg-cfg-");
    const cwdDir = join(root, "cwd");
    const homeDir = join(root, "home");
    const xdgConfig = join(root, "xdg-config");
    mkdirSync(cwdDir, { recursive: true });
    mkdirSync(join(homeDir, ".config", "arbor"), { recursive: true });
    mkdirSync(join(xdgConfig, "arbor"), { recursive: true });

    writeFileSync(
      join(xdgConfig, "arbor", "arbor.config.json"),
      JSON.stringify({
        provider: { deploymentId: "xdg-dep", modelRef: "model-openai" },
      }),
    );
    writeFileSync(
      join(homeDir, ".config", "arbor", "arbor.config.json"),
      JSON.stringify({
        provider: { deploymentId: "home-dep", modelRef: "model-openai" },
      }),
    );

    vi.spyOn(process, "cwd").mockReturnValue(cwdDir);
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("XDG_CONFIG_HOME", xdgConfig);
    vi.stubEnv("ARBOR_CONFIG", "");
    vi.stubEnv("ARBOR_DATA_DIR", "");
    vi.stubEnv("ARBOR_DB", "");

    expect(resolveArborConfigDir()).toBe(resolve(xdgConfig, "arbor"));
    expect(defaultArborConfigPath()).toBe(
      resolve(xdgConfig, "arbor", "arbor.config.json"),
    );
    const loaded = findArborConfigFile();
    expect(loaded?.ok).toBe(true);
    if (loaded?.ok) {
      expect(loaded.config.provider.deploymentId).toBe("xdg-dep");
    }
  });

  it("honors overrides.databaseFile and unifies default blobRoot to blobs with .blobs fallback", () => {
    const root = makeTempDir("arbor-ctx-override-db-");
    const overrideDir = join(root, "override-ctx");
    const xdgConfig = join(root, "xdg-config");
    mkdirSync(overrideDir, { recursive: true });
    mkdirSync(join(xdgConfig, "arbor"), { recursive: true });
    writeFileSync(
      join(xdgConfig, "arbor", "arbor.config.json"),
      JSON.stringify({
        provider: { deploymentId: "host-dep", modelRef: "model-openai" },
      }),
    );

    vi.stubEnv("XDG_CONFIG_HOME", xdgConfig);
    vi.stubEnv("ARBOR_CONFIG", "");
    vi.stubEnv("ARBOR_DATA_DIR", "");
    vi.stubEnv("ARBOR_DB", "");
    vi.stubEnv("ARBOR_BLOB_DIR", "");

    const overrideDb = join(overrideDir, "arbor.db");
    const paths = resolveDaemonRuntimePaths(overrideDb);
    expect(paths.databaseFile).toBe(overrideDb);
    expect(paths.dataDir).toBe(resolve(overrideDir));
    expect(paths.blobRoot).toBe(resolve(overrideDir, "blobs"));
    expect(findArborConfigFile(overrideDb)).toBeUndefined();
    expect(defaultArborConfigPath(overrideDb)).toBe(
      resolve(overrideDir, "config.json"),
    );
    const config = productionSingleWorkspaceConfig({
      databaseFile: overrideDb,
    });
    expect(config.databaseFile).toBe(overrideDb);
    expect(config.blobRoot).toBe(resolve(overrideDir, "blobs"));
    expect(config.deployment).toBeUndefined();

    // Legacy .blobs directory is honored when blobs/ does not exist
    mkdirSync(join(overrideDir, ".blobs"), { recursive: true });
    expect(resolveDaemonRuntimePaths(overrideDb).blobRoot).toBe(
      resolve(overrideDir, ".blobs"),
    );
  });
});
