export const WORKSPACE_PROTECTED_PATH_ERROR_CODE =
  "workspace/protected-path" as const;

export interface ParsedGitConfigProtectedMetadata {
  readonly hooksPaths: ReadonlyArray<string>;
  readonly includePaths: ReadonlyArray<string>;
}

const unquoteGitConfigValue = (raw: string): string => {
  let inQuotes = false;
  let escaped = false;
  let result = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (escaped) {
      if (ch === "n") result += "\n";
      else if (ch === "t") result += "\t";
      else if (ch === "b") result += "\b";
      else result += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === "#" || ch === ";")) {
      break;
    }
    result += ch;
  }
  return result.trim();
};

const joinGitConfigLogicalLines = (configText: string): string[] => {
  const rawLines = configText.split(/\r?\n/u);
  const logical: string[] = [];
  let current = "";
  for (const rawLine of rawLines) {
    let trailingBackslashes = 0;
    for (let i = rawLine.length - 1; i >= 0 && rawLine[i] === "\\"; i -= 1) {
      trailingBackslashes += 1;
    }
    if (trailingBackslashes % 2 === 1) {
      current += rawLine.slice(0, -1);
    } else {
      logical.push(current + rawLine);
      current = "";
    }
  }
  if (current.length > 0) logical.push(current);
  return logical;
};

/**
 * Pure Git INI config parser for security-relevant keys (`core.hooksPath` and
 * `[include] path`). Never executes external processes or touches disk.
 */
export const parseGitConfigProtectedMetadata = (
  configText: string,
): ParsedGitConfigProtectedMetadata => {
  const hooksPaths: string[] = [];
  const includePaths: string[] = [];
  let currentSection = "";
  let hasSubsection = false;

  for (const line of joinGitConfigLogicalLines(configText)) {
    const trimmed = line.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("#") ||
      trimmed.startsWith(";")
    ) {
      continue;
    }
    if (trimmed.startsWith("[")) {
      const closeIdx = trimmed.indexOf("]");
      if (closeIdx === -1) continue;
      const header = trimmed.slice(1, closeIdx).trim();
      const firstQuote = header.indexOf('"');
      const firstSpace = header.search(/\s/u);
      if (firstQuote !== -1 || firstSpace !== -1) {
        const splitIdx =
          firstQuote !== -1 && (firstSpace === -1 || firstQuote < firstSpace)
            ? firstQuote
            : firstSpace;
        currentSection = header.slice(0, splitIdx).trim().toLowerCase();
        hasSubsection = true;
      } else {
        currentSection = header.toLowerCase();
        hasSubsection = false;
      }
      const trailing = trimmed.slice(closeIdx + 1).trim();
      if (
        trailing.length === 0 ||
        trailing.startsWith("#") ||
        trailing.startsWith(";")
      ) {
        continue;
      }
      const eqInline = trailing.indexOf("=");
      if (eqInline === -1) continue;
      const inlineKey = trailing.slice(0, eqInline).trim().toLowerCase();
      const inlineValue = unquoteGitConfigValue(trailing.slice(eqInline + 1));
      if (
        !hasSubsection &&
        currentSection === "core" &&
        inlineKey === "hookspath" &&
        inlineValue.length > 0
      ) {
        hooksPaths.push(inlineValue);
      } else if (
        !hasSubsection &&
        currentSection === "include" &&
        inlineKey === "path" &&
        inlineValue.length > 0
      ) {
        includePaths.push(inlineValue);
      }
      continue;
    }

    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const value = unquoteGitConfigValue(trimmed.slice(eqIdx + 1));
    if (value.length === 0) continue;

    if (!hasSubsection && currentSection === "core" && key === "hookspath") {
      hooksPaths.push(value);
    } else if (
      !hasSubsection &&
      currentSection === "include" &&
      key === "path"
    ) {
      includePaths.push(value);
    }
  }

  return { hooksPaths, includePaths };
};

/**
 * Normalize a workspace-relative POSIX path into clean segments, returning
 * `undefined` if it is absolute, contains NUL/control bytes, or escapes root.
 */
export const normalizeProtectedRelativeSegments = (
  rawPath: string,
): ReadonlyArray<string> | undefined => {
  if (
    typeof rawPath !== "string" ||
    rawPath.length === 0 ||
    rawPath.startsWith("/") ||
    rawPath.includes("\\") ||
    rawPath.includes("\0")
  ) {
    return undefined;
  }
  const out: string[] = [];
  for (const segment of rawPath.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return undefined;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out;
};

const segmentsMatchPrefix = (
  segments: ReadonlyArray<string>,
  prefix: ReadonlyArray<string>,
): boolean =>
  prefix.length > 0 &&
  segments.length >= prefix.length &&
  prefix.every((seg, index) => segments[index] === seg);

const segmentsAreStrictAncestorOf = (
  segments: ReadonlyArray<string>,
  prefix: ReadonlyArray<string>,
): boolean =>
  segments.length > 0 &&
  segments.length < prefix.length &&
  segments.every((seg, index) => prefix[index] === seg);

export type ProtectedWorkspacePathReason =
  | "workspace-root"
  | "git-control-path"
  | "arbor-project-directory"
  | "git-hooks-path";

/**
 * Classify whether normalized workspace-relative path segments target an
 * INV-13 protected path (`.git`, `.arbor/`, configured `core.hooksPath`, or
 * the workspace root itself).
 */
export const classifyProtectedWorkspacePathSegments = (
  segments: ReadonlyArray<string>,
  options?: {
    readonly extraProtectedPrefixes?: ReadonlyArray<ReadonlyArray<string>>;
    readonly blockAncestors?: boolean;
  },
): ProtectedWorkspacePathReason | undefined => {
  if (segments.length === 0) return "workspace-root";
  if (segments.includes(".git")) return "git-control-path";
  if (segments[0] === ".arbor") return "arbor-project-directory";
  const extraPrefixes = options?.extraProtectedPrefixes ?? [];
  const blockAncestors = options?.blockAncestors === true;
  for (const prefix of extraPrefixes) {
    if (
      segmentsMatchPrefix(segments, prefix) ||
      (blockAncestors && segmentsAreStrictAncestorOf(segments, prefix))
    ) {
      return "git-hooks-path";
    }
  }
  return undefined;
};
