import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const SNAPSHOT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "coverage",
  ".venv",
  "venv",
  ".cache",
  ".turbo",
  ".parcel-cache",
]);

const MAX_TREE_ENTRIES = 60;
const MAX_SNAPSHOT_CHARS = 2500;
const MAX_SMALL_FILE_BYTES = 16_384;

const isContained = (rootReal: string, candidateReal: string): boolean => {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const readSmallContainedText = (
  rootReal: string,
  candidatePath: string,
): string | undefined => {
  let fd: number | undefined;
  try {
    const resolvedReal = realpathSync(candidatePath);
    if (!isContained(rootReal, resolvedReal)) return undefined;
    fd = openSync(
      resolvedReal,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_SMALL_FILE_BYTES) return undefined;
    return readFileSync(fd, "utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

const readGitBranchSummary = (rootReal: string): string | undefined => {
  const dotGitPath = join(rootReal, ".git");
  let gitDir = dotGitPath;
  const gitFileText = readSmallContainedText(rootReal, dotGitPath);
  if (gitFileText !== undefined) {
    const match = /^gitdir:\s*(.+)$/mu.exec(gitFileText);
    if (match?.[1] === undefined) return undefined;
    gitDir = resolve(rootReal, match[1].trim());
  }
  let gitDirReal: string;
  try {
    gitDirReal = realpathSync(gitDir);
  } catch {
    return undefined;
  }
  const headText = readSmallContainedText(gitDirReal, join(gitDirReal, "HEAD"));
  if (headText === undefined) return undefined;
  const trimmedHead = headText.trim();
  const refMatch = /^ref:\s*refs\/heads\/(.+)$/u.exec(trimmedHead);
  if (refMatch?.[1] !== undefined) {
    const branch = refMatch[1];
    const refFileText = readSmallContainedText(
      gitDirReal,
      join(gitDirReal, "refs", "heads", branch),
    );
    const shortSha =
      refFileText !== undefined ? refFileText.trim().slice(0, 12) : undefined;
    return shortSha !== undefined && shortSha.length > 0
      ? `branch=${branch} (${shortSha})`
      : `branch=${branch}`;
  }
  if (/^[0-9a-f]{7,64}$/iu.test(trimmedHead)) {
    return `detached=${trimmedHead.slice(0, 12)}`;
  }
  return undefined;
};

const collectShallowTree = (rootReal: string): ReadonlyArray<string> => {
  const collected: string[] = [];
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > 2 || collected.length >= MAX_TREE_ENTRIES) return;
    let entries: ReadonlyArray<import("node:fs").Dirent>;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const entry of entries) {
      if (collected.length >= MAX_TREE_ENTRIES) break;
      if (entry.isSymbolicLink() || SNAPSHOT_IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const rel =
        relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        collected.push(`${rel}/`);
        walk(join(dir, entry.name), rel, depth + 1);
      } else if (entry.isFile()) {
        collected.push(rel);
      }
    }
  };
  walk(rootReal, "", 1);
  return collected;
};

/** Build a compact, read-only workspace snapshot (`git` HEAD/branch + shallow
 * depth-2 tree) using direct `node:fs` calls (zero child_process, CWE-367 safe). */
export const buildWorkspaceEnvironmentSnapshot = (
  workspaceRoot: string,
): string | undefined => {
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return undefined;
  }
  const gitSummary = readGitBranchSummary(rootReal);
  const tree = collectShallowTree(rootReal);
  if (gitSummary === undefined && tree.length === 0) return undefined;

  const lines: string[] = ["[Workspace Environment Snapshot]"];
  if (gitSummary !== undefined) {
    lines.push(`git: ${gitSummary}`);
  }
  if (tree.length > 0) {
    lines.push("tree (depth <= 2):");
    for (const entry of tree) {
      lines.push(`  ${entry}`);
    }
    if (tree.length >= MAX_TREE_ENTRIES) {
      lines.push(`  ...(truncated at ${MAX_TREE_ENTRIES} entries)`);
    }
  }
  const rendered = lines.join("\n");
  return rendered.length > MAX_SNAPSHOT_CHARS
    ? `${rendered.slice(0, MAX_SNAPSHOT_CHARS - 20)}\n...(truncated)`
    : rendered;
};
