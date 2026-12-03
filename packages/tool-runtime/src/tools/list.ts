import { lstatSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Effect } from "effect";
import {
  attachFullObservationText,
  DEFAULT_TOOL_OBSERVATION_LIMIT,
} from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";
import { resolveExistingWithin } from "../safe-path.js";
import { resolveSandboxTarget } from "../sandbox-target.js";
import { executeFilesystemTool } from "./filesystem-result.js";
import { DEFAULT_IGNORED_DIRECTORIES } from "./filesystem-walk.js";

const MAX_ENTRIES = 500;

const walk = (
  root: string,
  current: string,
  depth: number,
  maxDepth: number,
  out: Array<string>,
): void => {
  if (depth > maxDepth || out.length >= MAX_ENTRIES) {
    return;
  }
  const names = readdirSync(current).sort();
  for (const entry of names) {
    if (out.length >= MAX_ENTRIES) {
      return;
    }
    if (DEFAULT_IGNORED_DIRECTORIES.has(entry)) {
      continue;
    }
    const absolute = join(current, entry);
    let safeAbsolute: string;
    let stat: ReturnType<typeof statSync>;
    try {
      const linkStat = lstatSync(absolute);
      safeAbsolute = resolveExistingWithin(root, relative(root, absolute));
      stat = linkStat.isSymbolicLink() ? statSync(safeAbsolute) : linkStat;
    } catch {
      // Skip broken or out-of-sandbox symlinks without aborting the listing.
      continue;
    }
    const rel = relative(root, absolute);
    const portableRel = rel.replaceAll("\\", "/");
    out.push(stat.isDirectory() ? `${portableRel}/` : portableRel);
    if (stat.isDirectory()) {
      walk(root, safeAbsolute, depth + 1, maxDepth, out);
    }
  }
};

/** P12 `12` §6: a non-`read`/`patch`/`shell` builtin. ReadOnly. */
export const listExecutor: ToolExecutor = {
  name: "list",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync(
      (): ToolExecutionResult =>
        executeFilesystemTool(() => {
          const args = JSON.parse(intent.argumentsJson) as {
            target: { mount: string; path: string };
            depth?: number;
          };
          const start = resolveSandboxTarget(sandbox, args.target, {
            access: "ReadOnly",
          });
          const mountRoot =
            sandbox.mounts?.find((entry) => entry.ref === args.target.mount)
              ?.rootPath ?? sandbox.rootPath;
          const entries: Array<string> = [];
          walk(mountRoot, start, 0, args.depth ?? 1, entries);
          const hitEntryCap = entries.length >= MAX_ENTRIES;
          const fullRawText = JSON.stringify({
            entries,
            truncated: hitEntryCap,
          });
          const visible: Array<string> = [];
          let truncated = hitEntryCap;
          for (const entry of entries) {
            if (
              JSON.stringify({
                entries: [...visible, entry],
                truncated: true,
              }).length > DEFAULT_TOOL_OBSERVATION_LIMIT
            ) {
              truncated = true;
              break;
            }
            visible.push(entry);
          }
          return {
            settlement: { _tag: "Success" },
            observation: attachFullObservationText(
              {
                text: JSON.stringify({ entries: visible, truncated }),
                truncated,
              },
              fullRawText,
            ),
            resultRef: null,
          };
        }),
    ),
};
