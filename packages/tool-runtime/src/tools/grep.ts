import { lstatSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { RE2JS } from "re2js";
import type { ToolExecutor } from "../runtime.js";
import { executeFilesystemTool } from "./filesystem-result.js";
import {
  readRegularText,
  searchDepth,
  searchLimit,
  searchObservation,
  visitRegularFiles,
  type WalkedFile,
  withSandboxParent,
} from "./filesystem-walk.js";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_GITIGNORE_BYTES = 64 * 1024;

const escapeRe2Literal = (value: string): string =>
  value.replace(/[.+^${}()|[\]\\]/gu, "\\$&");

const globToRe2Pattern = (
  pattern: string,
  options: { readonly matchDirectoryPrefix?: boolean } = {},
): string => {
  const trimmed = pattern.trim();
  let body = "";
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i] as string;
    if (ch === "*") {
      let starCount = 1;
      while (trimmed[i + starCount] === "*") starCount += 1;
      if (starCount >= 2 && trimmed[i + starCount] === "/") {
        body += "(?:.*/)?";
        i += starCount + 1;
      } else {
        body += starCount >= 2 ? ".*" : "[^/]*";
        i += starCount;
      }
      continue;
    }
    if (ch === "?") {
      body += "[^/]";
      i += 1;
      continue;
    }
    body += "\\^$.|+()[]{}".includes(ch) ? `\\${ch}` : ch;
    i += 1;
  }
  const suffix = options.matchDirectoryPrefix === true ? "($|/)" : "$";
  return `(^|/)${body}${suffix}`;
};

const compileLinearGlobMatcher = (
  pattern: string,
  options: { readonly matchDirectoryPrefix?: boolean } = {},
): ((candidate: string) => boolean) => {
  const compiled = RE2JS.compile(globToRe2Pattern(pattern, options));
  return (candidate: string) => compiled.matcher(candidate).find();
};

const loadGitignoreMatchers = (
  rootPath: string | undefined,
): ReadonlyArray<(candidate: string) => boolean> => {
  if (rootPath === undefined) return [];
  const ignoreFile = join(rootPath, ".gitignore");
  try {
    const raw = readRegularText(ignoreFile, MAX_GITIGNORE_BYTES);
    if (raw === undefined) return [];
    return raw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.length > 0 && !line.startsWith("#") && !line.startsWith("!"),
      )
      .slice(0, 128)
      .map((pattern) => {
        const cleaned = pattern.replace(/^\/+|\/+$/gu, "");
        if (cleaned.length === 0) return () => false;
        if (!cleaned.includes("*") && !cleaned.includes("?")) {
          const compiled = RE2JS.compile(
            `(^|/)${escapeRe2Literal(cleaned)}($|/)`,
          );
          return (candidate: string) => compiled.matcher(candidate).find();
        }
        return compileLinearGlobMatcher(cleaned, {
          matchDirectoryPrefix: true,
        });
      });
  } catch {
    return [];
  }
};

export const grepExecutor: ToolExecutor = {
  name: "grep",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync(() =>
      executeFilesystemTool(() => {
        const args = JSON.parse(intent.argumentsJson) as {
          target: { mount: string; path: string };
          query: string;
          caseSensitive?: boolean;
          maxResults?: number;
          maxDepth?: number;
          beforeContext?: number;
          afterContext?: number;
          includeGlobs?: ReadonlyArray<string>;
          respectGitignore?: boolean;
        };
        if (
          typeof args.query !== "string" ||
          args.query.length === 0 ||
          args.query.length > 500 ||
          (args.caseSensitive !== undefined &&
            typeof args.caseSensitive !== "boolean")
        )
          throw new Error("invalid grep query");
        const beforeCtx = Math.max(
          0,
          Math.min(10, Math.floor(args.beforeContext ?? 0)),
        );
        const afterCtx = Math.max(
          0,
          Math.min(10, Math.floor(args.afterContext ?? 0)),
        );
        const includeMatchers = Array.isArray(args.includeGlobs)
          ? args.includeGlobs
              .filter((g): g is string => typeof g === "string" && g.length > 0)
              .slice(0, 20)
              .map((glob) => compileLinearGlobMatcher(glob))
          : [];
        const mountRoot = sandbox.mounts?.find(
          (m) => m.ref === args.target.mount,
        )?.rootPath;
        const gitignoreMatchers =
          args.respectGitignore === true
            ? loadGitignoreMatchers(mountRoot)
            : [];

        // Linear-time engine: model input must never run a backtracking regex in
        // the daemon. Unsupported syntax becomes ExpectedFailure.
        const pattern = RE2JS.compile(
          args.query,
          args.caseSensitive === false ? RE2JS.CASE_INSENSITIVE : 0,
        );
        const limit = searchLimit(args.maxResults, 200);
        const depth = searchDepth(args.maxDepth);
        const matches: Array<{
          path: string;
          line: number;
          column: number;
          text: string;
          before?: ReadonlyArray<string>;
          after?: ReadonlyArray<string>;
        }> = [];
        let bytes = 0;
        let truncated = false;
        const searchFile = (file: WalkedFile): boolean => {
          if (
            includeMatchers.length > 0 &&
            !includeMatchers.some((matchesGlob) =>
              matchesGlob(file.mountRelativePath),
            )
          ) {
            return true;
          }
          if (
            gitignoreMatchers.length > 0 &&
            gitignoreMatchers.some((matchesIgnore) =>
              matchesIgnore(file.mountRelativePath),
            )
          ) {
            return true;
          }
          if (file.byteSize > MAX_FILE_BYTES) {
            truncated = true;
            return true;
          }
          if (bytes + file.byteSize > MAX_TOTAL_BYTES) {
            truncated = true;
            return false;
          }
          const content = readRegularText(
            file.path,
            Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - bytes),
          );
          if (content === undefined) {
            truncated = true;
            return true;
          }
          bytes += Buffer.byteLength(content);
          const lines = content.split(/\r?\n/u);
          for (const [index, line] of lines.entries()) {
            const match = pattern.matcher(line);
            if (!match.find()) continue;
            if (matches.length === limit) return false;
            const column = match.start();
            matches.push({
              path: file.mountRelativePath,
              line: index + 1,
              column: column + 1,
              text: line.slice(Math.max(0, column - 100), column + 300),
              ...(beforeCtx > 0
                ? {
                    before: lines
                      .slice(Math.max(0, index - beforeCtx), index)
                      .map((l) => l.slice(0, 300)),
                  }
                : {}),
              ...(afterCtx > 0
                ? {
                    after: lines
                      .slice(
                        index + 1,
                        Math.min(lines.length, index + 1 + afterCtx),
                      )
                      .map((l) => l.slice(0, 300)),
                  }
                : {}),
            });
          }
          return true;
        };
        let isFile = false;
        if (args.target.path !== ".") {
          withSandboxParent(
            sandbox,
            args.target,
            "ReadOnly",
            false,
            (parent, name) => {
              const path = join(parent, name);
              const info = lstatSync(path);
              if (
                info.isSymbolicLink() ||
                (!info.isFile() && !info.isDirectory())
              )
                throw new Error("invalid search target");
              isFile = info.isFile();
              if (
                isFile &&
                !searchFile({
                  path,
                  byteSize: info.size,
                  mountRelativePath: args.target.path,
                })
              )
                truncated = true;
            },
          );
        }
        if (!isFile)
          truncated =
            visitRegularFiles(sandbox, args.target, depth, searchFile) ||
            truncated;
        return {
          settlement: { _tag: "Success" as const },
          observation: searchObservation(matches, truncated),
          resultRef: null,
        };
      }),
    ),
};
