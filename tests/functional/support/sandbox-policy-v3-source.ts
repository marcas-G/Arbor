import {
  lstatSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { SandboxAuthorityBundleV3 } from "../../../packages/domain/src/index.js";

const reparsePoint = (stats: Stats) =>
  stats.isSymbolicLink() ||
  (((stats as typeof stats & { readonly attributes?: number }).attributes ??
    0) &
    0x400) !==
    0;

const artifactError = (path: string, classification: string) =>
  new Error(`synthetic D2 artifact ${path}: ${classification}`);

const lstatArtifact = (path: string) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return undefined;
    throw artifactError(path, "LstatFailed");
  }
};

export interface SandboxPolicyV3TestPair {
  readonly sourceIdentity: string;
  readonly bundleCanonicalJson: string;
  readonly highWaterCanonicalJson: string;
  readonly bundle: SandboxAuthorityBundleV3;
  readonly bundleDigest: string;
  readonly manifestBytes: Buffer;
  readonly signatureBytes: Buffer;
  readonly sourceArtifactBytes: Buffer;
  readonly binaryArtifactBytes: Buffer;
  readonly compilerArtifactBytes: Buffer;
  readonly controlArtifactBytes: Buffer;
}

export interface SandboxPolicyV3SyntheticArtifactPaths {
  readonly source: string;
  readonly binary: string;
  readonly manifest: string;
  readonly signature: string;
  readonly compiler: string;
  readonly control: string;
  readonly testControlRoot: string;
}

/** Test seam for the fixed-path installer. Existing files are adopted only
 * after exact-byte and file-kind checks; cleanup owns only newly created paths. */
export const installSandboxPolicyV3SyntheticArtifactsAtPaths = (
  pair: SandboxPolicyV3TestPair,
  paths: SandboxPolicyV3SyntheticArtifactPaths,
  applyPrivateAcl: (path: string, kind: "file" | "directory") => void = () =>
    undefined,
): (() => void) => {
  const files = [
    [paths.source, pair.sourceArtifactBytes],
    [paths.binary, pair.binaryArtifactBytes],
    [paths.manifest, pair.manifestBytes],
    [paths.signature, pair.signatureBytes],
    [paths.control, pair.controlArtifactBytes],
  ] as const;
  const existing = new Map<string, boolean>();

  // Validate every target before making any filesystem change.
  for (const [path, expected] of files) {
    const stats = lstatArtifact(path);
    if (stats === undefined) {
      existing.set(path, false);
      continue;
    }
    if (reparsePoint(stats) || !stats.isFile())
      throw artifactError(path, "ExistingTargetNotRegularFile");
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch {
      throw artifactError(path, "ExistingTargetUnreadable");
    }
    if (!bytes.equals(expected))
      throw artifactError(path, "ExistingTargetBytesMismatch");
    existing.set(path, true);
  }
  const compiler = lstatArtifact(paths.compiler);
  if (compiler === undefined || reparsePoint(compiler) || !compiler.isFile())
    throw artifactError(paths.compiler, "CompilerNotRegularFile");
  let compilerBytes: Buffer;
  try {
    compilerBytes = readFileSync(paths.compiler);
  } catch {
    throw artifactError(paths.compiler, "CompilerUnreadable");
  }
  if (!compilerBytes.equals(pair.compilerArtifactBytes))
    throw artifactError(paths.compiler, "CompilerBytesMismatch");

  const createdFiles: string[] = [];
  const createdDirectories: string[] = [];
  try {
    const requiredDirectories = [
      ...new Set(files.map(([path]) => dirname(path))),
    ];
    const missingDirectories = new Set<string>();
    for (const required of requiredDirectories) {
      let cursor = required;
      while (true) {
        const stats = lstatArtifact(cursor);
        if (stats !== undefined) {
          if (reparsePoint(stats) || !stats.isDirectory())
            throw artifactError(cursor, "ParentNotRegularDirectory");
          break;
        }
        missingDirectories.add(cursor);
        const parent = dirname(cursor);
        if (parent === cursor) throw artifactError(cursor, "NoExistingParent");
        cursor = parent;
      }
    }
    for (const directory of [...missingDirectories].sort(
      (left, right) => left.length - right.length,
    )) {
      mkdirSync(directory, { mode: 0o700 });
      createdDirectories.push(directory);
      if (directory === paths.testControlRoot)
        applyPrivateAcl(directory, "directory");
    }
    for (const [path, bytes] of files) {
      if (existing.get(path) === true) continue;
      writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
      createdFiles.push(path);
      applyPrivateAcl(path, "file");
    }
  } catch (error) {
    for (const path of createdFiles.reverse()) {
      try {
        unlinkSync(path);
      } catch {
        // Keep the setup error primary; the fixture's final cleanup reports
        // any path that could not be removed.
      }
    }
    for (const directory of createdDirectories.reverse()) {
      try {
        rmdirSync(directory);
      } catch {
        // Only exact test-created empty directories are eligible for cleanup.
      }
    }
    throw error;
  }
  return () => {
    const errors: unknown[] = [];
    for (const path of createdFiles.reverse()) {
      try {
        unlinkSync(path);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const directory of createdDirectories.reverse()) {
      try {
        rmdirSync(directory);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0)
      throw new AggregateError(errors, "synthetic artifact cleanup failed");
  };
};
