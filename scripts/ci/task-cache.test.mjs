import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CACHE_SCHEMA_VERSION,
  checkWebHit,
  computePackageHashes,
  discoverWorkspacePackages,
  restoreTaskCache,
  saveTaskCache,
  targetKeyForPackage,
} from "./task-cache.mjs";

const scriptPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "task-cache.mjs",
);
const realRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function createTsPackage(repoRoot, relDir, name, deps = [], srcContent = null) {
  const dir = join(repoRoot, relDir);
  const depMap = Object.fromEntries(deps.map((dep) => [dep, "workspace:*"]));
  writeText(
    join(dir, "package.json"),
    `${JSON.stringify({ name, version: "0.0.0", dependencies: depMap }, null, 2)}\n`,
  );
  writeText(
    join(dir, "tsconfig.json"),
    `${JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { composite: true, rootDir: "src", outDir: "dist", tsBuildInfoFile: "dist/.tsbuildinfo" }, include: ["src"] }, null, 2)}\n`,
  );
  writeText(
    join(dir, "src/index.ts"),
    srcContent ?? `export const pkg = ${JSON.stringify(name)};\n`,
  );
}

function writeFakeTsDist(repoRoot, relDir, marker) {
  const distDir = join(repoRoot, relDir, "dist");
  writeText(
    join(distDir, "index.js"),
    `export const built = ${JSON.stringify(marker)};\n`,
  );
  writeText(
    join(distDir, "index.d.ts"),
    "export declare const built: string;\n",
  );
  writeText(
    join(distDir, ".tsbuildinfo"),
    `${JSON.stringify({ version: "7.0.2", marker })}\n`,
  );
}

function createWebPackage(repoRoot) {
  const dir = join(repoRoot, "apps/web");
  writeText(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "@arbor/web", version: "0.0.0", dependencies: { "@arbor/api-contracts": "workspace:*" } }, null, 2)}\n`,
  );
  writeText(
    join(dir, "tsconfig.json"),
    '{"compilerOptions":{"noEmit":true}}\n',
  );
  writeText(
    join(dir, "index.html"),
    "<!doctype html><html><body></body></html>\n",
  );
  writeText(join(dir, "vite.config.ts"), "export default {};\n");
  writeText(join(dir, "components.json"), '{"style":"default"}\n');
  writeText(join(dir, "src/main.tsx"), "export const app = 'arbor-web';\n");
}

function writeFakeWebDist(repoRoot, marker) {
  const distDir = join(repoRoot, "apps/web/dist");
  writeText(join(distDir, "index.html"), `<html><!-- ${marker} --></html>\n`);
  writeText(
    join(distDir, "assets/app.js"),
    `console.log(${JSON.stringify(marker)});\n`,
  );
}

function createRootConfigs(repoRoot) {
  writeText(join(repoRoot, "tsconfig.json"), '{"files":[],"references":[]}\n');
  writeText(
    join(repoRoot, "tsconfig.base.json"),
    '{"compilerOptions":{"strict":true}}\n',
  );
  writeText(join(repoRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
}

function createFull28Workspace() {
  const repoRoot = makeTempDir("arbor-tc-repo-");
  createRootConfigs(repoRoot);
  const tsSpecs = [
    ["packages/domain", "@arbor/domain", []],
    ["packages/ports", "@arbor/ports", ["@arbor/domain"]],
    ["packages/api-contracts", "@arbor/api-contracts", ["@arbor/domain"]],
    [
      "packages/application",
      "@arbor/application",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "packages/model-context",
      "@arbor/model-context",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "packages/agent-runtime",
      "@arbor/agent-runtime",
      ["@arbor/domain", "@arbor/ports", "@arbor/application"],
    ],
    [
      "packages/execution-runtime",
      "@arbor/execution-runtime",
      ["@arbor/domain", "@arbor/ports", "@arbor/agent-runtime"],
    ],
    ["packages/provider-runtime", "@arbor/provider-runtime", ["@arbor/ports"]],
    [
      "packages/tool-runtime",
      "@arbor/tool-runtime",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "packages/projection-runtime",
      "@arbor/projection-runtime",
      ["@arbor/domain", "@arbor/ports"],
    ],
    ["packages/testkit", "@arbor/testkit", ["@arbor/domain", "@arbor/ports"]],
    [
      "adapters/blob-local",
      "@arbor/blob-local",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/environment-resolver-local",
      "@arbor/environment-resolver-local",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/persistence-sqlite",
      "@arbor/persistence-sqlite",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/provider-anthropic",
      "@arbor/provider-anthropic",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/provider-fake",
      "@arbor/provider-fake",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/provider-gemini",
      "@arbor/provider-gemini",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/provider-openai",
      "@arbor/provider-openai",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/provider-openai-responses",
      "@arbor/provider-openai-responses",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/provider-testecho",
      "@arbor/provider-testecho",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/sandbox-local",
      "@arbor/sandbox-local",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/sandbox-native-posix",
      "@arbor/sandbox-native-posix",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/sandbox-windows",
      "@arbor/sandbox-windows",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/secret-env",
      "@arbor/secret-env",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/secret-file",
      "@arbor/secret-file",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "adapters/worker-local",
      "@arbor/worker-local",
      ["@arbor/domain", "@arbor/ports"],
    ],
    [
      "apps/single-workspace",
      "@arbor/single-workspace",
      [
        "@arbor/domain",
        "@arbor/ports",
        "@arbor/application",
        "@arbor/api-contracts",
      ],
    ],
  ];
  for (const [relDir, name, deps] of tsSpecs) {
    createTsPackage(repoRoot, relDir, name, deps);
    writeFakeTsDist(repoRoot, relDir, `${name}-v1`);
  }
  createWebPackage(repoRoot);
  writeFakeWebDist(repoRoot, "web-v1");
  return { repoRoot, tsSpecs };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("task-cache", () => {
  it("1. cold miss -> save -> warm restore hit reproduces dist/ and dist/.tsbuildinfo identically", () => {
    const repoRoot = makeTempDir("arbor-tc-cold-");
    const cacheDir = makeTempDir("arbor-tc-store-");
    createRootConfigs(repoRoot);
    createTsPackage(repoRoot, "packages/domain", "@arbor/domain", []);
    createTsPackage(repoRoot, "packages/ports", "@arbor/ports", [
      "@arbor/domain",
    ]);

    const cold = restoreTaskCache({ repoRoot, cacheDir, scope: "ts" });
    assert.equal(cold.hits, 0);
    assert.equal(cold.misses, 2);
    assert.equal(cold.restoredCount, 0);
    assert.equal(cold.webHit, false);

    writeFakeTsDist(repoRoot, "packages/domain", "domain-build-1");
    writeFakeTsDist(repoRoot, "packages/ports", "ports-build-1");
    const expectedJs = readFileSync(
      join(repoRoot, "packages/domain/dist/index.js"),
      "utf8",
    );
    const expectedInfo = readFileSync(
      join(repoRoot, "packages/domain/dist/.tsbuildinfo"),
      "utf8",
    );

    const saved = saveTaskCache({ repoRoot, cacheDir, scope: "ts" });
    assert.equal(saved.savedCount, 2);
    assert.equal(saved.skippedCount, 0);

    rmSync(join(repoRoot, "packages/domain/dist"), {
      recursive: true,
      force: true,
    });
    rmSync(join(repoRoot, "packages/ports/dist"), {
      recursive: true,
      force: true,
    });

    const warm = restoreTaskCache({ repoRoot, cacheDir, scope: "ts" });
    assert.equal(warm.hits, 2);
    assert.equal(warm.misses, 0);
    assert.equal(warm.restoredCount, 2);
    assert.equal(
      readFileSync(join(repoRoot, "packages/domain/dist/index.js"), "utf8"),
      expectedJs,
    );
    assert.equal(
      readFileSync(join(repoRoot, "packages/domain/dist/.tsbuildinfo"), "utf8"),
      expectedInfo,
    );
  });

  it("2. editing a single leaf package invalidates only that package while other 26 TS packages remain hits", () => {
    const { repoRoot, tsSpecs } = createFull28Workspace();
    const cacheDir = makeTempDir("arbor-tc-leaf-");

    const saved = saveTaskCache({ repoRoot, cacheDir, scope: "ts" });
    assert.equal(saved.total, 27);
    assert.equal(saved.savedCount, 27);

    // Wipe all dist/ dirs and edit only leaf package `@arbor/single-workspace`.
    for (const [relDir] of tsSpecs) {
      rmSync(join(repoRoot, relDir, "dist"), { recursive: true, force: true });
    }
    writeText(
      join(repoRoot, "apps/single-workspace/src/index.ts"),
      "export const pkg = '@arbor/single-workspace-edited';\n",
    );

    const restored = restoreTaskCache({ repoRoot, cacheDir, scope: "ts" });
    assert.equal(restored.total, 27);
    assert.equal(restored.hits, 26);
    assert.equal(restored.misses, 1);
    assert.deepEqual(restored.missPackages, ["@arbor/single-workspace"]);
  });

  it("3. editing core package @arbor/domain invalidates it and transitive dependents while independent packages stay hits", () => {
    const repoRoot = makeTempDir("arbor-tc-dag-");
    const cacheDir = makeTempDir("arbor-tc-dag-store-");
    createRootConfigs(repoRoot);
    createTsPackage(repoRoot, "packages/domain", "@arbor/domain", []);
    createTsPackage(repoRoot, "packages/ports", "@arbor/ports", [
      "@arbor/domain",
    ]);
    createTsPackage(repoRoot, "packages/application", "@arbor/application", [
      "@arbor/ports",
    ]);
    createTsPackage(
      repoRoot,
      "packages/standalone-a",
      "@arbor/standalone-a",
      [],
    );
    createTsPackage(repoRoot, "packages/standalone-b", "@arbor/standalone-b", [
      "@arbor/standalone-a",
    ]);

    for (const rel of [
      "packages/domain",
      "packages/ports",
      "packages/application",
      "packages/standalone-a",
      "packages/standalone-b",
    ]) {
      writeFakeTsDist(repoRoot, rel, `${rel}-v1`);
    }
    assert.equal(
      saveTaskCache({ repoRoot, cacheDir, scope: "ts" }).savedCount,
      5,
    );

    for (const rel of [
      "packages/domain",
      "packages/ports",
      "packages/application",
      "packages/standalone-a",
      "packages/standalone-b",
    ]) {
      rmSync(join(repoRoot, rel, "dist"), { recursive: true, force: true });
    }
    writeText(
      join(repoRoot, "packages/domain/src/index.ts"),
      "export const domainVersion = 2;\n",
    );

    const restored = restoreTaskCache({ repoRoot, cacheDir, scope: "ts" });
    assert.deepEqual(restored.missPackages.sort(), [
      "@arbor/application",
      "@arbor/domain",
      "@arbor/ports",
    ]);
    assert.deepEqual(restored.hitPackages.sort(), [
      "@arbor/standalone-a",
      "@arbor/standalone-b",
    ]);
  });

  it("4. @arbor/web hits cache when unchanged and invalidates on packages/api-contracts/src change", () => {
    const repoRoot = makeTempDir("arbor-tc-web-");
    const cacheDir = makeTempDir("arbor-tc-web-store-");
    createRootConfigs(repoRoot);
    createTsPackage(repoRoot, "packages/domain", "@arbor/domain", []);
    createTsPackage(
      repoRoot,
      "packages/api-contracts",
      "@arbor/api-contracts",
      ["@arbor/domain"],
    );
    createWebPackage(repoRoot);
    writeFakeTsDist(repoRoot, "packages/domain", "d1");
    writeFakeTsDist(repoRoot, "packages/api-contracts", "c1");
    writeFakeWebDist(repoRoot, "web-build-1");

    assert.equal(
      saveTaskCache({ repoRoot, cacheDir, scope: "all" }).savedCount,
      3,
    );

    rmSync(join(repoRoot, "apps/web/dist"), { recursive: true, force: true });
    assert.equal(checkWebHit({ repoRoot, cacheDir }), false);

    const restored = restoreTaskCache({ repoRoot, cacheDir, scope: "web" });
    assert.equal(restored.webHit, true);
    assert.equal(restored.hits, 1);
    assert.equal(checkWebHit({ repoRoot, cacheDir }), true);
    assert.match(
      readFileSync(join(repoRoot, "apps/web/dist/index.html"), "utf8"),
      /web-build-1/,
    );

    // Editing packages/api-contracts/src must invalidate @arbor/web!
    writeText(
      join(repoRoot, "packages/api-contracts/src/index.ts"),
      "export const contractRevision = 2;\n",
    );
    assert.equal(checkWebHit({ repoRoot, cacheDir }), false);
    const afterChange = restoreTaskCache({ repoRoot, cacheDir, scope: "web" });
    assert.equal(afterChange.webHit, false);
    assert.equal(afterChange.misses, 1);
  });

  it("5. corrupt cache entries and missing cache dirs fail open cleanly without throwing", () => {
    const repoRoot = makeTempDir("arbor-tc-corrupt-");
    const cacheDir = makeTempDir("arbor-tc-corrupt-store-");
    createRootConfigs(repoRoot);
    createTsPackage(repoRoot, "packages/domain", "@arbor/domain", []);
    createTsPackage(repoRoot, "packages/ports", "@arbor/ports", [
      "@arbor/domain",
    ]);
    writeFakeTsDist(repoRoot, "packages/domain", "d1");
    writeFakeTsDist(repoRoot, "packages/ports", "p1");

    assert.equal(
      saveTaskCache({ repoRoot, cacheDir, scope: "ts" }).savedCount,
      2,
    );

    const hashes = computePackageHashes(repoRoot);
    const domain = hashes.find((p) => p.name === "@arbor/domain");
    const ports = hashes.find((p) => p.name === "@arbor/ports");

    // Corrupt domain manifest with mismatched hash & corrupt ports by removing .tsbuildinfo.
    writeText(
      join(cacheDir, domain.targetKey, domain.hash, "manifest.json"),
      JSON.stringify({
        schemaVersion: CACHE_SCHEMA_VERSION,
        name: "@arbor/domain",
        hash: "0".repeat(64),
        savedAt: new Date().toISOString(),
      }),
    );
    rmSync(join(cacheDir, ports.targetKey, ports.hash, "dist/.tsbuildinfo"), {
      force: true,
    });

    rmSync(join(repoRoot, "packages/domain/dist"), {
      recursive: true,
      force: true,
    });
    rmSync(join(repoRoot, "packages/ports/dist"), {
      recursive: true,
      force: true,
    });

    const restored = restoreTaskCache({ repoRoot, cacheDir, scope: "ts" });
    assert.equal(restored.hits, 0);
    assert.equal(restored.misses, 2);

    // Missing cache directory also fails open cleanly.
    const missing = restoreTaskCache({
      repoRoot,
      cacheDir: join(cacheDir, "does-not-exist"),
      scope: "all",
    });
    assert.equal(missing.hits, 0);
    assert.equal(missing.misses, 2);
  });

  it("6. retention pruning keeps at most 3 latest hash entries per target", () => {
    const repoRoot = makeTempDir("arbor-tc-prune-");
    const cacheDir = makeTempDir("arbor-tc-prune-store-");
    createRootConfigs(repoRoot);
    createTsPackage(repoRoot, "packages/domain", "@arbor/domain", []);

    const savedHashes = [];
    for (let version = 1; version <= 5; version += 1) {
      writeText(
        join(repoRoot, "packages/domain/src/index.ts"),
        `export const v = ${version};\n`,
      );
      writeFakeTsDist(repoRoot, "packages/domain", `v-${version}`);
      const currentHash = computePackageHashes(repoRoot)[0].hash;
      savedHashes.push(currentHash);
      const res = saveTaskCache({ repoRoot, cacheDir, scope: "ts" });
      assert.equal(res.savedCount, 1);
    }

    const targetDir = join(cacheDir, targetKeyForPackage("@arbor/domain"));
    const remaining = readdirSync(targetDir).sort();
    assert.equal(remaining.length, 3);
    assert.deepEqual(remaining, savedHashes.slice(-3).sort());
  });

  it("7. CLI subcommands (restore, save, web-hit) work via ARBOR_TASK_CACHE_DIR", () => {
    const repoRoot = makeTempDir("arbor-tc-cli-");
    const cacheDir = makeTempDir("arbor-tc-cli-store-");
    createRootConfigs(repoRoot);
    createTsPackage(
      repoRoot,
      "packages/api-contracts",
      "@arbor/api-contracts",
      [],
    );
    createWebPackage(repoRoot);
    writeFakeTsDist(repoRoot, "packages/api-contracts", "c1");
    writeFakeWebDist(repoRoot, "web-cli-1");

    const env = { ...process.env, ARBOR_TASK_CACHE_DIR: cacheDir };
    const run = (args) =>
      execFileSync(
        process.execPath,
        [scriptPath, ...args, "--repo-root", repoRoot],
        {
          env,
          encoding: "utf8",
        },
      ).trim();

    assert.equal(run(["web-hit"]), "false");
    const saveOut = JSON.parse(run(["save", "--scope", "all"]));
    assert.equal(saveOut.savedCount, 2);

    rmSync(join(repoRoot, "apps/web/dist"), { recursive: true, force: true });
    assert.equal(run(["web-hit"]), "false");

    const restoreOut = JSON.parse(run(["restore", "--scope", "all"]));
    assert.equal(restoreOut.hits, 2);
    assert.equal(restoreOut.webHit, true);
    assert.equal(run(["web-hit"]), "true");
  });

  it("8. discovers all 28 packages in the real Arbor workspace in topological order", () => {
    const packages = discoverWorkspacePackages(realRepoRoot);
    const tsPackages = packages.filter((p) => p.scope === "ts");
    const webPackages = packages.filter((p) => p.scope === "web");
    assert.equal(tsPackages.length, 27);
    assert.equal(webPackages.length, 1);
    assert.equal(webPackages[0].name, "@arbor/web");
    assert.ok(webPackages[0].transitiveDeps.includes("@arbor/api-contracts"));

    const indexByName = new Map(packages.map((p, idx) => [p.name, idx]));
    for (const pkg of packages) {
      for (const dep of pkg.deps) {
        assert.ok(
          indexByName.get(dep) < indexByName.get(pkg.name),
          `Expected ${dep} before ${pkg.name}`,
        );
      }
    }
  });
});
