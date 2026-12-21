import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLI_SCRIPT_FILES,
  recordDeploymentBuild,
} from "../cli/user-runtime.mjs";
import {
  ALLOWED_BUNDLE_SRC_TS,
  ARBOR_BIN_WRAPPER,
  assertReleaseBundleClean,
  assertReleaseBundleStructure,
  buildBundleReleaseManifest,
  buildReleaseManifest,
  deployWorkspaceProd,
  loadL3QualificationSummary,
  NODE_VERSION,
  normalizeBundlePermissions,
  PROVENANCE_FILES,
  parseArgs,
  parseNodeShasums,
  TARGET_PLATFORMS,
} from "./build-linux-release.mjs";
import {
  buildNpmPurl,
  generateCycloneDxSbom,
  parsePackageLicenses,
} from "./generate-sbom.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scriptPath = join(repoRoot, "scripts/release/build-linux-release.mjs");

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "arbor-release-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createCleanBundleFixture(bundle) {
  const files = [
    "LICENSE",
    "bin/arbor",
    "RELEASE_MANIFEST.json",
    "runtime/bin/node",
    "runtime/LICENSE",
    ...CLI_SCRIPT_FILES,
    "apps/web/dist/index.html",
    "apps/single-workspace/dist/main.js",
    ...ALLOWED_BUNDLE_SRC_TS,
  ];
  for (const rel of files) {
    const target = join(bundle, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `// fixture ${rel}\n`);
  }
  writeFileSync(
    join(bundle, "apps/single-workspace/package.json"),
    JSON.stringify({
      name: "@arbor/single-workspace",
      version: "1.0.0",
      dependencies: {
        "@arbor/domain": "workspace:*",
        "@arbor/provider-openai-responses": "workspace:*",
        effect: "4.0.0-rc.115",
      },
    }),
  );
  writeFileSync(
    join(bundle, "RELEASE_MANIFEST.json"),
    JSON.stringify({ target: "linux-x64", platform: "linux", arch: "x64" }),
  );
  // Third-party transitive npm packages inside node_modules (non-@arbor) may
  // legitimately carry their own test/ or src/ folders (e.g. retry, effect).
  const thirdPartyFiles = [
    "apps/single-workspace/node_modules/.pnpm/retry@0.12.0/node_modules/retry/test/common.js",
    "apps/single-workspace/node_modules/.pnpm/effect@4.0.0-rc.115/node_modules/effect/src/index.ts",
  ];
  for (const rel of thirdPartyFiles) {
    const target = join(bundle, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "// third-party\n");
  }
}

test("parseArgs parses defaults, flags, inline values, and rejects invalid arguments", () => {
  const defaults = parseArgs([], repoRoot);
  assert.equal(defaults.platform, "all");
  assert.deepEqual(defaults.platforms, TARGET_PLATFORMS);
  assert.equal(defaults.dryRun, false);
  assert.equal(defaults.allowUnreleased, false);

  const custom = parseArgs(
    [
      "--platform=linux-x64",
      "--output",
      "/tmp/out-release",
      "--version",
      "1.0.0",
      "--node-x64",
      "/tmp/node-x64.tar.xz",
      "--use-host-node",
      "--allow-unreleased",
      "--skip-build",
      "--dry-run",
    ],
    repoRoot,
  );
  assert.equal(custom.platform, "linux-x64");
  assert.deepEqual(custom.platforms, ["linux-x64"]);
  assert.equal(custom.output, "/tmp/out-release");
  assert.equal(custom.version, "1.0.0");
  assert.equal(custom.nodeX64, "/tmp/node-x64.tar.xz");
  assert.equal(custom.useHostNode, true);
  assert.equal(custom.allowUnreleased, true);
  assert.equal(custom.skipBuild, true);
  assert.equal(custom.dryRun, true);

  assert.throws(
    () => parseArgs(["--platform", "darwin-arm64"], repoRoot),
    /Unsupported --platform/,
  );
  assert.throws(
    () => parseArgs(["--output"], repoRoot),
    /--output requires a value/,
  );
  assert.throws(
    () => parseArgs(["--unknown-flag"], repoRoot),
    /Unknown option/,
  );
});

test("parseNodeShasums extracts x64 and arm64 digests and fails on missing entries", () => {
  const x64Hash = "a".repeat(64);
  const arm64Hash = "b".repeat(64);
  const text = [
    `${x64Hash}  node-v${NODE_VERSION}-linux-x64.tar.xz`,
    `${arm64Hash} *node-v${NODE_VERSION}-linux-arm64.tar.xz`,
    `${"c".repeat(64)}  node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
  ].join("\n");
  assert.deepEqual(parseNodeShasums(text, NODE_VERSION), {
    "linux-x64": x64Hash,
    "linux-arm64": arm64Hash,
  });

  assert.throws(
    () =>
      parseNodeShasums(`${x64Hash}  node-v${NODE_VERSION}-linux-x64.tar.xz`),
    /Missing SHA-256 entry/,
  );
});

test("assertReleaseBundleClean accepts clean bundles and rejects forbidden residue", () => {
  withTempDir((root) => {
    const clean = join(root, "clean");
    createCleanBundleFixture(clean);
    assertReleaseBundleStructure(clean);
    assertReleaseBundleClean(clean);

    const record = recordDeploymentBuild(clean, {
      version: 2,
      buildId: "sha256:fixture",
      sourceDigest: "fixture",
    });
    assert.equal(record.version, 2);
    assert.ok(
      readFileSync(
        join(clean, "apps/single-workspace/dist/arbor-build.json"),
        "utf8",
      ),
    );

    const forbiddenCases = [
      {
        label: "provider-fake in node_modules",
        rel: "apps/single-workspace/node_modules/@arbor/provider-fake/dist/index.js",
      },
      {
        label: "provider-testecho in .pnpm",
        rel: "apps/single-workspace/node_modules/.pnpm/@arbor+provider-testecho@0.0.0/index.js",
      },
      {
        label: "testkit package",
        rel: "apps/single-workspace/node_modules/@arbor/testkit/dist/index.js",
      },
      {
        label: "environment-local package",
        rel: "apps/single-workspace/node_modules/@arbor/environment-local/dist/index.js",
      },
      {
        label: "sandbox-worktree package",
        rel: "apps/single-workspace/node_modules/@arbor/sandbox-worktree/dist/index.js",
      },
      {
        label: "sandbox-windows package",
        rel: "apps/single-workspace/node_modules/@arbor/sandbox-windows/dist/index.js",
      },
      {
        label: "worker-transport package",
        rel: "apps/single-workspace/node_modules/@arbor/worker-transport/dist/index.js",
      },
      {
        label: "apps/single-workspace/src/main.ts",
        rel: "apps/single-workspace/src/main.ts",
      },
      {
        label: "*.test.ts file",
        rel: "apps/single-workspace/dist/main.test.ts",
      },
      {
        label: "*.spec.js file",
        rel: "apps/web/dist/app.spec.js",
      },
      {
        label: "tests directory",
        rel: "apps/single-workspace/tests/smoke.js",
      },
      {
        label: "unallowlisted src/**/*.ts",
        rel: "packages/domain/src/secret.ts",
      },
    ];

    for (const item of forbiddenCases) {
      const dir = join(root, `bad-${item.label.replace(/[^a-z0-9]/giu, "-")}`);
      createCleanBundleFixture(dir);
      const badFile = join(dir, item.rel);
      mkdirSync(dirname(badFile), { recursive: true });
      writeFileSync(badFile, "bad");
      assert.throws(
        () => assertReleaseBundleClean(dir),
        /Release bundle residue/,
        `Expected rejection for ${item.label}`,
      );
    }

    // devDependencies from pnpm deploy --prod (e.g. @arbor/testkit) are allowed
    // when not installed in node_modules, while runtime dependencies are rejected.
    const devDepAllowedDir = join(root, "dev-dep-allowed");
    createCleanBundleFixture(devDepAllowedDir);
    writeFileSync(
      join(devDepAllowedDir, "apps/single-workspace/package.json"),
      JSON.stringify({
        name: "@arbor/single-workspace",
        dependencies: { "@arbor/domain": "workspace:*" },
        devDependencies: { "@arbor/testkit": "workspace:*" },
      }),
    );
    assertReleaseBundleClean(devDepAllowedDir);

    // Forbidden dependency declared in package.json
    const badPkgDir = join(root, "bad-pkg-dep");
    createCleanBundleFixture(badPkgDir);
    writeFileSync(
      join(badPkgDir, "apps/single-workspace/package.json"),
      JSON.stringify({
        name: "@arbor/single-workspace",
        dependencies: { "@arbor/provider-fake": "workspace:*" },
      }),
    );
    assert.throws(
      () => assertReleaseBundleClean(badPkgDir),
      /forbidden dependency @arbor\/provider-fake/,
    );

    // Escaping symlink
    const badLinkDir = join(root, "bad-link");
    createCleanBundleFixture(badLinkDir);
    const outsideFile = join(root, "outside.txt");
    writeFileSync(outsideFile, "outside");
    symlinkSync(
      outsideFile,
      join(badLinkDir, "apps/single-workspace/escape-link"),
    );
    assert.throws(
      () => assertReleaseBundleClean(badLinkDir),
      /non-portable dependency link/,
    );
  });
});

test("loadL3QualificationSummary and buildReleaseManifest record NOT_RUN honestly when <3 evidence files exist", () => {
  withTempDir((fakeRoot) => {
    const emptySummary = loadL3QualificationSummary(fakeRoot);
    assert.equal(emptySummary.status, "NOT_RUN");
    assert.equal(emptySummary.evidenceCount, 0);

    const evidenceDir = join(
      fakeRoot,
      ".arbor/testing/core-capability/evidence/real-provider",
    );
    mkdirSync(evidenceDir, { recursive: true });
    for (const idx of [1, 2, 3]) {
      writeFileSync(
        join(evidenceDir, `B01-L3-REAL-run${idx}.json`),
        JSON.stringify({ status: "PASS", provider: "openai", model: "gpt-5" }),
      );
    }
    const passSummary = loadL3QualificationSummary(fakeRoot);
    assert.equal(passSummary.status, "PASS");
    assert.equal(passSummary.evidenceCount, 3);
    assert.equal(passSummary.models.length, 3);

    const explicitPassPath = join(fakeRoot, "l3-explicit-pass.json");
    writeFileSync(
      explicitPassPath,
      JSON.stringify({
        status: "PASS",
        evidenceFiles: ["one-run.json"],
        models: [{ qualificationStatus: "Verified" }],
      }),
    );
    assert.equal(
      loadL3QualificationSummary(fakeRoot, explicitPassPath).status,
      "NOT_RUN",
    );

    const explicitFailurePath = join(fakeRoot, "l3-explicit-failure.json");
    writeFileSync(
      explicitFailurePath,
      JSON.stringify({
        status: "FAILED",
        evidenceFiles: ["one-run.json"],
      }),
    );
    assert.equal(
      loadL3QualificationSummary(fakeRoot, explicitFailurePath).status,
      "FAILED",
    );

    const bundleManifest = buildBundleReleaseManifest({
      version: "1.0.0",
      head: "a".repeat(40),
      dirty: false,
      allowUnreleased: false,
      packagingDigest: "b".repeat(64),
      platform: "linux-x64",
      buildId: "sha256:abc",
      l3Qualification: emptySummary,
    });
    assert.equal(bundleManifest.releaseQualified, true);
    assert.equal(bundleManifest.projectLicense, "MIT");
    assert.deepEqual(bundleManifest.migrationProvenanceFiles, PROVENANCE_FILES);

    const topManifest = buildReleaseManifest({
      version: "1.0.0",
      head: "a".repeat(40),
      dirty: false,
      allowUnreleased: false,
      generatedAt: "2026-11-29T00:00:00.000Z",
      artifacts: {
        "linux-x64": {
          filename: "arbor-1.0.0-linux-x64.tar.gz",
          sha256: "c".repeat(64),
          sha256File: "arbor-1.0.0-linux-x64.tar.gz.sha256",
          sizeBytes: 1024,
          nodeVersion: `v${NODE_VERSION}`,
        },
      },
      l3Qualification: emptySummary,
    });
    assert.equal(topManifest.format, 1);
    assert.equal(topManifest.version, "1.0.0");
    assert.equal(topManifest.releaseQualified, true);
    assert.equal(topManifest.l3Qualification.status, "NOT_RUN");
  });
});

test("CLI --dry-run succeeds with --allow-unreleased and fails closed on 0.0.0 without it", () => {
  const dryRunOut = execFileSync(
    process.execPath,
    [scriptPath, "--dry-run", "--allow-unreleased", "--platform", "all"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const parsed = JSON.parse(dryRunOut);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.releaseQualified, false);
  assert.deepEqual(parsed.platforms, ["linux-x64", "linux-arm64"]);
  assert.equal(parsed.l3Qualification.status, "NOT_RUN");
  assert.equal(
    parsed.artifacts["linux-x64"].sbom,
    `arbor-${parsed.version}-linux-x64.sbom.cdx.json`,
  );
  assert.equal(
    parsed.artifacts["linux-x64"].sbomSha256File,
    `arbor-${parsed.version}-linux-x64.sbom.cdx.json.sha256`,
  );

  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [scriptPath, "--dry-run", "--version", "0.0.0"],
        { cwd: repoRoot, encoding: "utf8", stdio: "pipe" },
      ),
    (err) => err.status !== 0,
  );

  if (process.platform === "linux" && ["x64", "arm64"].includes(process.arch)) {
    const hostTarget = `linux-${process.arch}`;
    const hostDryRun = JSON.parse(
      execFileSync(
        process.execPath,
        [
          scriptPath,
          "--dry-run",
          "--allow-unreleased",
          "--use-host-node",
          "--platform",
          hostTarget,
        ],
        { cwd: repoRoot, encoding: "utf8" },
      ),
    );
    assert.equal(hostDryRun.artifacts[hostTarget].nodeSource, process.execPath);
  }
});

test("assertReleaseBundleStructure and loadL3QualificationSummary fail closed on missing inputs", () => {
  withTempDir((dir) => {
    assert.throws(
      () => assertReleaseBundleStructure(dir),
      /Release bundle missing required file/,
    );
    assert.throws(
      () => loadL3QualificationSummary(repoRoot, join(dir, "missing.json")),
      /L3 qualification manifest not found/,
    );
  });
});

test("install.sh rejects an archive built for a different Linux architecture", () => {
  if (
    process.platform !== "linux" ||
    !["x64", "arm64"].includes(process.arch)
  ) {
    return;
  }
  withTempDir((root) => {
    const bundle = join(root, "arbor-test-linux-arm64");
    mkdirSync(join(bundle, "bin"), { recursive: true });
    mkdirSync(join(bundle, "runtime/bin"), { recursive: true });
    writeFileSync(join(bundle, "bin/arbor"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    writeFileSync(join(bundle, "runtime/bin/node"), "#!/bin/sh\n");
    writeFileSync(
      join(bundle, "RELEASE_MANIFEST.json"),
      JSON.stringify({
        target: "linux-arm64",
        platform: "linux",
        arch: "arm64",
      }),
    );
    const archive = join(root, "arbor-test-linux-arm64.tar.gz");
    execFileSync("tar", [
      "-czf",
      archive,
      "-C",
      root,
      "arbor-test-linux-arm64",
    ]);
    const installDir = join(root, "install");
    const binDir = join(root, "bin");
    assert.throws(
      () =>
        execFileSync(
          "bash",
          [
            join(repoRoot, "scripts/release/install.sh"),
            "--archive",
            archive,
            "--sha256",
            sha256FileForTest(archive),
            "--install-dir",
            installDir,
            "--bin-dir",
            binDir,
            "--skip-env-install",
            "--non-interactive",
            "--no-modify-path",
          ],
          { cwd: repoRoot, encoding: "utf8", stdio: "pipe" },
        ),
      (error) => error?.status !== 0,
    );
  });
});

function sha256FileForTest(file) {
  return execFileSync("sha256sum", [file], { encoding: "utf8" })
    .trim()
    .split(/\s+/u)[0];
}

test("assertReleaseBundleStructure requires all scripts/cli/*.mjs modules", () => {
  const requiredCliFiles = CLI_SCRIPT_FILES.filter((f) =>
    f.startsWith("scripts/cli/"),
  );
  assert.ok(requiredCliFiles.length >= 6);
  for (const requiredCli of requiredCliFiles) {
    withTempDir((dir) => {
      createCleanBundleFixture(dir);
      rmSync(join(dir, requiredCli));
      assert.throws(
        () => assertReleaseBundleStructure(dir),
        new RegExp(requiredCli.replaceAll("/", "\\/")),
      );
    });
  }
});

test("bin/arbor wrapper dereferences absolute and relative symlinks to locate ARBOR_INSTALL_ROOT", () => {
  if (process.platform === "win32") return;
  withTempDir((root) => {
    const installRoot = join(root, "share/arbor");
    const binDir = join(root, "local/bin");
    mkdirSync(join(installRoot, "bin"), { recursive: true });
    mkdirSync(join(installRoot, "runtime/bin"), { recursive: true });
    mkdirSync(join(installRoot, "scripts/cli"), { recursive: true });
    mkdirSync(binDir, { recursive: true });

    writeFileSync(join(installRoot, "bin/arbor"), ARBOR_BIN_WRAPPER, {
      mode: 0o755,
    });
    writeFileSync(
      join(installRoot, "runtime/bin/node"),
      '#!/bin/sh\nprintf "SCRIPT=%s ARGS=%s\\n" "$1" "$2"\n',
      { mode: 0o755 },
    );
    writeFileSync(join(installRoot, "scripts/cli/start-user.mjs"), "// stub\n");

    const absLink = join(binDir, "arbor-abs");
    symlinkSync(join(installRoot, "bin/arbor"), absLink);
    const absOut = execFileSync(absLink, ["--version"], {
      encoding: "utf8",
    }).trim();
    assert.equal(
      absOut,
      `SCRIPT=${join(installRoot, "scripts/cli/start-user.mjs")} ARGS=--version`,
    );

    const relLink = join(binDir, "arbor-rel");
    symlinkSync("../../share/arbor/bin/arbor", relLink);
    const relOut = execFileSync(relLink, ["--help"], {
      encoding: "utf8",
    }).trim();
    assert.equal(
      relOut,
      `SCRIPT=${join(installRoot, "scripts/cli/start-user.mjs")} ARGS=--help`,
    );

    // INV-11 (#433): Production release wrapper refuses ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1
    assert.throws(
      () =>
        execFileSync(absLink, ["start"], {
          encoding: "utf8",
          stdio: "pipe",
          env: {
            ...process.env,
            ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "1",
          },
        }),
      (err) => {
        assert.equal(err.status, 2);
        assert.match(
          String(err.stderr),
          /ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1 is forbidden in production release bundles/i,
        );
        return true;
      },
    );
  });
});

test("generateCycloneDxSbom emits deterministic CycloneDX 1.5 JSON with production deps and zero forbidden packages", () => {
  assert.equal(buildNpmPurl("ws", "8.23.1"), "pkg:npm/ws@8.23.1");
  assert.equal(
    buildNpmPurl("@arbor/single-workspace", "1.0.0"),
    "pkg:npm/%40arbor/single-workspace@1.0.0",
  );
  assert.deepEqual(parsePackageLicenses({ license: "MIT" }), [
    { license: { id: "MIT" } },
  ]);
  assert.deepEqual(parsePackageLicenses({ license: "(MIT OR Apache-2.0)" }), [
    { expression: "(MIT OR Apache-2.0)" },
  ]);
  assert.equal(parsePackageLicenses({}), undefined);

  withTempDir((root) => {
    const bundle = join(root, "arbor-1.0.0-linux-x64");
    createCleanBundleFixture(bundle);

    const writePkg = (relDir, pkgJson) => {
      const target = join(bundle, "apps/single-workspace", relDir);
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "package.json"), JSON.stringify(pkgJson));
    };

    writePkg(".", {
      name: "@arbor/single-workspace",
      version: "0.0.0",
      license: "MIT",
    });
    writePkg(
      "node_modules/.pnpm/@arbor+domain@0.0.0/node_modules/@arbor/domain",
      {
        name: "@arbor/domain",
        version: "0.0.0",
      },
    );
    writePkg("node_modules/.pnpm/effect@4.0.0-rc.115/node_modules/effect", {
      name: "effect",
      version: "4.0.0-rc.115",
      license: "MIT",
    });
    writePkg("node_modules/.pnpm/ws@8.23.1/node_modules/ws", {
      name: "ws",
      version: "8.23.1",
      license: "MIT",
    });
    // Stub package.json without name/version (e.g. CJS marker) must be ignored.
    writePkg("node_modules/.pnpm/ws@8.23.1/node_modules/ws/lib", {
      type: "commonjs",
    });

    const input = {
      bundleDir: bundle,
      version: "1.0.0",
      commit: "a".repeat(40),
      platform: "linux-x64",
      nodeVersion: NODE_VERSION,
    };
    const sbom1 = generateCycloneDxSbom(input);
    const sbom2 = generateCycloneDxSbom(input);
    assert.equal(JSON.stringify(sbom1), JSON.stringify(sbom2));

    assert.equal(sbom1.bomFormat, "CycloneDX");
    assert.equal(sbom1.specVersion, "1.5");
    assert.match(
      sbom1.serialNumber,
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    assert.equal(sbom1.metadata.component.name, "@arbor/arbor");
    assert.equal(sbom1.metadata.component.version, "1.0.0");
    assert.equal(sbom1.metadata.component.purl, "pkg:npm/%40arbor/arbor@1.0.0");
    assert.ok(
      sbom1.metadata.component.properties.some(
        (p) => p.name === "arbor:commit" && p.value === "a".repeat(40),
      ),
    );

    const byName = new Map(sbom1.components.map((c) => [c.name, c]));
    assert.equal(byName.get("node")?.version, NODE_VERSION);
    assert.equal(
      byName.get("node")?.purl,
      `pkg:generic/nodejs@${NODE_VERSION}?arch=x64&os=linux`,
    );
    assert.equal(byName.get("@arbor/single-workspace")?.version, "1.0.0");
    assert.equal(
      byName.get("@arbor/single-workspace")?.purl,
      "pkg:npm/%40arbor/single-workspace@1.0.0",
    );
    assert.deepEqual(byName.get("@arbor/single-workspace")?.licenses, [
      { license: { id: "MIT" } },
    ]);
    assert.equal(byName.get("@arbor/domain")?.version, "1.0.0");
    assert.equal(byName.get("@arbor/domain")?.licenses, undefined);
    assert.equal(byName.get("effect")?.purl, "pkg:npm/effect@4.0.0-rc.115");
    assert.equal(byName.get("ws")?.purl, "pkg:npm/ws@8.23.1");

    for (const forbidden of [
      "@arbor/testkit",
      "@arbor/provider-fake",
      "@arbor/provider-testecho",
      "@arbor/sandbox-windows",
    ]) {
      assert.equal(byName.has(forbidden), false, `Unexpected ${forbidden}`);
    }
  });
});

test("release workflow pins all actions to 40-char SHAs and wires SLSA provenance + SBOM assets", () => {
  const workflow = readFileSync(
    join(repoRoot, ".github/workflows/release.yml"),
    "utf8",
  );
  const usesMatches = [...workflow.matchAll(/^\s*uses:\s*([^\s#]+)/gmu)];
  assert.ok(usesMatches.length >= 6);
  for (const [, ref] of usesMatches) {
    if (ref.startsWith("./")) continue;
    assert.match(
      ref,
      /^[^@]+@[0-9a-f]{40}$/u,
      `Action must be pinned to a 40-char commit SHA: ${ref}`,
    );
  }
  assert.match(workflow, /actions\/attest-build-provenance@[0-9a-f]{40}/u);
  assert.match(workflow, /id-token:\s*write/u);
  assert.match(workflow, /attestations:\s*write/u);
  assert.match(workflow, /dist\/release\/arbor-\*\.tar\.gz/u);
  assert.match(workflow, /dist\/release\/arbor-\*\.sbom\.cdx\.json/u);
  assert.match(
    workflow,
    /gh attestation verify arbor-\$\{version\}-linux-x64\.tar\.gz --repo marcas-G\/Arbor/u,
  );
  assert.match(workflow, /uses:\s*\.\/\.github\/workflows\/ci\.yml/u);
  assert.match(workflow, /mode:\s*full/u);
  assert.match(workflow, /warm_dir="\$\{warm_root\}\/deployed"/u);
});

test("deployWorkspaceProd falls back to --prefer-offline only on ERR_PNPM_NO_OFFLINE_META", () => {
  withTempDir((dir) => {
    const deployed = join(dir, "deployed");
    const offlineCalls = [];
    const okRes = deployWorkspaceProd(repoRoot, deployed, (args) => {
      offlineCalls.push(args);
    });
    assert.equal(okRes.mode, "offline");
    assert.equal(offlineCalls.length, 1);
    assert.ok(offlineCalls[0].includes("--offline"));

    const fallbackCalls = [];
    const fallbackRes = deployWorkspaceProd(repoRoot, deployed, (args) => {
      fallbackCalls.push(args);
      if (args.includes("--offline")) {
        const err = new Error("pnpm deploy failed");
        err.stderr = "ERR_PNPM_NO_OFFLINE_META\nmissing offline metadata";
        throw err;
      }
    });
    assert.equal(fallbackRes.mode, "prefer-offline");
    assert.equal(fallbackCalls.length, 2);
    assert.ok(fallbackCalls[0].includes("--offline"));
    assert.ok(fallbackCalls[1].includes("--prefer-offline"));

    const fatalCalls = [];
    assert.throws(
      () =>
        deployWorkspaceProd(repoRoot, deployed, (args) => {
          fatalCalls.push(args);
          const err = new Error("ERR_PNPM_OUTDATED_LOCKFILE");
          throw err;
        }),
      /ERR_PNPM_OUTDATED_LOCKFILE/u,
    );
    assert.equal(fatalCalls.length, 1);
  });
});

test("normalizeBundlePermissions ensures non-root readable files and executable binaries", () => {
  withTempDir((dir) => {
    const bundle = join(dir, "bundle");
    const sub = join(bundle, "apps/single-workspace");
    mkdirSync(sub, { recursive: true });
    chmodSync(sub, 0o700);

    const lockFile = join(sub, "pnpm-lock.yaml");
    writeFileSync(lockFile, "lockfileVersion: '9.0'\n", "utf8");
    chmodSync(lockFile, 0o600);

    const binDir = join(bundle, "bin");
    mkdirSync(binDir, { recursive: true });
    const binFile = join(binDir, "arbor");
    writeFileSync(binFile, "#!/usr/bin/env bash\n", "utf8");
    chmodSync(binFile, 0o700);

    normalizeBundlePermissions(bundle);

    assert.equal(statSync(sub).mode & 0o777, 0o755);
    assert.equal(statSync(lockFile).mode & 0o777, 0o644);
    assert.equal(statSync(binFile).mode & 0o777, 0o755);
  });
});
