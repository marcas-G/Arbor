import { bounded, type ToolExecutionResult } from "../runtime.js";
import { WorkspaceProtectedPathError } from "./protected-paths.js";

const GENERIC_FILESYSTEM_ERROR =
  "filesystem target could not be resolved or accessed inside the sandbox";

const formatSafeFilesystemError = (error: unknown): string => {
  if (error instanceof WorkspaceProtectedPathError) {
    return error.message;
  }
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as NodeJS.ErrnoException).code;
    switch (code) {
      case "ENOENT":
        return "file or directory not found inside the sandbox";
      case "EISDIR":
        return "target path is a directory, expected a file";
      case "ENOTDIR":
        return "parent path is not a directory";
      case "EEXIST":
        return "target path already exists";
      case "EACCES":
      case "EPERM":
        return "permission denied accessing filesystem target";
      case "ELOOP":
        return "filesystem target rejected: symlink traversal is not permitted";
      case "ENAMETOOLONG":
        return "filesystem target path exceeds length limit";
      case "ENOSPC":
        return "no space left on device";
    }
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    const leaksHostPath =
      /(?:^|[\s'"(])(?:\/[A-Za-z0-9_.-]+\/|[A-Za-z]:\\)/u.test(message) ||
      /[\r\n\0]/u.test(message);
    if (message.length > 0 && message.length <= 240 && !leaksHostPath) {
      return message;
    }
  }
  return GENERIC_FILESYSTEM_ERROR;
};

/**
 * Filesystem validation and I/O failures are expected tool outcomes. They must
 * not become Effect defects: a malformed, stale, missing, or escaping target
 * is model-visible failure, while genuine process crashes remain available to
 * the recovery runtime as defects.
 */
export const executeFilesystemTool = (
  operation: () => ToolExecutionResult,
  onFailure?: () => ToolExecutionResult | undefined,
): ToolExecutionResult => {
  try {
    return operation();
  } catch (error) {
    const outcome = onFailure?.();
    if (outcome !== undefined) return outcome;
    return {
      settlement: { _tag: "ExpectedFailure" },
      observation: bounded(formatSafeFilesystemError(error)),
      resultRef: null,
    };
  }
};
