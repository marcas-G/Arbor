#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  currentBuild,
  recordBuild,
  recordDeploymentBuild,
  sourceFingerprint,
} from "../user-runtime.mjs";

const {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} = fs;

export const NODE_VERSION = "24.21.0";
export const NODE_DIST_BASE_URL = `https://nodejs.org/dist/v${NODE_VERSION}`;
export const TARGET_PLATFORMS = ["linux-x64", "linux-arm64"];

export const FORBIDDEN_PACKAGES = [
  "@arbor/provider-fake",
  "@arbor/provider-testecho",
  "@arbor/testkit",
  "@arbor/environment-local",
  "@arbor/sandbox-worktree",
  "@arbor/worker-transport",
];

const FORBIDDEN_SLUGS = new Set(
  FORBIDDEN_PACKAGES.map((pkg) => pkg.replace("@arbor/", "")),
);

export const PROVENANCE_FILES = [
  "apps/single-workspace/src/retry-verification-origin-backfill.ts",
  "adapters/persistence-sqlite/src/verification-evidence-snapshot-migration.ts",
  "adapters/persistence-sqlite/src/verification-v2-consumer-reconciliation-migration.ts",
  "adapters/persistence-sqlite/src/work-contract-revision-migration.ts",
];

export const ALLOWED_BUNDLE_SRC_TS = new Set([
  ...PROVENANCE_FILES,
  "apps/single-workspace/src/transport/network-proxy-helper.ts",
]);

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const USAGE = `Usage: node scripts/release/build-linux-release.mjs [options]
  --platform <linux-x64|linux-arm64|all>  --output <dir>  --version <semver>
  --node-x64 <path>  --node-arm64 <path>  --node-cache-dir <dir>  --use-host-node
  --allow-unreleased  --skip-build  --l3-manifest <path>  --dry-run  --help`;

const PATH_FLAGS = {
  "--output": "output",
  "--node-x64": "nodeX64",
  "--node-arm64": "nodeArm64",
  "--node-cache-dir": "nodeCacheDir",
  "--l3-manifest": "l3Manifest",
};
const BOOL_FLAGS = {
  "--use-host-node": "useHostNode",
  "--allow-unreleased": "allowUnreleased",
  "--skip-build": "skipBuild",
  "--dry-run": "dryRun",
  "--help": "help",
  "-h": "help",
};

const sha256File = (filePath) =>
  createHash("sha256").update(readFileSync(filePath)).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) =>
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

export function parseArgs(
  argv = process.argv.slice(2),
  defaultRoot = DEFAULT_ROOT,
) {
  const pkgJson = readJson(join(defaultRoot, "package.json"));
  const defaultCache =
    process.env.ARBOR_NODE_CACHE_DIR ??
    join(defaultRoot, ".cache/node-releases");
  const options = {
    root: defaultRoot,
    platform: "all",
    platforms: [...TARGET_PLATFORMS],
    output: resolve(defaultRoot, "dist/linux-release"),
    version: String(pkgJson.version ?? "0.0.0"),
    nodeCacheDir: resolve(defaultCache),
    useHostNode: false,
    allowUnreleased: false,
    skipBuild: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;
    const readVal = () => {
      if (inlineVal !== undefined) {
        if (!inlineVal) throw new Error(`${flag} requires a value`);
        return inlineVal;
      }
      const next = argv[++i];
      if (!next || next.startsWith("--"))
        throw new Error(`${flag} requires a value`);
      return next;
    };

    if (flag in BOOL_FLAGS && inlineVal === undefined) {
      options[BOOL_FLAGS[flag]] = true;
    } else if (flag in PATH_FLAGS) {
      options[PATH_FLAGS[flag]] = resolve(readVal());
    } else if (flag === "--version") {
      options.version = readVal();
    } else if (flag === "--platform") {
      const val = readVal();
      if (val !== "all" && !TARGET_PLATFORMS.includes(val)) {
        throw new Error(
          `Unsupported --platform "${val}". Expected linux-x64, linux-arm64, or all.`,
        );
      }
      options.platform = val;
      options.platforms = val === "all" ? [...TARGET_PLATFORMS] : [val];
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }
  return options;
}

export function validateReleaseInputs(options) {
  if (
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(
      options.version,
    )
  ) {
    throw new Error(`Invalid release version "${options.version}".`);
  }
  const git = (args) =>
    execFileSync("git", args, { cwd: options.root, encoding: "utf8" }).trim();
  const head = git(["rev-parse", "HEAD"]);
  const dirty = git(["status", "--porcelain"]).length > 0;

  if (!options.allowUnreleased) {
    if (options.version === "0.0.0") {
      throw new Error(
        'Refusing release build with version "0.0.0". Pass --version <semver> or --allow-unreleased.',
      );
    }
    if (dirty) {
      throw new Error(
        "Refusing release build from a dirty git working tree. Commit changes or pass --allow-unreleased.",
      );
    }
  }
  return { head, dirty };
}

export function parseNodeShasums(shasumsText, nodeVersion = NODE_VERSION) {
  const result = {};
  for (const rawLine of shasumsText.split(/\r?\n/u)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/iu.exec(rawLine.trim());
    if (!match) continue;
    for (const platform of TARGET_PLATFORMS) {
      if (match[2] === `node-v${nodeVersion}-${platform}.tar.xz`) {
        result[platform] = match[1].toLowerCase();
      }
    }
  }
  for (const platform of TARGET_PLATFORMS) {
    if (!result[platform]) {
      throw new Error(
        `Missing SHA-256 entry for node-v${nodeVersion}-${platform}.tar.xz in SHASUMS256.txt`,
      );
    }
  }
  return result;
}

function isThirdPartyNodeModule(relPath) {
  const firstIdx = relPath.startsWith("node_modules/")
    ? 0
    : relPath.indexOf("/node_modules/");
  if (firstIdx < 0) return false;
  const offset =
    firstIdx === 0 ? "node_modules/".length : "/node_modules/".length;
  const after = relPath.slice(firstIdx + offset);
  if (after.startsWith("@arbor/")) return false;
  if (!after.startsWith(".pnpm/")) return true;
  const pnpmEntry = after.slice(".pnpm/".length);
  if (pnpmEntry.startsWith("@arbor+")) return false;
  const innerIdx = pnpmEntry.indexOf("/node_modules/");
  return (
    innerIdx < 0 ||
    !pnpmEntry.slice(innerIdx + "/node_modules/".length).startsWith("@arbor/")
  );
}

function findForbiddenPackageMatch(relPath) {
  for (const slug of FORBIDDEN_SLUGS) {
    const re = new RegExp(
      `(?:^|/)(?:@arbor/${slug}|\\.pnpm/@arbor\\+${slug}(?:@[^/]*)?|(?:adapters|packages)/${slug})(?:/|$)`,
      "u",
    );
    if (re.test(relPath)) return `@arbor/${slug}`;
  }
  return null;
}

const DEP_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

function checkPackageJsonDeps(fullPath, relPath) {
  const parsed = readJson(fullPath);
  for (const sec of DEP_SECTIONS) {
    const deps = parsed?.[sec];
    if (!deps || typeof deps !== "object") continue;
    for (const pkg of FORBIDDEN_PACKAGES) {
      if (pkg in deps)
        failResidue(`${relPath} (${sec}): forbidden dependency ${pkg}`);
    }
  }
}

export function verifyLinks(bundle) {
  const realBundle = realpathSync(bundle);
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const filename = join(directory, name);
      const stat = lstatSync(filename);
      if (stat.isSymbolicLink()) {
        let target;
        try {
          target = realpathSync(filename);
        } catch {
          throw new Error(
            `broken dependency link: ${relative(bundle, filename)}`,
          );
        }
        const rel = relative(realBundle, target);
        if (rel === ".." || rel.startsWith("../") || rel.startsWith("/")) {
          throw new Error(
            `non-portable dependency link: ${relative(bundle, filename)}`,
          );
        }
      } else if (stat.isDirectory()) walk(filename);
    }
  };
  walk(bundle);
}

const failResidue = (msg) => {
  throw new Error(`Release bundle residue: ${msg}`);
};

export function assertReleaseBundleClean(bundle) {
  if (existsSync(join(bundle, "apps/single-workspace/src/main.ts"))) {
    failResidue("apps/single-workspace/src/main.ts must not exist");
  }
  verifyLinks(bundle);

  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = join(directory, entry.name);
      const relPath = relative(bundle, fullPath).replaceAll("\\", "/");
      const forbiddenPkg = findForbiddenPackageMatch(relPath);
      if (forbiddenPkg !== null) {
        failResidue(`forbidden package ${forbiddenPkg} at ${relPath}`);
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (
          !isThirdPartyNodeModule(relPath) &&
          (entry.name === "test" || entry.name === "tests")
        ) {
          failResidue(`forbidden test directory ${relPath}`);
        }
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (/^[^/]+\.(?:test|spec)\.[^/]+$/u.test(entry.name)) {
        failResidue(`forbidden test file ${relPath}`);
      }
      if (isThirdPartyNodeModule(relPath)) continue;
      if (/(?:^|\/)tests?(?:\/|$)/u.test(relPath)) {
        failResidue(`forbidden test path ${relPath}`);
      }
      if (
        /(?:^|\/)src\/.*\.[cm]?tsx?$/u.test(relPath) &&
        !ALLOWED_BUNDLE_SRC_TS.has(relPath)
      ) {
        failResidue(`unallowlisted TypeScript source ${relPath}`);
      }
      if (entry.name === "package.json")
        checkPackageJsonDeps(fullPath, relPath);
    }
  };
  walk(bundle);
}

const REQUIRED_BUNDLE_FILES = [
  "LICENSE",
  "bin/arbor",
  "RELEASE_MANIFEST.json",
  "runtime/bin/node",
  "runtime/LICENSE",
  "scripts/start-user.mjs",
  "scripts/user-runtime.mjs",
  "apps/web/dist/index.html",
  "apps/single-workspace/dist/main.js",
  ...PROVENANCE_FILES,
];

export function assertReleaseBundleStructure(bundle) {
  for (const relPath of REQUIRED_BUNDLE_FILES) {
    if (!existsSync(join(bundle, relPath))) {
      throw new Error(`Release bundle missing required file: ${relPath}`);
    }
  }
}

export function loadL3QualificationSummary(root, l3ManifestPath) {
  if (l3ManifestPath !== undefined) {
    if (!existsSync(l3ManifestPath)) {
      throw new Error(`L3 qualification manifest not found: ${l3ManifestPath}`);
    }
    const parsed = readJson(l3ManifestPath);
    const models = parsed.models ?? parsed.l3Models ?? [];
    const evidenceFiles = Array.isArray(parsed.evidenceFiles)
      ? parsed.evidenceFiles
      : [];
    const qualified = models.filter(
      (m) => m?.qualificationStatus === "Verified" || m?.status === "PASS",
    ).length;
    const explicitStatus =
      typeof parsed.status === "string" ? parsed.status : undefined;
    const status =
      explicitStatus === "NOT_RUN" ||
      (evidenceFiles.length < 3 &&
        (explicitStatus === undefined || explicitStatus !== "FAILED"))
        ? "NOT_RUN"
        : (explicitStatus ?? (qualified > 0 ? "PASS" : "INCOMPLETE"));
    return {
      status,
      source: l3ManifestPath,
      evidenceCount: evidenceFiles.length,
      evidenceFiles,
      models,
    };
  }

  const dir = join(
    root,
    "planning/testing/core-capability/evidence/real-provider",
  );
  const evidenceFiles = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => /-L3-REAL-.*\.json$/u.test(name))
        .sort()
        .map((name) => relative(root, join(dir, name)).replaceAll("\\", "/"))
    : [];
  if (evidenceFiles.length < 3) {
    return {
      status: "NOT_RUN",
      reason: `fewer than 3 L3 real-provider evidence files (${evidenceFiles.length} < 3)`,
      evidenceCount: evidenceFiles.length,
      evidenceFiles,
      models: [],
    };
  }
  let passCount = 0;
  const models = evidenceFiles.map((relPath) => {
    try {
      const rec = JSON.parse(readFileSync(join(root, relPath), "utf8"));
      if (rec.status === "PASS") passCount += 1;
      return {
        file: relPath,
        provider: rec.provider ?? null,
        model: rec.model ?? null,
        status: rec.status ?? "UNKNOWN",
      };
    } catch {
      return { file: relPath, status: "UNREADABLE" };
    }
  });
  return {
    status: passCount >= 3 ? "PASS" : "INCOMPLETE",
    evidenceCount: evidenceFiles.length,
    evidenceFiles,
    models,
  };
}

export function buildBundleReleaseManifest(input) {
  const nodeVersion = input.nodeVersion ?? NODE_VERSION;
  return {
    format: 1,
    channel: "release",
    releaseQualified: !input.allowUnreleased,
    version: input.version,
    sourceCommit: input.head,
    sourceDirty: input.dirty,
    packagingDigest: input.packagingDigest,
    migrationProvenanceFiles: [...PROVENANCE_FILES],
    platform: "linux",
    arch: input.platform.replace("linux-", ""),
    target: input.platform,
    node: `v${nodeVersion}`,
    projectLicense: "MIT",
    projectLicenseFile: "LICENSE",
    nodeLicenseFile: "runtime/LICENSE",
    buildId: input.buildId,
    l3Qualification: input.l3Qualification,
  };
}

export function buildReleaseManifest(input) {
  return {
    format: 1,
    version: input.version,
    commit: input.head,
    sourceDirty: input.dirty,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    releaseQualified: !input.allowUnreleased,
    nodeVersion: input.nodeVersion ?? NODE_VERSION,
    artifacts: input.artifacts,
    l3Qualification: input.l3Qualification,
    l3Models: input.l3Qualification.models ?? [],
  };
}

async function downloadFileVerified(url, destinationPath, expectedSha256) {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status} downloading ${url}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expectedSha256) {
    throw new Error(
      `SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`,
    );
  }
  mkdirSync(dirname(destinationPath), { recursive: true });
  const tempPath = `${destinationPath}.tmp.${process.pid}`;
  writeFileSync(tempPath, bytes);
  renameSync(tempPath, destinationPath);
}

function copyNodeRuntimeFiles(nodeBinary, nodeLicense, runtimeDir) {
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  copyFileSync(nodeBinary, join(runtimeDir, "bin/node"));
  chmodSync(join(runtimeDir, "bin/node"), 0o755);
  copyFileSync(nodeLicense, join(runtimeDir, "LICENSE"));
}

function extractNodeFromTarball(tarballPath, bundleRuntimeDir) {
  const listing = execFileSync("tar", ["-tf", tarballPath], {
    encoding: "utf8",
  })
    .split(/\r?\n/u)
    .filter(Boolean);
  const nodeEntry = listing.find((e) => /(?:^|\/)bin\/node$/u.test(e));
  const licenseEntry = listing.find((e) => /(?:^|\/)LICENSE$/u.test(e));
  if (!nodeEntry || !licenseEntry) {
    throw new Error(
      `Node archive ${tarballPath} missing bin/node or LICENSE entry`,
    );
  }
  const temp = mkdtempSync(join(dirname(bundleRuntimeDir), "node-extract-"));
  try {
    execFileSync(
      "tar",
      ["-xf", tarballPath, "-C", temp, nodeEntry, licenseEntry],
      { stdio: "inherit" },
    );
    copyNodeRuntimeFiles(
      join(temp, nodeEntry),
      join(temp, licenseEntry),
      bundleRuntimeDir,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function installNodeBinary(binaryPath, bundleRuntimeDir) {
  if (!existsSync(binaryPath)) {
    throw new Error(`Node binary not found: ${binaryPath}`);
  }
  const nodeLicense = [
    join(dirname(dirname(binaryPath)), "LICENSE"),
    join(dirname(binaryPath), "LICENSE"),
  ].find((p) => existsSync(p));
  if (!nodeLicense) {
    throw new Error(`Node LICENSE not found next to ${binaryPath}`);
  }
  copyNodeRuntimeFiles(binaryPath, nodeLicense, bundleRuntimeDir);
}

async function resolveAndInstallNode({
  platform,
  options,
  bundleRuntimeDir,
  cachedShasums,
}) {
  const explicit =
    platform === "linux-x64" ? options.nodeX64 : options.nodeArm64;
  if (explicit !== undefined) {
    if (!existsSync(explicit)) {
      throw new Error(
        `Explicit node path for ${platform} does not exist: ${explicit}`,
      );
    }
    if (/\.(?:tar\.xz|tar\.gz|tgz)$/u.test(explicit)) {
      extractNodeFromTarball(explicit, bundleRuntimeDir);
    } else {
      installNodeBinary(explicit, bundleRuntimeDir);
    }
    return { source: explicit };
  }
  if (options.useHostNode) {
    const hostPlatform = `linux-${process.arch}`;
    if (process.platform !== "linux" || platform !== hostPlatform) {
      throw new Error(
        `--use-host-node cannot supply ${platform} on ${process.platform}/${process.arch}.`,
      );
    }
    installNodeBinary(process.execPath, bundleRuntimeDir);
    return { source: process.execPath };
  }

  mkdirSync(options.nodeCacheDir, { recursive: true });
  const shasumsPath = join(
    options.nodeCacheDir,
    `node-v${NODE_VERSION}-SHASUMS256.txt`,
  );
  if (cachedShasums.text === undefined) {
    if (existsSync(shasumsPath)) {
      cachedShasums.text = readFileSync(shasumsPath, "utf8");
    } else {
      const res = await fetch(`${NODE_DIST_BASE_URL}/SHASUMS256.txt`);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching Node SHASUMS256.txt`);
      }
      cachedShasums.text = await res.text();
      writeFileSync(shasumsPath, cachedShasums.text);
    }
  }
  const expectedSha256 = parseNodeShasums(cachedShasums.text, NODE_VERSION)[
    platform
  ];
  const archiveName = `node-v${NODE_VERSION}-${platform}.tar.xz`;
  const cachedArchive = join(options.nodeCacheDir, archiveName);
  if (
    !existsSync(cachedArchive) ||
    sha256File(cachedArchive) !== expectedSha256
  ) {
    await downloadFileVerified(
      `${NODE_DIST_BASE_URL}/${archiveName}`,
      cachedArchive,
      expectedSha256,
    );
  }
  extractNodeFromTarball(cachedArchive, bundleRuntimeDir);
  return {
    source: `${NODE_DIST_BASE_URL}/${archiveName}`,
    sha256: expectedSha256,
  };
}

function ensureBuildReady(options) {
  const existing = currentBuild(options.root);
  if (existing !== null) return existing;
  if (options.skipBuild) {
    throw new Error(
      "--skip-build specified, but currentBuild() is missing or stale.",
    );
  }
  const sourceDigest = sourceFingerprint(options.root);
  execFileSync("pnpm", ["exec", "tsc", "-b", "--force"], {
    cwd: options.root,
    stdio: "inherit",
  });
  execFileSync("pnpm", ["--filter", "@arbor/web", "build"], {
    cwd: options.root,
    stdio: "inherit",
  });
  return recordBuild(options.root, sourceDigest);
}

function copyCommonBundleFiles(bundle, deployed, root) {
  mkdirSync(join(bundle, "apps/web"), { recursive: true });
  cpSync(deployed, join(bundle, "apps/single-workspace"), {
    recursive: true,
    verbatimSymlinks: true,
  });
  cpSync(join(root, "apps/web/dist"), join(bundle, "apps/web/dist"), {
    recursive: true,
    verbatimSymlinks: true,
  });
  mkdirSync(join(bundle, "scripts"), { recursive: true });
  for (const script of ["start-user.mjs", "user-runtime.mjs"]) {
    copyFileSync(
      join(root, "scripts", script),
      join(bundle, "scripts", script),
    );
  }
  for (const name of PROVENANCE_FILES) {
    mkdirSync(dirname(join(bundle, name)), { recursive: true });
    copyFileSync(join(root, name), join(bundle, name));
  }
  copyFileSync(join(root, "LICENSE"), join(bundle, "LICENSE"));
  mkdirSync(join(bundle, "bin"), { recursive: true });
  writeFileSync(
    join(bundle, "bin/arbor"),
    '#!/bin/sh\nARBOR_INSTALL_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd) || exit 1\nexec "$ARBOR_INSTALL_ROOT/runtime/bin/node" "$ARBOR_INSTALL_ROOT/scripts/start-user.mjs" "$@"\n',
    { mode: 0o755 },
  );
}

export async function packageRelease(options) {
  const { head, dirty } = validateReleaseInputs(options);
  const l3Qualification = loadL3QualificationSummary(
    options.root,
    options.l3Manifest,
  );
  const packagingDigest = sha256File(fileURLToPath(import.meta.url));

  if (options.dryRun) {
    const host = `linux-${process.arch}`;
    const artifacts = Object.fromEntries(
      options.platforms.map((platform) => {
        const filename = `arbor-${options.version}-${platform}.tar.gz`;
        const explicit =
          platform === "linux-x64" ? options.nodeX64 : options.nodeArm64;
        const nodeSource =
          explicit ??
          (options.useHostNode && host === platform
            ? process.execPath
            : `${NODE_DIST_BASE_URL}/node-v${NODE_VERSION}-${platform}.tar.xz`);
        return [
          platform,
          {
            filename,
            sha256File: `${filename}.sha256`,
            nodeVersion: `v${NODE_VERSION}`,
            nodeSource,
          },
        ];
      }),
    );
    return {
      dryRun: true,
      version: options.version,
      commit: head,
      sourceDirty: dirty,
      releaseQualified: !options.allowUnreleased,
      output: options.output,
      platforms: options.platforms,
      l3Qualification,
      artifacts,
    };
  }

  const build = ensureBuildReady(options);
  mkdirSync(options.output, { recursive: true });
  const staging = mkdtempSync(join(tmpdir(), "arbor-linux-release-"));
  const cachedShasums = { text: undefined };

  try {
    const deployed = join(staging, "deployed");
    const deployArgs = [
      "--filter",
      "@arbor/single-workspace",
      "deploy",
      "--prod",
      "--frozen-lockfile",
      "--offline",
      "--ignore-scripts",
      deployed,
    ];
    execFileSync("pnpm", deployArgs, { cwd: options.root, stdio: "inherit" });

    const artifacts = {};
    for (const platform of options.platforms) {
      const base = `arbor-${options.version}-${platform}`;
      const bundle = join(staging, base);
      copyCommonBundleFiles(bundle, deployed, options.root);
      await resolveAndInstallNode({
        platform,
        options,
        bundleRuntimeDir: join(bundle, "runtime"),
        cachedShasums,
      });
      recordDeploymentBuild(bundle, build);
      const manifest = buildBundleReleaseManifest({
        version: options.version,
        head,
        dirty,
        allowUnreleased: options.allowUnreleased,
        packagingDigest,
        platform,
        buildId: build.buildId,
        l3Qualification,
      });
      writeJson(join(bundle, "RELEASE_MANIFEST.json"), manifest);
      assertReleaseBundleStructure(bundle);
      assertReleaseBundleClean(bundle);

      const archiveFilename = `${base}.tar.gz`;
      const archivePath = join(options.output, archiveFilename);
      if (existsSync(archivePath)) {
        throw new Error(`Release artifact already exists: ${archivePath}`);
      }
      execFileSync("tar", ["-czf", archivePath, "-C", staging, base], {
        stdio: "inherit",
      });
      const checksum = sha256File(archivePath);
      const shaFile = `${archiveFilename}.sha256`;
      writeFileSync(
        join(options.output, shaFile),
        `${checksum}  ${archiveFilename}\n`,
      );
      artifacts[platform] = {
        filename: archiveFilename,
        sha256: checksum,
        sha256File: shaFile,
        sizeBytes: statSync(archivePath).size,
        nodeVersion: `v${NODE_VERSION}`,
      };
    }

    const topManifest = buildReleaseManifest({
      version: options.version,
      head,
      dirty,
      allowUnreleased: options.allowUnreleased,
      artifacts,
      l3Qualification,
    });
    writeJson(join(options.output, "release-manifest.json"), topManifest);
    return topManifest;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const result = await packageRelease(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
