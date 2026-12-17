import { createHash } from "node:crypto";
import {
  closeSync,
  type Dirent,
  existsSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { join } from "node:path";

const IGNORED_TREE_ENTRIES = new Set([
  ".git",
  ".arbor",
  ".blobs",
  ".dev-data",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  "target",
  "dist",
  "build",
  ".next",
  "coverage",
  ".cache",
  ".turbo",
  ".direnv",
]);

const isIgnoredRuntimeArtifact = (name: string): boolean =>
  IGNORED_TREE_ENTRIES.has(name) ||
  /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/iu.test(name);

const MAX_SCAN_FILES = 10_000;
const MAX_HASH_FILE_BYTES = 256 * 1024;

const hashFileEntry = (fullPath: string): string => {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(fullPath, openFlags);
    const st = fstatSync(fd);
    if (!st.isFile()) return `nonfile:${st.mode}`;
    if (st.size <= MAX_HASH_FILE_BYTES) {
      const content = readFileSync(fd);
      const digest = createHash("sha256").update(content).digest("hex");
      return `f:${st.size}:${digest}`;
    }
    return `f:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      try {
        return `l:${readlinkSync(fullPath)}`;
      } catch {
        return "missing";
      }
    }
    return "missing";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure on best-effort digest scan
      }
    }
  }
};

/**
 * Deterministic content-addressed workspace changeset digest (`sha256:...`).
 * Pure filesystem walk using fd-backed fstat/read (TOCTOU-safe, zero
 * subprocesses, SandboxProcessPort-boundary safe) across Git and non-Git trees.
 */
export const computeWorkspaceChangesetDigest = (
  treePath: string,
): string | null => {
  let rootDirents: Dirent[];
  try {
    rootDirents = readdirSync(treePath, {
      withFileTypes: true,
      encoding: "utf8",
    });
  } catch {
    return null;
  }
  const hash = createHash("sha256");
  let fileCount = 0;
  const entries: string[] = [];

  const walk = (dir: string, relPrefix: string, preloaded?: Dirent[]): void => {
    if (fileCount >= MAX_SCAN_FILES) return;
    let dirents: Dirent[];
    if (preloaded !== undefined) {
      dirents = preloaded;
    } else {
      try {
        dirents = readdirSync(dir, { withFileTypes: true, encoding: "utf8" });
      } catch {
        return;
      }
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (fileCount >= MAX_SCAN_FILES) return;
      if (isIgnoredRuntimeArtifact(dirent.name)) continue;
      const rel =
        relPrefix.length === 0 ? dirent.name : `${relPrefix}/${dirent.name}`;
      const full = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(full, rel);
      } else if (dirent.isFile() || dirent.isSymbolicLink()) {
        fileCount += 1;
        entries.push(`${rel}=${hashFileEntry(full)}`);
      }
    }
  };
  walk(treePath, "", rootDirents);
  hash.update(`fs:count=${fileCount}\0`);
  for (const item of entries) {
    hash.update(`${item}\0`);
  }
  return `sha256:${hash.digest("hex")}`;
};

/**
 * Safely auto-detects fast, deterministic Phase 0 preflight commands for
 * small/single-package repositories. Skips root-wide test suites in multi-
 * package monorepos (`pnpm-workspace.yaml` / `lerna.json`) so Phase 1
 * IndependentVerifier can run targeted checks for changed modules instead of
 * timing out on full-monorepo runs.
 */
export const detectSafePreflightCommands = (
  treePath: string,
): ReadonlyArray<string> => {
  if (!existsSync(treePath)) return [];
  const isMonorepo =
    existsSync(join(treePath, "pnpm-workspace.yaml")) ||
    existsSync(join(treePath, "lerna.json"));
  if (isMonorepo) return [];

  try {
    const pkg = JSON.parse(
      readFileSync(join(treePath, "package.json"), "utf8"),
    ) as {
      readonly scripts?: Record<string, unknown>;
    };
    const scripts = pkg.scripts ?? {};
    const runner = existsSync(join(treePath, "pnpm-lock.yaml"))
      ? "pnpm"
      : existsSync(join(treePath, "yarn.lock"))
        ? "yarn"
        : "npm run";
    const cmds: string[] = [];
    if (
      typeof scripts.typecheck === "string" &&
      scripts.typecheck.trim().length > 0
    ) {
      cmds.push(
        runner === "npm run" ? "npm run typecheck" : `${runner} typecheck`,
      );
    }
    if (
      typeof scripts.test === "string" &&
      scripts.test.trim().length > 0 &&
      !scripts.test.includes("no test specified")
    ) {
      cmds.push(runner === "npm run" ? "npm test" : `${runner} test`);
    }
    if (cmds.length > 0) return cmds;
  } catch {
    // Missing or invalid package.json — check other ecosystems below.
  }
  if (existsSync(join(treePath, "go.mod"))) {
    return ["go test ./..."];
  }
  if (existsSync(join(treePath, "Cargo.toml"))) {
    return ["cargo test"];
  }
  if (
    (existsSync(join(treePath, "pytest.ini")) ||
      existsSync(join(treePath, "pyproject.toml"))) &&
    (existsSync(join(treePath, "tests")) || existsSync(join(treePath, "test")))
  ) {
    return ["pytest -q"];
  }
  return [];
};
