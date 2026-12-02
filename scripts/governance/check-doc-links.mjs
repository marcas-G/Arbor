import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRepoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);
export const DEFAULT_SCAN_DIRS = [".", "docs", "docs/engineering", ".github"];

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const HTML_ATTR_RE = /\b(href|src|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu;

function stripInlineCode(line) {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let ticks = 0;
      while (line[i + ticks] === "`") ticks += 1;
      const closeIdx = line.indexOf("`".repeat(ticks), i + ticks);
      if (closeIdx !== -1) {
        out += " ".repeat(closeIdx + ticks - i);
        i = closeIdx + ticks;
        continue;
      }
    }
    out += line[i];
    i += 1;
  }
  return out;
}

function stripHtmlComments(line, state) {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (state.inHtmlComment) {
      const end = line.indexOf("-->", i);
      if (end === -1) return out;
      state.inHtmlComment = false;
      i = end + 3;
      continue;
    }
    const start = line.indexOf("<!--", i);
    if (start === -1) return out + line.slice(i);
    out += line.slice(i, start);
    state.inHtmlComment = true;
    i = start + 4;
  }
  return out;
}

function parseMarkdownTarget(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    if (end !== -1) return trimmed.slice(1, end).trim();
  }
  let end = 0;
  while (end < trimmed.length && !/\s/u.test(trimmed[end])) end += 1;
  return trimmed.slice(0, end);
}

function normalizeRelativeTarget(rawTarget) {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//"))
    return null;
  if (SCHEME_RE.test(trimmed)) return null;
  const noHash = trimmed.split("#", 1)[0];
  const clean = noHash.split("?", 1)[0];
  if (!clean) return null;
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean;
  }
}

function extractMarkdownDestinations(line) {
  const destinations = [];
  let i = 0;
  while (i < line.length - 1) {
    const idx = line.indexOf("](", i);
    if (idx === -1) break;
    if (line.lastIndexOf("[", idx - 1) === -1) {
      i = idx + 2;
      continue;
    }
    let cursor = idx + 2;
    let depth = 1;
    let inAngles = false;
    while (cursor < line.length && depth > 0) {
      const ch = line[cursor];
      if (ch === "\\" && cursor + 1 < line.length) {
        cursor += 2;
        continue;
      }
      if (ch === "<") inAngles = true;
      else if (ch === ">") inAngles = false;
      else if (!inAngles && ch === "(") depth += 1;
      else if (!inAngles && ch === ")") depth -= 1;
      cursor += 1;
    }
    if (depth === 0) {
      const target = parseMarkdownTarget(line.slice(idx + 2, cursor - 1));
      if (target) destinations.push(target);
      i = cursor;
    } else {
      i = idx + 2;
    }
  }
  return destinations;
}

export function extractLinksFromMarkdown(markdown) {
  const results = [];
  const lines = markdown.split(/\r?\n/u);
  let fenceChar = null;
  let fenceLen = 0;
  const commentState = { inHtmlComment: false };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (fenceChar === null) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      }
      if (
        marker[0] === fenceChar &&
        marker.length >= fenceLen &&
        line.slice(fenceMatch[0].length).trim() === ""
      ) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar !== null) continue;

    const lineNum = idx + 1;
    const visible = stripInlineCode(stripHtmlComments(line, commentState));
    const pushIfRelative = (rawTarget, kind) => {
      const target = normalizeRelativeTarget(rawTarget);
      if (target !== null)
        results.push({ line: lineNum, rawTarget, target, kind });
    };

    for (const rawTarget of extractMarkdownDestinations(visible)) {
      pushIfRelative(rawTarget, "markdown");
    }

    HTML_ATTR_RE.lastIndex = 0;
    for (
      let match = HTML_ATTR_RE.exec(visible);
      match !== null;
      match = HTML_ATTR_RE.exec(visible)
    ) {
      const attr = match[1].toLowerCase();
      const value = match[2] ?? match[3] ?? "";
      const candidates =
        attr === "srcset"
          ? value.split(",").map((part) => part.trim().split(/\s+/u)[0] ?? "")
          : [value];
      for (const rawTarget of candidates) pushIfRelative(rawTarget, attr);
    }
  }
  return results;
}

export function collectMarkdownFiles(
  repoRoot = defaultRepoRoot,
  scanDirs = DEFAULT_SCAN_DIRS,
) {
  const files = [];
  for (const relDir of scanDirs) {
    const absDir = resolve(repoRoot, relDir);
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      files.push(
        relative(repoRoot, join(absDir, entry.name)).replaceAll("\\", "/"),
      );
    }
  }
  return files.sort();
}

export function checkDocLinks({
  repoRoot = defaultRepoRoot,
  scanDirs = DEFAULT_SCAN_DIRS,
} = {}) {
  const rootReal = realpathSync(repoRoot);
  const files = collectMarkdownFiles(rootReal, scanDirs);
  const errors = [];
  let checkedLinks = 0;

  for (const relFile of files) {
    const absFile = join(rootReal, relFile);
    const links = extractLinksFromMarkdown(readFileSync(absFile, "utf8"));
    for (const link of links) {
      checkedLinks += 1;
      const candidatePath = link.target.startsWith("/")
        ? resolve(rootReal, link.target.slice(1))
        : resolve(dirname(absFile), link.target);
      let resolvedReal;
      try {
        resolvedReal = realpathSync(candidatePath);
      } catch {
        const displayPath = relative(rootReal, candidatePath).replaceAll(
          "\\",
          "/",
        );
        errors.push(
          `${relFile}:${link.line}: broken ${link.kind} link '${link.rawTarget}' (resolved to '${displayPath}')`,
        );
        continue;
      }
      if (
        resolvedReal !== rootReal &&
        !resolvedReal.startsWith(`${rootReal}${sep}`)
      ) {
        errors.push(
          `${relFile}:${link.line}: ${link.kind} link '${link.rawTarget}' resolves outside repository root`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedFiles: files.length,
    checkedLinks,
    errors,
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkDocLinks();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
