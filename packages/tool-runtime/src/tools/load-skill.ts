import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Effect } from "effect";
import { boundedJsonObservation } from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";

const SKILL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const MAX_SKILL_BYTES = 64 * 1024;
const REFERENCE_SUBDIRS = ["references", "examples", "scripts"] as const;

export interface ParsedSkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly body: string;
}

export const parseSkillFrontmatter = (
  markdown: string,
): ParsedSkillFrontmatter => {
  const normalized = markdown.replace(/^\uFEFF/u, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(normalized);
  if (match === null) {
    return { body: normalized.trim() };
  }
  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").trim();
  let name: string | undefined;
  let description: string | undefined;
  for (const line of frontmatter.split(/\r?\n/u)) {
    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) continue;
    const rawKey = line.slice(0, colonIndex).trim();
    if (!/^[a-zA-Z0-9_-]+$/u.test(rawKey)) continue;
    const key = rawKey.toLowerCase();
    const rawVal = line
      .slice(colonIndex + 1)
      .trim()
      .replace(/^["']|["']$/gu, "")
      .trim();
    if (key === "name" && rawVal.length > 0) name = rawVal;
    if (key === "description" && rawVal.length > 0) description = rawVal;
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    body,
  };
};

const isContainedWithin = (rootDir: string, candidate: string): boolean => {
  const rel = relative(rootDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const listReferenceFiles = (skillDirReal: string): ReadonlyArray<string> => {
  const collected: string[] = [];
  for (const sub of REFERENCE_SUBDIRS) {
    const subPath = join(skillDirReal, sub);
    if (!existsSync(subPath)) continue;
    try {
      const subStat = lstatSync(subPath);
      if (subStat.isSymbolicLink() || !subStat.isDirectory()) continue;
      for (const entry of readdirSync(subPath, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const full = resolve(subPath, entry.name);
        if (isContainedWithin(skillDirReal, full)) {
          collected.push(`${sub}/${entry.name}`);
        }
        if (collected.length >= 64) return collected.sort();
      }
    } catch {
      // Skip unreadable optional subdirs
    }
  }
  return collected.sort();
};

const readBoundedSkillFile = (
  filePath: string,
): { readonly text: string; readonly truncated: boolean } => {
  const fd = openSync(
    filePath,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error("SKILL.md is not a regular file");
    }
    const buffer = Buffer.alloc(MAX_SKILL_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readSync(
        fd,
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        null,
      );
      if (count === 0) break;
      bytesRead += count;
    }
    if (bytesRead <= MAX_SKILL_BYTES) {
      return {
        text: buffer.subarray(0, bytesRead).toString("utf8"),
        truncated: false,
      };
    }
    return {
      text: `${buffer.subarray(0, MAX_SKILL_BYTES).toString("utf8")}\n[truncated at ${MAX_SKILL_BYTES} bytes]`,
      truncated: true,
    };
  } finally {
    closeSync(fd);
  }
};

export interface LoadSkillExecutorOptions {
  readonly extraSkillRoots?: ReadonlyArray<string>;
  readonly resolveExtraSkillRoots?: (
    workspaceRoot?: string,
  ) => ReadonlyArray<string>;
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
  readonly isSkillEnabled?: (skillId: string) => boolean;
}

const defaultGlobalSkillRoots = (): ReadonlyArray<string> => {
  const roots: string[] = [];
  const xdgConfig =
    process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim() !== ""
      ? resolve(process.env.XDG_CONFIG_HOME)
      : join(homedir(), ".config");
  roots.push(join(xdgConfig, "arbor", "skills"));
  if (process.env.ARBOR_DATA_DIR && process.env.ARBOR_DATA_DIR.trim() !== "") {
    roots.push(join(resolve(process.env.ARBOR_DATA_DIR), "skills"));
  }
  return roots;
};

/** Built-in ReadOnly tool `load_skill@1`: progressively loads a discovered
 * skill's `SKILL.md` body and optional reference inventory without escaping
 * the skill directory or widening tool permissions. */
export const makeLoadSkillExecutor = (
  options: LoadSkillExecutorOptions = {},
): ToolExecutor => ({
  name: "load_skill",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync((): ToolExecutionResult => {
      let parsedArgs: {
        readonly skillId?: unknown;
        readonly includeReferences?: unknown;
      };
      try {
        parsedArgs = JSON.parse(intent.argumentsJson) as {
          readonly skillId?: unknown;
          readonly includeReferences?: unknown;
        };
      } catch {
        const payload = { error: "invalid JSON arguments for load_skill" };
        return {
          settlement: { _tag: "Success" },
          observation: boundedJsonObservation(
            () => ({ value: payload, truncated: false }),
            { fullRawText: JSON.stringify(payload) },
          ),
          resultRef: null,
        };
      }
      const skillId =
        typeof parsedArgs.skillId === "string" ? parsedArgs.skillId.trim() : "";
      const includeReferences = parsedArgs.includeReferences !== false;
      if (!SKILL_ID_PATTERN.test(skillId)) {
        const payload = {
          error:
            "invalid skillId; must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/",
          skillId,
        };
        return {
          settlement: { _tag: "Success" },
          observation: boundedJsonObservation(
            () => ({ value: payload, truncated: false }),
            { fullRawText: JSON.stringify(payload) },
          ),
          resultRef: null,
        };
      }

      if (options.isSkillEnabled?.(skillId) === false) {
        const payload = {
          error: `skill is disabled: ${skillId}`,
          skillId,
        };
        return {
          settlement: { _tag: "Success" },
          observation: boundedJsonObservation(
            () => ({ value: payload, truncated: false }),
            { fullRawText: JSON.stringify(payload) },
          ),
          resultRef: null,
        };
      }

      const workspaceMount = sandbox.mounts?.find(
        (mount) => mount.ref === "workspace",
      );
      const workspaceRoot = workspaceMount?.rootPath ?? sandbox.rootPath;
      const trustedWorkspaceRoot =
        workspaceRoot !== undefined &&
        workspaceRoot.length > 0 &&
        options.isWorkspaceRootTrusted?.(workspaceRoot) === true
          ? workspaceRoot
          : undefined;
      const searchRoots: string[] = [];
      if (trustedWorkspaceRoot !== undefined) {
        searchRoots.push(
          join(trustedWorkspaceRoot, ".arbor", "skills"),
          join(trustedWorkspaceRoot, ".claude", "skills"),
        );
      }
      if (options.extraSkillRoots !== undefined) {
        searchRoots.push(...options.extraSkillRoots);
      }
      searchRoots.push(...defaultGlobalSkillRoots());
      if (options.resolveExtraSkillRoots !== undefined) {
        searchRoots.push(
          ...options.resolveExtraSkillRoots(trustedWorkspaceRoot),
        );
      }

      for (const rootDir of searchRoots) {
        if (!existsSync(rootDir)) continue;
        try {
          const rootReal = realpathSync(rootDir);
          const candidateDir = resolve(rootReal, skillId);
          if (!existsSync(candidateDir)) continue;
          const candidateDirReal = realpathSync(candidateDir);
          if (!isContainedWithin(rootReal, candidateDirReal)) continue;
          const skillFile = join(candidateDirReal, "SKILL.md");
          if (!existsSync(skillFile)) continue;
          const skillFileReal = realpathSync(skillFile);
          if (!isContainedWithin(candidateDirReal, skillFileReal)) continue;

          const { text, truncated } = readBoundedSkillFile(skillFileReal);
          const parsed = parseSkillFrontmatter(text);
          const references = includeReferences
            ? listReferenceFiles(candidateDirReal)
            : [];
          const result = {
            skillId,
            name: parsed.name ?? skillId,
            description: parsed.description ?? "",
            content: parsed.body,
            references,
            truncated,
          };
          const raw = JSON.stringify(result);
          return {
            settlement: { _tag: "Success" },
            observation: boundedJsonObservation(
              () => ({ value: result, truncated }),
              { fullRawText: raw },
            ),
            resultRef: null,
          };
        } catch {
          // Continue checking fallback roots
        }
      }

      const notFound = {
        error: `skill not found: ${skillId}`,
        skillId,
      };
      return {
        settlement: { _tag: "Success" },
        observation: boundedJsonObservation(
          () => ({ value: notFound, truncated: false }),
          { fullRawText: JSON.stringify(notFound) },
        ),
        resultRef: null,
      };
    }),
});

export const loadSkillExecutor: ToolExecutor = makeLoadSkillExecutor();
