import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
} from "node:fs";
import { Effect } from "effect";
import { bounded, type ToolExecutor } from "../runtime.js";
import { executeFilesystemTool } from "./filesystem-result.js";
import { sandboxPathSegments, withSandboxParent } from "./filesystem-walk.js";

const syncDirectory = (path: string): void => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    if (!fstatSync(fd).isDirectory()) throw new Error("move parent changed");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

export const moveExecutor: ToolExecutor = {
  name: "move",
  write: true,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync(() =>
      executeFilesystemTool(() => {
        const args = JSON.parse(intent.argumentsJson) as {
          source: { mount: string; path: string };
          target: { mount: string; path: string };
          overwrite?: boolean;
        };
        const sourceSegments = sandboxPathSegments(args.source.path);
        const targetSegments = sandboxPathSegments(args.target.path);
        if (
          sourceSegments.length === 0 ||
          targetSegments.length === 0 ||
          sourceSegments.includes(".git") ||
          targetSegments.includes(".git") ||
          args.source.mount !== "workspace" ||
          args.target.mount !== "workspace"
        )
          throw new Error("protected move target");
        const sourcePath = `/${sourceSegments.join("/")}`;
        const targetPath = `/${targetSegments.join("/")}`;
        if (
          sourcePath !== targetPath &&
          targetPath.startsWith(`${sourcePath}/`)
        )
          throw new Error("cannot move a directory into its descendant");
        return withSandboxParent(
          sandbox,
          args.source,
          "ReadWrite",
          false,
          (sourceParent, sourceName) =>
            withSandboxParent(
              sandbox,
              args.target,
              "ReadWrite",
              true,
              (targetParent, targetName) => {
                const source = `${sourceParent}/${sourceName}`;
                const target = `${targetParent}/${targetName}`;
                const sourceInfo = lstatSync(source);
                if (sourceInfo.isSymbolicLink())
                  throw new Error("symbolic move source");
                let targetInfo: ReturnType<typeof lstatSync> | undefined;
                try {
                  targetInfo = lstatSync(target);
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                    throw error;
                }
                if (targetInfo?.isSymbolicLink())
                  throw new Error("symbolic move target");
                if (targetInfo !== undefined && args.overwrite !== true)
                  throw new Error("move target exists");
                if (
                  targetInfo !== undefined &&
                  targetInfo.isDirectory() !== sourceInfo.isDirectory()
                )
                  throw new Error("move source and target types differ");
                if (source === target)
                  return {
                    settlement: { _tag: "Success" as const },
                    observation: bounded(
                      JSON.stringify({
                        moved: false,
                        directory: sourceInfo.isDirectory(),
                      }),
                    ),
                    resultRef: null,
                  };
                renameSync(source, target);
                syncDirectory(sourceParent);
                if (sourceParent !== targetParent) syncDirectory(targetParent);
                return {
                  settlement: { _tag: "Success" as const },
                  observation: bounded(
                    JSON.stringify({
                      moved: true,
                      directory: sourceInfo.isDirectory(),
                    }),
                  ),
                  resultRef: null,
                };
              },
            ),
        );
      }),
    ),
};
