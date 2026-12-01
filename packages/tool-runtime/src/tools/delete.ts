import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { bounded, type ToolExecutor } from "../runtime.js";
import { executeFilesystemTool } from "./filesystem-result.js";
import { sandboxPathSegments, withSandboxParent } from "./filesystem-walk.js";

const removeTree = (path: string): boolean => {
  const info = lstatSync(path);
  if (info.isSymbolicLink())
    throw new Error("symbolic links cannot be deleted");
  if (!info.isDirectory()) {
    unlinkSync(path);
    return false;
  }
  for (const entry of readdirSync(path)) removeTree(join(path, entry));
  rmdirSync(path);
  return true;
};

export const deleteExecutor: ToolExecutor = {
  name: "delete",
  write: true,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync(() =>
      executeFilesystemTool(() => {
        const args = JSON.parse(intent.argumentsJson) as {
          target: { mount: string; path: string };
          recursive?: boolean;
        };
        const segments = sandboxPathSegments(args.target.path);
        if (segments.length === 0 || segments.includes(".git"))
          throw new Error("protected delete target");
        return withSandboxParent(
          sandbox,
          args.target,
          "ReadWrite",
          false,
          (parent, name) => {
            const target = join(parent, name);
            const info = lstatSync(target);
            if (info.isSymbolicLink())
              throw new Error("symbolic delete target");
            if (info.isDirectory()) {
              if (args.recursive !== true && readdirSync(target).length > 0)
                throw new Error("directory is not empty");
            }
            const directory = removeTree(target);
            const directoryFd = openSync(
              parent,
              constants.O_RDONLY | constants.O_DIRECTORY,
            );
            try {
              if (!fstatSync(directoryFd).isDirectory())
                throw new Error("delete parent changed");
              fsyncSync(directoryFd);
            } finally {
              closeSync(directoryFd);
            }
            return {
              settlement: { _tag: "Success" as const },
              observation: bounded(
                JSON.stringify({ deleted: true, directory }),
              ),
              resultRef: null,
            };
          },
        );
      }),
    ),
};
