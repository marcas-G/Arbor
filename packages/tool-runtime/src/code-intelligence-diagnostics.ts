import { extname } from "node:path";
import {
  extractStructuralSymbols,
  type IndexedCodeSymbol,
  type IndexedDiagnostic,
  type IndexedSymbolReference,
  maskCommentsAndStrings,
  TS_JS_EXTS,
  type WorkspaceSourceFile,
} from "./code-intelligence-ast.js";

const checkDelimiterBalance = (
  relPath: string,
  ext: string,
  maskedLines: ReadonlyArray<string>,
  unclosedBlockCommentLine: number | null,
): ReadonlyArray<IndexedDiagnostic> => {
  const diagnostics: IndexedDiagnostic[] = [];
  if (unclosedBlockCommentLine !== null) {
    diagnostics.push({
      path: relPath,
      line: unclosedBlockCommentLine,
      column: 1,
      severity: "error",
      message: "Unclosed block comment /* ... */",
      source: "arbor-ast",
    });
  }

  if (!TS_JS_EXTS.has(ext) && ext !== ".go" && ext !== ".rs") {
    return diagnostics;
  }

  const stack: Array<{
    readonly ch: string;
    readonly line: number;
    readonly col: number;
  }> = [];
  const pairs: Readonly<Record<string, string>> = {
    "}": "{",
    ")": "(",
    "]": "[",
  };

  for (let i = 0; i < maskedLines.length; i += 1) {
    const line = maskedLines[i] ?? "";
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j] ?? "";
      if (ch === "{" || ch === "(" || ch === "[") {
        stack.push({ ch, line: i + 1, col: j + 1 });
      } else if (ch === "}" || ch === ")" || ch === "]") {
        const expected = pairs[ch];
        const top = stack.pop();
        if (top === undefined || top.ch !== expected) {
          diagnostics.push({
            path: relPath,
            line: i + 1,
            column: j + 1,
            severity: "error",
            message: `Unmatched closing delimiter '${ch}'`,
            source: "arbor-ast",
          });
          return diagnostics;
        }
      }
    }
  }

  const unclosed = stack.pop();
  if (unclosed !== undefined) {
    diagnostics.push({
      path: relPath,
      line: unclosed.line,
      column: unclosed.col,
      severity: "error",
      message: `Unclosed delimiter '${unclosed.ch}'`,
      source: "arbor-ast",
    });
  }

  return diagnostics;
};

export const collectStructuralDiagnostics = (
  relPath: string,
  content: string,
): ReadonlyArray<IndexedDiagnostic> => {
  const diagnostics: IndexedDiagnostic[] = [];
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.indexOf("<<<<<<<") === 0) {
      diagnostics.push({
        path: relPath,
        line: i + 1,
        column: 1,
        severity: "error",
        message: "Unresolved merge conflict marker",
        source: "arbor-static",
      });
    }
    const tsIgnoreIdx = line.indexOf("@ts-ignore");
    if (tsIgnoreIdx >= 0) {
      diagnostics.push({
        path: relPath,
        line: i + 1,
        column: tsIgnoreIdx + 1,
        severity: "warning",
        message: "@ts-ignore suppresses type checking",
        source: "arbor-static",
      });
    }
  }

  const ext = extname(relPath).toLowerCase();
  const { maskedLines, unclosedBlockCommentLine } = maskCommentsAndStrings(
    ext,
    lines,
  );
  for (const astDiag of checkDelimiterBalance(
    relPath,
    ext,
    maskedLines,
    unclosedBlockCommentLine,
  )) {
    diagnostics.push(astDiag);
  }
  return diagnostics;
};

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const isWordChar = (ch: string | undefined): boolean =>
  ch !== undefined && /[A-Za-z0-9_$]/u.test(ch);

export const findSymbolReferencesInSource = (
  relPath: string,
  content: string,
  symbolName: string,
  definitionLinesInFile: ReadonlySet<number>,
): ReadonlyArray<IndexedSymbolReference> => {
  const trimmedSymbol = symbolName.trim();
  if (trimmedSymbol.length === 0) return [];

  const ext = extname(relPath).toLowerCase();
  const rawLines = content.split(/\r?\n/u);
  const { maskedLines } = maskCommentsAndStrings(ext, rawLines);
  const pattern = new RegExp(escapeRegExp(trimmedSymbol), "gu");
  const refs: IndexedSymbolReference[] = [];

  for (let i = 0; i < maskedLines.length; i += 1) {
    const masked = maskedLines[i] ?? "";
    const rawLine = (rawLines[i] ?? "").trim();
    pattern.lastIndex = 0;
    let match = pattern.exec(masked);
    while (match !== null) {
      const start = match.index;
      const end = start + trimmedSymbol.length;
      if (!isWordChar(masked[start - 1]) && !isWordChar(masked[end])) {
        refs.push({
          path: relPath,
          line: i + 1,
          column: start + 1,
          snippet: rawLine.slice(0, 160),
          isDefinition: definitionLinesInFile.has(i + 1),
        });
      }
      match = pattern.exec(masked);
    }
  }
  return refs;
};

export const findWorkspaceSymbolDefinitions = (
  files: ReadonlyArray<WorkspaceSourceFile>,
  symbolName: string,
): ReadonlyArray<IndexedCodeSymbol> => {
  const target = symbolName.trim();
  if (target.length === 0) return [];
  const targetLower = target.toLowerCase();
  const all = files.flatMap((file) =>
    extractStructuralSymbols(file.path, file.content),
  );
  const exact = all.filter((sym) => sym.name === target);
  if (exact.length > 0) return exact;
  const caseExact = all.filter((sym) => sym.name.toLowerCase() === targetLower);
  if (caseExact.length > 0) return caseExact;
  return all.filter((sym) => sym.name.toLowerCase().includes(targetLower));
};

export const findWorkspaceSymbolReferences = (
  files: ReadonlyArray<WorkspaceSourceFile>,
  symbolName: string,
  maxReferences = 200,
): {
  readonly definitions: ReadonlyArray<IndexedCodeSymbol>;
  readonly references: ReadonlyArray<IndexedSymbolReference>;
  readonly truncated: boolean;
} => {
  const target = symbolName.trim();
  if (target.length === 0) {
    return { definitions: [], references: [], truncated: false };
  }
  const definitions = findWorkspaceSymbolDefinitions(files, target);
  const defLinesByPath = new Map<string, Set<number>>();
  for (const def of definitions) {
    const set = defLinesByPath.get(def.path) ?? new Set<number>();
    set.add(def.line);
    defLinesByPath.set(def.path, set);
  }

  const references: IndexedSymbolReference[] = [];
  let truncated = false;
  for (const file of files) {
    const defLines = defLinesByPath.get(file.path) ?? new Set<number>();
    const fileRefs = findSymbolReferencesInSource(
      file.path,
      file.content,
      target,
      defLines,
    );
    for (const ref of fileRefs) {
      if (references.length >= maxReferences) {
        truncated = true;
        return { definitions, references, truncated };
      }
      references.push(ref);
    }
  }
  return { definitions, references, truncated };
};
