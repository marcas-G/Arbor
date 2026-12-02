import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveUserRuntimeContext } from "./user-runtime.mjs";

describe("single user runtime context resolution", () => {
  it("derives all six coherent environment variables from --data-dir", () => {
    const context = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: ["start", "--data-dir", "/tmp/arbor-ctx"],
      env: {
        HOME: "/home/alice",
        XDG_DATA_HOME: "/home/alice/.local/share",
        XDG_CONFIG_HOME: "/home/alice/.config",
      },
      platform: "linux",
    });

    assert.equal(context.dataDir, "/tmp/arbor-ctx");
    assert.equal(context.databaseFile, "/tmp/arbor-ctx/arbor.db");
    assert.equal(context.xdgDataHome, "/tmp/arbor-ctx");
    assert.equal(context.blobDir, "/tmp/arbor-ctx/.blobs");
    assert.equal(
      context.sandboxAuthorityDir,
      "/tmp/arbor-ctx/sandbox-authority",
    );
    assert.equal(context.configFile, "/tmp/arbor-ctx/arbor.config.json");
    assert.deepEqual(context.envBindings, {
      ARBOR_DATA_DIR: "/tmp/arbor-ctx",
      XDG_DATA_HOME: "/tmp/arbor-ctx",
      ARBOR_DB: "/tmp/arbor-ctx/arbor.db",
      ARBOR_BLOB_DIR: "/tmp/arbor-ctx/.blobs",
      ARBOR_SANDBOX_AUTHORITY_DIR: "/tmp/arbor-ctx/sandbox-authority",
      ARBOR_CONFIG: "/tmp/arbor-ctx/arbor.config.json",
    });
  });

  it("derives isolated authority, config, and blob paths from ARBOR_DB without falling back to host user defaults", () => {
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
    assert.equal(context.blobDir, "/var/lib/arbor-test/.blobs");
    assert.equal(
      context.sandboxAuthorityDir,
      "/var/lib/arbor-test/sandbox-authority",
    );
    assert.equal(context.configFile, "/var/lib/arbor-test/arbor.config.json");
    assert.equal(
      context.envBindings.ARBOR_SANDBOX_AUTHORITY_DIR,
      "/var/lib/arbor-test/sandbox-authority",
    );
    assert.equal(
      context.envBindings.ARBOR_CONFIG,
      "/var/lib/arbor-test/arbor.config.json",
    );
  });

  it("fails closed when ARBOR_DATA_DIR and ARBOR_DB conflict", () => {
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
      /ARBOR_DATA_DIR.*ARBOR_DB|context/iu,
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
    assert.equal(context.blobDir, "/tmp/arbor-data/.blobs");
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

  it("uses XDG defaults when no explicit database or data directory is set", () => {
    const context = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: ["start"],
      env: {
        HOME: "/home/alice",
        XDG_DATA_HOME: "/xdg/data",
        XDG_CONFIG_HOME: "/xdg/config",
      },
      platform: "linux",
    });

    assert.equal(context.databaseFile, "/xdg/data/Arbor/data/arbor.db");
    assert.equal(context.dataDir, "/xdg/data/Arbor/data");
    assert.equal(context.xdgDataHome, "/xdg/data");
    assert.equal(
      context.sandboxAuthorityDir,
      "/xdg/data/Arbor/sandbox-authority",
    );
    assert.equal(context.configFile, "/xdg/config/arbor/arbor.config.json");
  });

  it("resolves relative --project-root and ARBOR_PROJECT_ROOT against cwd", () => {
    const cliContext = resolveUserRuntimeContext({
      root: "/repo/arbor",
      argv: [
        "start",
        "--data-dir",
        "/tmp/arbor-proj",
        "--project-root",
        "./app",
      ],
      env: { HOME: "/home/alice" },
      platform: "linux",
      cwd: "/workspace/monorepo",
    });

    assert.equal(cliContext.projectRoot, "/workspace/monorepo/app");
    assert.equal(
      cliContext.envBindings.ARBOR_PROJECT_ROOT,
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
});
