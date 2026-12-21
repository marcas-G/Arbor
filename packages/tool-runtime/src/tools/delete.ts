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
import { withSandboxParent } from "./filesystem-walk.js";
import { assertWritableTargetNotProtected } from "./protected-paths.js";

const removeTree = (path: string, onEffect: () => void): boolean => {
  const info = lstatSync(path);
  if (info.isSymbolicLink())
    throw new Error("symbolic links cannot be deleted");
  if (!info.isDirectory()) {
    unlinkSync(path);
    onEffect();
    return false;
  }
  for (const entry of readdirSync(path)) {
    removeTree(join(path, entry), onEffect);
  }
  rmdirSync(path);
  onEffect();
  return true;
};

export const deleteExecutor: ToolExecutor = {
  name: "delete",
  write: true,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync(() => {
      let effectPossible = false;
      return executeFilesystemTool(
        () => {
          const args = JSON.parse(intent.argumentsJson) as {
            target: { mount: string; path: string };
            recursive?: boolean;
          };
          assertWritableTargetNotProtected(sandbox, args.target, "delete", {
            blockAncestors: true,
          });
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
              const directory = removeTree(target, () => {
                effectPossible = true;
              });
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
        },
        () =>
          effectPossible
            ? {
                settlement: {
                  _tag: "OutcomeUnknown",
                  reconciliationRefs: [String(intent.invocationId)],
                },
                observation: bounded(
                  "partial deletion may have occurred; inspect the filesystem before retrying",
                ),
                resultRef: null,
              }
            : undefined,
      );
    }),
};
