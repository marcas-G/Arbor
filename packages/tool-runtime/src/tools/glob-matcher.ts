import { join } from "node:path";
import { RE2JS } from "re2js";
import { readRegularText } from "./filesystem-walk.js";

const MAX_GITIGNORE_BYTES = 64 * 1024;

export type GlobPredicate = (candidate: string) => boolean;

export const escapeRe2Literal = (value: string): string =>
  value.replace(/[.+^${}()|[\]\\]/gu, "\\$&");

export const globToRe2Pattern = (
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

export const compileLinearGlobMatcher = (
  pattern: string,
  options: { readonly matchDirectoryPrefix?: boolean } = {},
): GlobPredicate => {
  const compiled = RE2JS.compile(globToRe2Pattern(pattern, options));
  return (candidate: string) => compiled.matcher(candidate).find();
};

export const compileGlobList = (
  globs: ReadonlyArray<string> | undefined,
  maxCount = 20,
): ReadonlyArray<GlobPredicate> =>
  Array.isArray(globs)
    ? globs
        .filter((g): g is string => typeof g === "string" && g.length > 0)
        .slice(0, maxCount)
        .map((glob) => compileLinearGlobMatcher(glob))
    : [];

export const loadGitignoreMatchers = (
  rootPath: string | undefined,
): ReadonlyArray<GlobPredicate> => {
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
