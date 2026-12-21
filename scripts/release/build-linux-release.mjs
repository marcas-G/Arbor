#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CLI_SCRIPT_FILES,
  currentBuild,
  recordBuild,
  recordDeploymentBuild,
  sourceFingerprint,
} from "../cli/user-runtime.mjs";
import { resolveAndInstallNode } from "./build-linux-release-node.mjs";
import { generateCycloneDxSbom } from "./generate-sbom.mjs";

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
  "@arbor/sandbox-windows",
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

const isAllowedBundleSourceTs = (relPath) =>
  ALLOWED_BUNDLE_SRC_TS.has(relPath) ||
  /\/node_modules\/@arbor\/sandbox-native-posix\/src\/index\.ts$/u.test(
    relPath,
  );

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

export function normalizeBundlePermissions(rootDir) {
  const walk = (entryPath) => {
    const info = lstatSync(entryPath);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      chmodSync(entryPath, (info.mode | 0o555) & ~0o022);
      for (const child of readdirSync(entryPath)) {
        walk(join(entryPath, child));
      }
      return;
    }
    const execBit = (info.mode & 0o100) !== 0 ? 0o111 : 0;
    chmodSync(entryPath, (info.mode | 0o444 | execBit) & ~0o022);
  };
  walk(rootDir);
}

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
        !isAllowedBundleSourceTs(relPath)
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
  ...CLI_SCRIPT_FILES,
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
    ".arbor/testing/core-capability/evidence/real-provider",
  );
  let evidenceFiles = [];
  try {
    evidenceFiles = readdirSync(dir)
      .filter((name) => /-L3-REAL-.*\.json$/u.test(name))
      .sort()
      .map((name) => relative(root, join(dir, name)).replaceAll("\\", "/"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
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

export const ARBOR_BIN_WRAPPER = `#!/bin/sh
set -eu
case "\${ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK:-}" in
  1|true|TRUE|True)
    printf '%s\\n' 'arbor blocked: ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1 is forbidden in production release bundles.' >&2
    exit 2
    ;;
esac
export ARBOR_PRODUCTION_BUNDLE=1
SOURCE="$0"
while [ -L "$SOURCE" ]; do
  DIR=$(CDPATH= cd -- "$(dirname -- "$SOURCE")" && pwd) || exit 1
  TARGET=$(readlink "$SOURCE") || exit 1
  case "$TARGET" in
    /*) SOURCE="$TARGET" ;;
    *) SOURCE="$DIR/$TARGET" ;;
  esac
done
ARBOR_INSTALL_ROOT=$(CDPATH= cd -- "$(dirname -- "$SOURCE")/.." && pwd) || exit 1
exec "$ARBOR_INSTALL_ROOT/runtime/bin/node" "$ARBOR_INSTALL_ROOT/scripts/cli/start-user.mjs" "$@"
`;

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
  mkdirSync(join(bundle, "scripts/cli"), { recursive: true });
  for (const script of CLI_SCRIPT_FILES) {
    copyFileSync(join(root, script), join(bundle, script));
  }
  for (const name of PROVENANCE_FILES) {
    mkdirSync(dirname(join(bundle, name)), { recursive: true });
    copyFileSync(join(root, name), join(bundle, name));
  }
  copyFileSync(join(root, "LICENSE"), join(bundle, "LICENSE"));
  mkdirSync(join(bundle, "bin"), { recursive: true });
  writeFileSync(join(bundle, "bin/arbor"), ARBOR_BIN_WRAPPER, { mode: 0o755 });
}

const defaultRunPnpmDeploy = (args, cwd) => {
  try {
    const out = execFileSync("pnpm", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (out) process.stdout.write(out);
  } catch (error) {
    if (error?.stdout) process.stdout.write(String(error.stdout));
    if (error?.stderr) process.stderr.write(String(error.stderr));
    throw error;
  }
};

const isPnpmNoOfflineMetaError = (error) => {
  const combined = [error?.stdout, error?.stderr, error?.message]
    .filter((part) => part !== undefined && part !== null)
    .map((part) => String(part))
    .join("\n");
  return combined.includes("ERR_PNPM_NO_OFFLINE_META");
};

export function deployWorkspaceProd(
  root,
  deployed,
  runPnpm = defaultRunPnpmDeploy,
) {
  const buildArgs = (modeFlag) => [
    "--filter",
    "@arbor/single-workspace",
    "deploy",
    "--prod",
    "--frozen-lockfile",
    modeFlag,
    "--ignore-scripts",
    deployed,
  ];
  try {
    runPnpm(buildArgs("--offline"), root);
    return { mode: "offline" };
  } catch (error) {
    if (!isPnpmNoOfflineMetaError(error)) {
      throw error;
    }
    rmSync(deployed, { recursive: true, force: true });
    runPnpm(buildArgs("--prefer-offline"), root);
    return { mode: "prefer-offline" };
  }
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
        const base = `arbor-${options.version}-${platform}`;
        const filename = `${base}.tar.gz`;
        const sbom = `${base}.sbom.cdx.json`;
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
            sbom,
            sbomSha256File: `${sbom}.sha256`,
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
    deployWorkspaceProd(options.root, deployed);

    const artifacts = {};
    const sha256Entries = [];
    for (const platform of options.platforms) {
      const base = `arbor-${options.version}-${platform}`;
      const bundle = join(staging, base);
      copyCommonBundleFiles(bundle, deployed, options.root);
      await resolveAndInstallNode({
        platform,
        options,
        bundleRuntimeDir: join(bundle, "runtime"),
        cachedShasums,
        nodeVersion: NODE_VERSION,
        nodeDistBaseUrl: NODE_DIST_BASE_URL,
        parseNodeShasums,
        sha256File,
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
      normalizeBundlePermissions(bundle);

      const archiveFilename = `${base}.tar.gz`;
      const archivePath = join(options.output, archiveFilename);
      if (existsSync(archivePath)) {
        throw new Error(`Release artifact already exists: ${archivePath}`);
      }
      const sbomFilename = `${base}.sbom.cdx.json`;
      const sbomPath = join(options.output, sbomFilename);
      if (existsSync(sbomPath)) {
        throw new Error(`Release SBOM already exists: ${sbomPath}`);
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
      sha256Entries.push({ checksum, filename: archiveFilename });

      const sbom = generateCycloneDxSbom({
        bundleDir: bundle,
        version: options.version,
        commit: head,
        platform,
        nodeVersion: NODE_VERSION,
      });
      writeJson(sbomPath, sbom);
      const sbomChecksum = sha256File(sbomPath);
      const sbomShaFile = `${sbomFilename}.sha256`;
      writeFileSync(
        join(options.output, sbomShaFile),
        `${sbomChecksum}  ${sbomFilename}\n`,
      );
      sha256Entries.push({ checksum: sbomChecksum, filename: sbomFilename });

      artifacts[platform] = {
        filename: archiveFilename,
        sha256: checksum,
        sha256File: shaFile,
        sbom: sbomFilename,
        sbomSha256: sbomChecksum,
        sbomSha256File: sbomShaFile,
        sizeBytes: statSync(archivePath).size,
        nodeVersion: `v${NODE_VERSION}`,
      };
    }

    sha256Entries.sort((a, b) =>
      a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0,
    );
    writeFileSync(
      join(options.output, "SHA256SUMS"),
      `${sha256Entries.map((e) => `${e.checksum}  ${e.filename}`).join("\n")}\n`,
    );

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
