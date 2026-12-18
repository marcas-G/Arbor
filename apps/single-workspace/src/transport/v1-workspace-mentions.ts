import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  ResolvedContextMentionBlock,
  WorkspaceContextMention,
  WorkspaceCustomizationsResponse,
  WorkspaceMentionCandidate,
} from "@arbor/api-contracts";
import { discoverEnabledPluginSkillRoots } from "../settings/mcp-and-plugins.js";
import { makeSkillStateStore } from "../settings/skills-store.js";
import {
  defaultGlobalCustomizationRoots,
  discoverCustomSlashCommandsFromRoots,
  discoverProjectInstructionsFromRoot,
  discoverSkillsFromRoots,
  discoverSubagentProfilesFromRoots,
  isWorkspaceRootTrusted,
  type WorkspaceTrustOptions,
} from "../settings/workspace-customization-loader.js";
import {
  extractWorkspaceBoundaryPath,
  runSerializedSqlRead,
  type V1TransportConfig,
} from "./v1-transport-common.js";

const IGNORED_DIRS = new Set([
  ".git",
  ".arbor",
  ".dev-data",
  ".ci-tmp",
  ".test-results",
  ".functional-test-results",
  ".tooling",
  "corepack",
  "pnpm-home",
  "pnpm-store",
  "node_modules",
  "dist",
  ".turbo",
  ".next",
  "coverage",
  ".cache",
]);

const isAlwaysIgnoredMentionEntry = (name: string): boolean =>
  IGNORED_DIRS.has(name) || name.startsWith(".arbor");
const MAX_MENTION_CANDIDATES = 40;
const MAX_MENTION_FILE_BYTES = 32 * 1024;
const MAX_GIT_POINTER_BYTES = 4096;

const isWithinRoot = (rootReal: string, candidateReal: string): boolean => {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export const dataDirOf = (config: V1TransportConfig): string =>
  config.databaseFile !== undefined &&
  config.databaseFile.length > 0 &&
  config.databaseFile !== ":memory:" &&
  !config.databaseFile.startsWith("file::memory:")
    ? dirname(resolve(config.databaseFile))
    : resolve(process.env.ARBOR_DATA_DIR ?? ".arbor-data");

export const resolveWorkspaceHostRoot = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<{ readonly exists: boolean; readonly root: string | undefined }> => {
  if (config.sql === undefined) return { exists: true, root: undefined };
  const rows = await runSerializedSqlRead(
    config.sql,
    config.sql.unsafe<{
      resource_boundary: string;
      root_resource_boundary: string | null;
    }>(
      `SELECT w.resource_boundary, rw.resource_boundary AS root_resource_boundary
       FROM workspaces w
       LEFT JOIN projects p ON p.project_id = w.project_id
       LEFT JOIN workspaces rw ON rw.workspace_id = p.root_workspace_id
       WHERE w.workspace_id = ?`,
      [workspaceId],
    ),
  );
  if (rows.length === 0) return { exists: false, root: undefined };
  const raw = rows[0]?.resource_boundary;
  if (typeof raw !== "string") return { exists: true, root: undefined };
  const rawPath = extractWorkspaceBoundaryPath(raw);
  if (rawPath === undefined) return { exists: true, root: undefined };
  if (isAbsolute(rawPath)) return { exists: true, root: resolve(rawPath) };
  const rootPath = extractWorkspaceBoundaryPath(
    rows[0]?.root_resource_boundary,
  );
  if (rootPath !== undefined && isAbsolute(rootPath)) {
    const resolvedRoot = resolve(rootPath);
    const candidate = resolve(resolvedRoot, rawPath);
    if (isWithinRoot(resolvedRoot, candidate)) {
      return { exists: true, root: candidate };
    }
  }
  return { exists: true, root: undefined };
};

export const collectWorkspaceMentionCandidates = (
  workspaceRoot: string,
  query: string,
): ReadonlyArray<WorkspaceMentionCandidate> => {
  const normalizedQuery = query.trim().toLowerCase();
  const candidates: WorkspaceMentionCandidate[] = [];

  const gitShortcuts: ReadonlyArray<WorkspaceMentionCandidate> = [
    {
      kind: "git_diff",
      label: "@git:diff",
      description: "Uncommitted git diff in current workspace",
    },
    {
      kind: "git_status",
      label: "@git:status",
      description: "Current branch and working tree status",
    },
  ];
  for (const shortcut of gitShortcuts) {
    if (
      normalizedQuery.length === 0 ||
      shortcut.label.toLowerCase().includes(normalizedQuery) ||
      "git".includes(normalizedQuery)
    ) {
      candidates.push(shortcut);
    }
  }

  if (!existsSync(workspaceRoot)) return candidates;
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return candidates;
  }

  const includeDotEntries =
    normalizedQuery.startsWith(".") || normalizedQuery.includes("/.");

  const queue: Array<{ dir: string; depth: number }> = [
    { dir: rootReal, depth: 0 },
  ];
  let visited = 0;

  while (
    queue.length > 0 &&
    candidates.length < MAX_MENTION_CANDIDATES &&
    visited < 1500
  ) {
    const current = queue.shift();
    if (current === undefined || current.depth > 6) continue;
    let entries: ReadonlyArray<import("node:fs").Dirent>;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (entry.isSymbolicLink()) continue;
      if (isAlwaysIgnoredMentionEntry(entry.name)) continue;
      if (!includeDotEntries && entry.name.startsWith(".")) continue;
      const fullPath = join(current.dir, entry.name);
      const relPath = relative(rootReal, fullPath).replaceAll("\\", "/");
      if (
        normalizedQuery.length === 0 ||
        relPath.toLowerCase().includes(normalizedQuery)
      ) {
        candidates.push({
          kind: entry.isDirectory() ? "folder" : "file",
          path: relPath,
          label: `@${relPath}`,
        });
        if (candidates.length >= MAX_MENTION_CANDIDATES) break;
      }
      if (entry.isDirectory() && current.depth < 6) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }

  return candidates;
};

const readBoundedTextFile = (
  targetPath: string,
  maxBytes: number,
): string | null => {
  let fd: number;
  try {
    fd = openSync(
      targetPath,
      constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (constants.O_NOFOLLOW ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const buf = Buffer.alloc(Math.min(Math.max(st.size, 0), maxBytes));
    const bytesRead = readSync(fd, buf, 0, buf.byteLength, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
};

const resolveGitMentionBlock = (
  rootReal: string,
  mention: WorkspaceContextMention,
): ResolvedContextMentionBlock => {
  try {
    const gitDirCandidate = join(rootReal, ".git");
    let headText = "(not a git repository)";
    if (existsSync(gitDirCandidate)) {
      const lstat = lstatSync(gitDirCandidate);
      if (!lstat.isSymbolicLink()) {
        const stat = statSync(gitDirCandidate);
        let resolvedGitDir: string | null = null;
        if (stat.isDirectory()) {
          resolvedGitDir = gitDirCandidate;
        } else if (stat.isFile()) {
          const ptr = readBoundedTextFile(
            gitDirCandidate,
            MAX_GIT_POINTER_BYTES,
          )?.trim();
          const m = ptr !== undefined ? /^gitdir:\s*(.+)$/u.exec(ptr) : null;
          if (m !== null) {
            const candidateDir = resolve(rootReal, (m[1] ?? "").trim());
            if (isWithinRoot(rootReal, candidateDir)) {
              if (existsSync(candidateDir)) {
                const realGitDir = realpathSync(candidateDir);
                if (isWithinRoot(rootReal, realGitDir)) {
                  resolvedGitDir = realGitDir;
                }
              } else {
                resolvedGitDir = candidateDir;
              }
            }
          }
        }
        if (resolvedGitDir !== null) {
          const headFile = join(resolvedGitDir, "HEAD");
          if (existsSync(headFile)) {
            const headReal = realpathSync(headFile);
            if (isWithinRoot(rootReal, headReal)) {
              const rawHead = readBoundedTextFile(
                headReal,
                MAX_GIT_POINTER_BYTES,
              )?.trim();
              if (rawHead !== undefined) {
                headText = rawHead.startsWith("ref: ")
                  ? `Branch: ${rawHead.slice(5)}`
                  : `HEAD: ${rawHead.slice(0, 12)}`;
              }
            }
          }
        }
      }
    }
    const topFiles = readdirSync(rootReal)
      .filter((name) => !isAlwaysIgnoredMentionEntry(name))
      .sort()
      .slice(0, 40)
      .join(", ");
    const content =
      mention.kind === "git_status"
        ? `${headText}\nWorkspace top-level entries: ${topFiles}`
        : `${headText}\n(Inspect live working-tree diff inside sandbox via \`shell\` \`git diff\` or \`read\`.)`;
    return { mention, content, truncated: false };
  } catch {
    return {
      mention,
      content: "(git metadata unavailable in this workspace)",
      truncated: false,
    };
  }
};

export const resolveWorkspaceMentions = (
  workspaceRoot: string,
  mentions: ReadonlyArray<WorkspaceContextMention>,
): ReadonlyArray<ResolvedContextMentionBlock> => {
  if (!existsSync(workspaceRoot)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return [];
  }
  const blocks: ResolvedContextMentionBlock[] = [];
  for (const mention of mentions.slice(0, 12)) {
    if (mention.kind === "git_diff" || mention.kind === "git_status") {
      blocks.push(resolveGitMentionBlock(rootReal, mention));
      continue;
    }

    if (typeof mention.path !== "string" || mention.path.length === 0) continue;
    const candidate = resolve(rootReal, mention.path);
    if (!existsSync(candidate)) continue;
    try {
      if (lstatSync(candidate).isSymbolicLink()) continue;
      const candidateReal = realpathSync(candidate);
      if (!isWithinRoot(rootReal, candidateReal)) continue;
      if (mention.kind === "folder") {
        const listing = readdirSync(candidateReal)
          .filter((name) => !isAlwaysIgnoredMentionEntry(name))
          .sort()
          .slice(0, 120)
          .join("\n");
        blocks.push({ mention, content: listing, truncated: false });
      } else {
        const fd = openSync(
          candidateReal,
          constants.O_RDONLY |
            (constants.O_NONBLOCK ?? 0) |
            (constants.O_NOFOLLOW ?? 0),
        );
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile()) continue;
          const buf = readFileSync(fd);
          const truncated = buf.byteLength > MAX_MENTION_FILE_BYTES;
          const text = truncated
            ? `${buf.subarray(0, MAX_MENTION_FILE_BYTES).toString("utf8")}\n[truncated]`
            : buf.toString("utf8");
          blocks.push({ mention, content: text, truncated });
        } finally {
          closeSync(fd);
        }
      }
    } catch {
      // Skip unreadable mention
    }
  }
  return blocks;
};

export const buildWorkspaceCustomizations = (
  workspaceId: string,
  workspaceRoot: string | undefined,
  trustOptions?: WorkspaceTrustOptions,
  hostConfigDir?: string,
): WorkspaceCustomizationsResponse => {
  const defaults = defaultGlobalCustomizationRoots();
  const trustedWorkspaceRoot =
    workspaceRoot !== undefined &&
    isWorkspaceRootTrusted(workspaceRoot, trustOptions)
      ? workspaceRoot
      : undefined;
  const pluginSkillRoots = discoverEnabledPluginSkillRoots({
    ...(hostConfigDir !== undefined ? { hostConfigDir } : {}),
    ...(trustedWorkspaceRoot !== undefined
      ? { workspaceRoot: trustedWorkspaceRoot }
      : {}),
  }).map((entry) => ({
    rootDir: entry.rootDir,
    scope: "global" as const,
  }));
  const disabledSkills =
    hostConfigDir !== undefined
      ? makeSkillStateStore(hostConfigDir).disabledIds()
      : new Set<string>();
  const skills = discoverSkillsFromRoots([
    ...pluginSkillRoots,
    ...defaults.skillRoots.map((rootDir) => ({
      rootDir,
      scope: "global" as const,
    })),
    ...(trustedWorkspaceRoot !== undefined
      ? [
          {
            rootDir: join(trustedWorkspaceRoot, ".claude", "skills"),
            scope: "workspace" as const,
          },
          {
            rootDir: join(trustedWorkspaceRoot, ".arbor", "skills"),
            scope: "workspace" as const,
          },
        ]
      : []),
  ]).filter((skill) => !disabledSkills.has(skill.skillId));
  const customCommands = discoverCustomSlashCommandsFromRoots([
    ...defaults.commandRoots.map((rootDir) => ({
      rootDir,
      scope: "global" as const,
    })),
    ...(trustedWorkspaceRoot !== undefined
      ? [
          {
            rootDir: join(trustedWorkspaceRoot, ".arbor", "commands"),
            scope: "workspace" as const,
          },
        ]
      : []),
  ]);
  const subagentProfiles = discoverSubagentProfilesFromRoots([
    ...defaults.agentRoots,
    ...(trustedWorkspaceRoot !== undefined
      ? [join(trustedWorkspaceRoot, ".arbor", "agents")]
      : []),
  ]);
  const projectInstructions =
    workspaceRoot !== undefined
      ? discoverProjectInstructionsFromRoot(workspaceRoot, trustOptions)
      : [];

  return {
    workspaceId,
    skills: skills.map((s) => ({
      skillId: s.skillId,
      name: s.name,
      description: s.description,
      scope: s.scope,
      references: s.references,
    })),
    customCommands: customCommands.map((c) => ({
      name: c.name,
      description: c.description,
      template: c.template,
      scope: c.scope,
    })),
    subagentProfiles: subagentProfiles.map((p) => ({
      name: p.name,
      description: p.description,
    })),
    projectInstructions: projectInstructions.map((d) => ({
      relativePath: d.relativePath,
      sourceKind: d.sourceKind,
      ...(d.paths !== undefined ? { paths: d.paths } : {}),
    })),
  };
};
