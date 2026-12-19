import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLI_SCRIPT_FILES,
  resolveUserRuntimeContext,
} from "./user-runtime.mjs";

const withTempDir = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-user-runtime-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("single user runtime context resolution", () => {
  it("derives coherent normalized XDG environment variables from --data-dir", () => {
    const context = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: ["start", "--data-dir", "/tmp/arbor-ctx"],
      env: {
        HOME: "/home/alice",
        XDG_DATA_HOME: "/home/alice/.local/share",
        XDG_CONFIG_HOME: "/home/alice/.config",
        XDG_STATE_HOME: "/home/alice/.local/state",
      },
      platform: "linux",
    });

    assert.equal(context.dataDir, "/tmp/arbor-ctx");
    assert.equal(context.databaseFile, "/tmp/arbor-ctx/arbor.db");
    assert.equal(context.xdgDataHome, "/tmp/arbor-ctx");
    assert.equal(context.blobDir, "/tmp/arbor-ctx/blobs");
    assert.equal(
      context.sandboxAuthorityDir,
      "/tmp/arbor-ctx/sandbox-authority",
    );
    assert.equal(context.configFile, "/tmp/arbor-ctx/config.json");
    assert.equal(context.servicesFile, "/tmp/arbor-ctx/services.json");
    assert.equal(context.secretsDir, "/tmp/arbor-ctx/secrets");
    assert.equal(context.stateDir, "/tmp/arbor-ctx/state");
    assert.equal(context.logsDir, "/tmp/arbor-ctx/state/logs");
    assert.deepEqual(context.envBindings, {
      ARBOR_DATA_DIR: "/tmp/arbor-ctx",
      XDG_DATA_HOME: "/tmp/arbor-ctx",
      ARBOR_DB: "/tmp/arbor-ctx/arbor.db",
      ARBOR_BLOB_DIR: "/tmp/arbor-ctx/blobs",
      ARBOR_SANDBOX_AUTHORITY_DIR: "/tmp/arbor-ctx/sandbox-authority",
      ARBOR_CONFIG: "/tmp/arbor-ctx/config.json",
      ARBOR_STATE_DIR: "/tmp/arbor-ctx/state",
    });
  });

  it("derives isolated authority, config, state, and blob paths from ARBOR_DB without falling back to host user defaults", () => {
    const context = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: ["doctor"],
      env: {
        HOME: "/home/alice",
        XDG_DATA_HOME: "/home/alice/.local/share",
        XDG_CONFIG_HOME: "/home/alice/.config",
        ARBOR_DB: "/var/lib/arbor-test/custom.db",
      },
      platform: "linux",
    });

    assert.equal(context.dataDir, "/var/lib/arbor-test");
    assert.equal(context.databaseFile, "/var/lib/arbor-test/custom.db");
    assert.equal(context.xdgDataHome, "/var/lib/arbor-test");
    assert.equal(context.blobDir, "/var/lib/arbor-test/blobs");
    assert.equal(
      context.sandboxAuthorityDir,
      "/var/lib/arbor-test/sandbox-authority",
    );
    assert.equal(context.configFile, "/var/lib/arbor-test/config.json");
    assert.equal(context.stateDir, "/var/lib/arbor-test/state");
    assert.equal(
      context.envBindings.ARBOR_SANDBOX_AUTHORITY_DIR,
      "/var/lib/arbor-test/sandbox-authority",
    );
    assert.equal(
      context.envBindings.ARBOR_CONFIG,
      "/var/lib/arbor-test/config.json",
    );
  });

  it("fails closed with exitCode 5 when ARBOR_DATA_DIR and ARBOR_DB conflict", () => {
    assert.throws(
      () =>
        resolveUserRuntimeContext({
          root: "/repo/arbor",
          argv: ["start"],
          env: {
            HOME: "/home/alice",
            ARBOR_DATA_DIR: "/tmp/dir-a",
            ARBOR_DB: "/tmp/dir-b/arbor.db",
          },
          platform: "linux",
        }),
      (error) =>
        /ARBOR_DATA_DIR.*ARBOR_DB|context/iu.test(error?.message ?? "") &&
        error?.exitCode === 5,
    );
  });

  it("preserves a custom ARBOR_DB filename when it is inside ARBOR_DATA_DIR", () => {
    const context = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: ["start"],
      env: {
        HOME: "/home/alice",
        ARBOR_DATA_DIR: "/tmp/arbor-data",
        ARBOR_DB: "/tmp/arbor-data/custom.db",
      },
      platform: "linux",
    });

    assert.equal(context.databaseFile, "/tmp/arbor-data/custom.db");
    assert.equal(context.dataDir, "/tmp/arbor-data");
    assert.equal(context.blobDir, "/tmp/arbor-data/blobs");
  });

  it("treats :memory: as a non-file database while honoring ARBOR_DATA_DIR", () => {
    const context = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: ["start"],
      env: {
        HOME: "/home/alice",
        ARBOR_DATA_DIR: "/tmp/arbor-memory-data",
        ARBOR_DB: ":memory:",
      },
      platform: "linux",
    });

    assert.equal(context.databaseFile, "/tmp/arbor-memory-data/arbor.db");
    assert.equal(context.dataDir, "/tmp/arbor-memory-data");
  });

  it("lets --data-dir override an inherited ARBOR_DB cleanly", () => {
    const context = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: ["start", "--data-dir=/tmp/override-dir"],
      env: {
        HOME: "/home/alice",
        ARBOR_DB: "/tmp/old-dir/arbor.db",
      },
      platform: "linux",
    });

    assert.equal(context.dataDir, "/tmp/override-dir");
    assert.equal(context.databaseFile, "/tmp/override-dir/arbor.db");
    assert.equal(
      context.sandboxAuthorityDir,
      "/tmp/override-dir/sandbox-authority",
    );
  });

  it("uses normalized lowercase XDG defaults when no explicit database or data directory is set", () => {
    const context = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: ["start"],
      env: {
        HOME: "/home/alice",
        XDG_DATA_HOME: "/xdg/data",
        XDG_CONFIG_HOME: "/xdg/config",
        XDG_STATE_HOME: "/xdg/state",
        XDG_CACHE_HOME: "/xdg/cache",
      },
      platform: "linux",
    });

    assert.equal(context.databaseFile, "/xdg/data/arbor/arbor.db");
    assert.equal(context.dataDir, "/xdg/data/arbor");
    assert.equal(context.xdgDataHome, "/xdg/data");
    assert.equal(context.blobDir, "/xdg/data/arbor/blobs");
    assert.equal(
      context.sandboxAuthorityDir,
      "/xdg/data/arbor/sandbox-authority",
    );
    assert.equal(context.configFile, "/xdg/config/arbor/config.json");
    assert.equal(context.servicesFile, "/xdg/config/arbor/services.json");
    assert.equal(context.secretsDir, "/xdg/config/arbor/secrets");
    assert.equal(context.stateDir, "/xdg/state/arbor");
    assert.equal(context.logsDir, "/xdg/state/arbor/logs");
    assert.equal(context.cacheDir, "/xdg/cache/arbor");
    assert.equal(context.legacyDataDirDetected, false);
  });

  it("falls back to legacy Arbor/data, .blobs, arbor.config.json, and legacy services/secrets when legacy exists and new does not", () => {
    withTempDir((tmp) => {
      const xdgData = join(tmp, "xdg-data");
      const xdgConfig = join(tmp, "xdg-config");
      const legacyDataDir = join(xdgData, "Arbor", "data");
      const legacyAuthDir = join(xdgData, "Arbor", "sandbox-authority");
      const configDir = join(xdgConfig, "arbor");
      mkdirSync(join(legacyDataDir, ".blobs"), { recursive: true });
      mkdirSync(legacyAuthDir, { recursive: true });
      mkdirSync(join(configDir, "arbor.config.json.secrets"), {
        recursive: true,
      });
      writeFileSync(join(legacyDataDir, "arbor.db"), "");
      writeFileSync(join(configDir, "arbor.config.json"), "{}");
      writeFileSync(join(configDir, "arbor.config.json.services.json"), "{}");

      const context = resolveUserRuntimeContext({
        root: "/repo/arbor",
        argv: ["status"],
        env: {
          HOME: tmp,
          XDG_DATA_HOME: xdgData,
          XDG_CONFIG_HOME: xdgConfig,
        },
        platform: "linux",
      });

      assert.equal(context.databaseFile, join(legacyDataDir, "arbor.db"));
      assert.equal(context.dataDir, legacyDataDir);
      assert.equal(context.legacyDataDirDetected, true);
      assert.equal(context.blobDir, join(legacyDataDir, ".blobs"));
      assert.equal(context.sandboxAuthorityDir, legacyAuthDir);
      assert.equal(context.configFile, join(configDir, "arbor.config.json"));
      assert.equal(
        context.servicesFile,
        join(configDir, "arbor.config.json.services.json"),
      );
      assert.equal(
        context.secretsDir,
        join(configDir, "arbor.config.json.secrets"),
      );
    });
  });

  it("honors -c/--config, -C/--cd, --project-root, and ARBOR_STATE_DIR", () => {
    const context = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: [
        "start",
        "--data-dir",
        "/tmp/arbor-proj",
        "-c",
        "./custom-config.json",
        "-C",
        "./app",
      ],
      env: {
        HOME: "/home/alice",
        ARBOR_STATE_DIR: "/var/tmp/arbor-state",
      },
      platform: "linux",
      cwd: "/workspace/monorepo",
    });

    assert.equal(context.projectRoot, "/workspace/monorepo/app");
    assert.equal(context.configFile, "/workspace/monorepo/custom-config.json");
    assert.equal(context.stateDir, "/var/tmp/arbor-state");
    assert.equal(context.envBindings.ARBOR_STATE_DIR, "/var/tmp/arbor-state");
    assert.equal(
      context.envBindings.ARBOR_PROJECT_ROOT,
      "/workspace/monorepo/app",
    );

    const envContext = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: ["start", "--data-dir", "/tmp/arbor-proj"],
      env: { HOME: "/home/alice", ARBOR_PROJECT_ROOT: "../sibling" },
      platform: "linux",
      cwd: "/workspace/monorepo",
    });

    assert.equal(envContext.projectRoot, "/workspace/sibling");
    assert.equal(
      envContext.envBindings.ARBOR_PROJECT_ROOT,
      "/workspace/sibling",
    );
  });

  it("includes the complete transitive static/dynamic import closure of scripts/cli/start-user.mjs in CLI_SCRIPT_FILES", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const entryRel = "scripts/cli/start-user.mjs";
    const visited = new Set();
    const queue = [entryRel];
    const relativeImportRe =
      /(?:from\s+["'](\.[^"']+)["']|import\s*\(\s*["'](\.[^"']+)["']\s*\))/gu;

    while (queue.length > 0) {
      const currentRel = queue.shift();
      if (!currentRel || visited.has(currentRel)) continue;
      visited.add(currentRel);
      const absPath = join(repoRoot, currentRel);
      assert.equal(
        existsSync(absPath),
        true,
        `expected CLI runtime module to exist on disk: ${currentRel}`,
      );
      const source = readFileSync(absPath, "utf8");
      for (const match of source.matchAll(relativeImportRe)) {
        const specifier = match[1] ?? match[2];
        if (!specifier) continue;
        const resolvedRel = relative(
          repoRoot,
          resolve(dirname(absPath), specifier),
        ).replaceAll("\\", "/");
        if (resolvedRel.startsWith("scripts/cli/")) {
          queue.push(resolvedRel);
        }
      }
    }

    const declared = new Set(CLI_SCRIPT_FILES);
    for (const relPath of CLI_SCRIPT_FILES) {
      assert.equal(
        existsSync(join(repoRoot, relPath)),
        true,
        `CLI_SCRIPT_FILES entry does not exist on disk: ${relPath}`,
      );
    }
    const missingFromManifest = [...visited]
      .filter((relPath) => !declared.has(relPath))
      .sort();
    assert.deepEqual(
      missingFromManifest,
      [],
      `CLI_SCRIPT_FILES is missing runtime modules reachable from ${entryRel}: ${missingFromManifest.join(", ")}`,
    );
  });
});
