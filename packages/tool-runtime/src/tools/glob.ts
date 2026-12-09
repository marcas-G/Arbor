import { matchesGlob } from "node:path";
import { Effect } from "effect";
import type { ToolExecutor } from "../runtime.js";
import { executeFilesystemTool } from "./filesystem-result.js";
import {
  searchDepth,
  searchLimit,
  searchObservation,
  visitRegularFiles,
} from "./filesystem-walk.js";
import { compileGlobList, loadGitignoreMatchers } from "./glob-matcher.js";

type GlobSortBy = "path" | "mtime";

export const globExecutor: ToolExecutor = {
  name: "glob",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync(() =>
      executeFilesystemTool(() => {
        const args = JSON.parse(intent.argumentsJson) as {
          target: { mount: string; path: string };
          pattern: string;
          maxResults?: number;
          maxDepth?: number;
          excludeGlobs?: ReadonlyArray<string>;
          respectGitignore?: boolean;
          sortBy?: GlobSortBy;
        };
        if (
          typeof args.pattern !== "string" ||
          args.pattern.length === 0 ||
          args.pattern.length > 500 ||
          args.pattern.startsWith("/") ||
          args.pattern.includes("\\") ||
          args.pattern.includes("\0") ||
          args.pattern.split("/").includes("..")
        ) {
          throw new Error("invalid glob");
        }
        const sortBy: GlobSortBy = args.sortBy ?? "path";
        if (sortBy !== "path" && sortBy !== "mtime") {
          throw new Error("invalid glob sortBy");
        }
        const excludeMatchers = compileGlobList(args.excludeGlobs);
        const mountRoot = sandbox.mounts?.find(
          (m) => m.ref === args.target.mount,
        )?.rootPath;
        const gitignoreMatchers =
          args.respectGitignore === true
            ? loadGitignoreMatchers(mountRoot)
            : [];
        const limit = searchLimit(args.maxResults, 500);
        const matches: Array<{
          readonly path: string;
          readonly mtimeMs: number;
        }> = [];
        const truncated = visitRegularFiles(
          sandbox,
          args.target,
          searchDepth(args.maxDepth),
          (file) => {
            if (
              excludeMatchers.some((matchesGlobFn) =>
                matchesGlobFn(file.mountRelativePath),
              ) ||
              gitignoreMatchers.some((matchesIgnore) =>
                matchesIgnore(file.mountRelativePath),
              )
            ) {
              return true;
            }
            const relative =
              args.target.path === "."
                ? file.mountRelativePath
                : file.mountRelativePath.slice(args.target.path.length + 1);
            if (matchesGlob(relative, args.pattern)) {
              if (matches.length === limit) return false;
              matches.push({
                path: file.mountRelativePath,
                mtimeMs: file.mtimeMs ?? 0,
              });
            }
            return true;
          },
        );
        const sortedPaths =
          sortBy === "mtime"
            ? matches
                .slice()
                .sort((a, b) =>
                  a.mtimeMs !== b.mtimeMs
                    ? b.mtimeMs - a.mtimeMs
                    : a.path < b.path
                      ? -1
                      : a.path > b.path
                        ? 1
                        : 0,
                )
                .map((m) => m.path)
            : matches.map((m) => m.path).sort();
        return {
          settlement: { _tag: "Success" as const },
          observation: searchObservation(sortedPaths, truncated),
          resultRef: null,
        };
      }),
    ),
};
