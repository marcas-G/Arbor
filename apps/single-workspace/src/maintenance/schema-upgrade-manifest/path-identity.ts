import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import {
  validateProtectedDirectory,
  validateProtectedFile,
} from "@arbor/persistence-sqlite";
import {
  normalizePath,
  refuse,
  type SchemaUpgradePathIdentity,
} from "./types.js";

const rejectReparseComponents = (path: string): void => {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  const parts = absolute.slice(root.length).split(/[\\/]/u).filter(Boolean);
  let current = root;
  if (!existsSync(current)) refuse(`path root is unavailable: ${path}`);
  for (const part of parts) {
    current = join(current, part);
    if (!existsSync(current)) continue;
    let stat: ReturnType<typeof lstatSync> | undefined;
    try {
      stat = lstatSync(current);
    } catch {
      refuse(`could not inspect path component: ${current}`);
    }
    const componentStat =
      stat ?? refuse(`could not inspect path component: ${current}`);
    if (componentStat.isSymbolicLink())
      refuse(`reparse path component is refused: ${current}`);
  }
};

export const canonicalExistingPath = (input: string): string => {
  if (!isAbsolute(input) || input.startsWith("file:")) {
    refuse("database and evidence paths must be absolute filesystem paths");
  }
  rejectReparseComponents(input);
  const canonical = realpathSync.native(input);
  if (normalizePath(resolve(input)) !== normalizePath(canonical)) {
    refuse(`non-canonical path is refused: ${input}`);
  }
  return canonical;
};

export const canonicalNewPath = (input: string): string => {
  if (!isAbsolute(input) || input.startsWith("file:")) {
    refuse("new artifact paths must be absolute filesystem paths");
  }
  const resolved = resolve(input);
  rejectReparseComponents(dirname(resolved));
  if (existsSync(resolved)) refuse(`new artifact already exists: ${input}`);
  const parent = realpathSync.native(dirname(resolved));
  if (normalizePath(parent) !== normalizePath(dirname(resolved))) {
    refuse(`new artifact parent is not canonical: ${input}`);
  }
  if (!validateProtectedDirectory(parent)) {
    refuse(
      `new artifact parent does not meet the P39 owner/ACL profile: ${parent}`,
    );
  }
  return join(parent, basename(resolved));
};

export const reserveNewFile = (filename: string): SchemaUpgradePathIdentity => {
  try {
    const descriptor = openSync(filename, "wx", 0o600);
    fsyncSync(descriptor);
    closeSync(descriptor);
  } catch (cause) {
    refuse(`exclusive artifact creation failed: ${String(cause)}`);
  }
  return existingPathIdentity(filename);
};

export const existingPathIdentity = (
  input: string,
): SchemaUpgradePathIdentity => {
  const canonicalPath = canonicalExistingPath(input);
  const stat = statSync(canonicalPath, { bigint: true });
  if (
    !stat.isFile() ||
    stat.dev === 0n ||
    stat.ino === 0n ||
    stat.nlink !== 1n ||
    !validateProtectedDirectory(dirname(canonicalPath)) ||
    !validateProtectedFile(canonicalPath)
  ) {
    refuse(`file identity/owner/ACL validation failed: ${input}`);
  }
  return {
    canonicalPath,
    file: { device: stat.dev.toString(), fileId: stat.ino.toString() },
  };
};

export const assertDistinctPaths = (
  values: ReadonlyArray<readonly [string, SchemaUpgradePathIdentity | null]>,
): void => {
  for (let left = 0; left < values.length; left += 1) {
    const [leftName, leftIdentity] = values[left] ?? ["", null];
    if (leftIdentity === null) continue;
    for (let right = left + 1; right < values.length; right += 1) {
      const [rightName, rightIdentity] = values[right] ?? ["", null];
      if (rightIdentity === null) continue;
      if (
        normalizePath(leftIdentity.canonicalPath) ===
          normalizePath(rightIdentity.canonicalPath) ||
        (leftIdentity.file.device === rightIdentity.file.device &&
          leftIdentity.file.fileId === rightIdentity.file.fileId)
      ) {
        refuse(`${leftName} and ${rightName} resolve to the same file`);
      }
    }
  }
};

export const sameIdentity = (
  left: SchemaUpgradePathIdentity,
  right: SchemaUpgradePathIdentity,
): boolean =>
  normalizePath(left.canonicalPath) === normalizePath(right.canonicalPath) &&
  left.file.device === right.file.device &&
  left.file.fileId === right.file.fileId;
