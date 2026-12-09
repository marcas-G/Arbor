import { extname } from "node:path";

/**
 * Pure structural AST/lexical symbol, delimiter diagnostic, and cross-file
 * definition/reference analyzer (zero child-process spawning, circular-free).
 */

export type IndexedSymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "const"
  | "method"
  | "enum";

export interface IndexedCodeSymbol {
  readonly name: string;
  readonly kind: IndexedSymbolKind;
  readonly path: string;
  readonly line: number;
  readonly endLine?: number;
  readonly exported: boolean;
  readonly signature: string;
  readonly containerName?: string;
}

export interface IndexedDiagnostic {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly source: string;
}

export interface IndexedSymbolReference {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly snippet: string;
  readonly isDefinition: boolean;
}

export interface WorkspaceSourceFile {
  readonly path: string;
  readonly content: string;
}

export const TS_JS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs"]);

const CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "throw",
  "await",
  "typeof",
  "new",
  "delete",
  "void",
  "else",
  "super",
  "import",
]);

interface MaskedSource {
  readonly maskedLines: ReadonlyArray<string>;
  readonly unclosedBlockCommentLine: number | null;
}

/** Replace comments and string literals with spaces while preserving line & column offsets. */
export const maskCommentsAndStrings = (
  ext: string,
  lines: ReadonlyArray<string>,
): MaskedSource => {
  const isPython = ext === ".py";
  const maskedLines: string[] = [];
  let inBlockComment = false;
  let blockCommentStartLine: number | null = null;
  let activeQuote: "'" | '"' | "`" | null = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const raw = lines[lineIdx] ?? "";
    const chars = Array.from(raw);
    const out: string[] = new Array<string>(chars.length).fill(" ");
    let i = 0;

    while (i < chars.length) {
      const ch = chars[i] ?? "";
      const next = chars[i + 1] ?? "";

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          blockCommentStartLine = null;
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }

      if (activeQuote !== null) {
        if (ch === "\\" && i + 1 < chars.length) {
          i += 2;
          continue;
        }
        if (ch === activeQuote) {
          activeQuote = null;
        }
        i += 1;
        continue;
      }

      if (isPython && ch === "#") {
        break;
      }
      if (!isPython && ch === "/" && next === "/") {
        break;
      }
      if (!isPython && ch === "/" && next === "*") {
        inBlockComment = true;
        blockCommentStartLine = lineIdx + 1;
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || (!isPython && ch === "`")) {
        activeQuote = ch as "'" | '"' | "`";
        i += 1;
        continue;
      }
      out[i] = ch;
      i += 1;
    }

    if (activeQuote !== "`") {
      activeQuote = null;
    }
    maskedLines.push(out.join(""));
  }

  return {
    maskedLines,
    unclosedBlockCommentLine: inBlockComment ? blockCommentStartLine : null,
  };
};

const countChar = (line: string, target: string): number => {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === target) count += 1;
  }
  return count;
};

const findClosingBraceLine = (
  maskedLines: ReadonlyArray<string>,
  startIndex: number,
): number | undefined => {
  let depth = 0;
  let sawOpen = false;
  for (let idx = startIndex; idx < maskedLines.length; idx += 1) {
    const line = maskedLines[idx] ?? "";
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (ch === "{") {
        depth += 1;
        sawOpen = true;
      } else if (ch === "}") {
        depth -= 1;
        if (sawOpen && depth <= 0) {
          return idx + 1;
        }
      }
    }
  }
  return undefined;
};

interface BraceScope {
  readonly className: string;
  readonly classExported: boolean;
  readonly depth: number;
}

const extractTsJsSymbols = (
  relPath: string,
  rawLines: ReadonlyArray<string>,
  maskedLines: ReadonlyArray<string>,
): ReadonlyArray<IndexedCodeSymbol> => {
  const symbols: IndexedCodeSymbol[] = [];
  let depth = 0;
  const classScopes: BraceScope[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = (maskedLines[i] ?? "").trim();
    const rawTrimmed = (rawLines[i] ?? "").trim();
    const opens = countChar(trimmed, "{");
    const closes = countChar(trimmed, "}");

    while (
      classScopes.length > 0 &&
      depth <= (classScopes[classScopes.length - 1]?.depth ?? 0)
    ) {
      classScopes.pop();
    }

    const activeClass = classScopes[classScopes.length - 1];
    if (trimmed.length > 0) {
      const clsMatch =
        /^(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
          trimmed,
        );
      if (clsMatch !== null) {
        const className = clsMatch[2] ?? "";
        const classExported = clsMatch[1] !== undefined;
        const endLine = findClosingBraceLine(maskedLines, i);
        symbols.push({
          name: className,
          kind: "class",
          path: relPath,
          line: i + 1,
          ...(endLine !== undefined ? { endLine } : {}),
          exported: classExported,
          signature: rawTrimmed.slice(0, 140),
        });
        if (opens > closes) {
          classScopes.push({ className, classExported, depth });
        }
      } else if (activeClass !== undefined && depth === activeClass.depth + 1) {
        const methodMatch =
          /^(?:(?:public|private|protected|static|readonly|override|async)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)/u.exec(
            trimmed,
          );
        const candidate = methodMatch?.[1];
        if (
          candidate !== undefined &&
          candidate !== "constructor" &&
          !CONTROL_KEYWORDS.has(candidate)
        ) {
          const endLine = findClosingBraceLine(maskedLines, i);
          symbols.push({
            name: candidate,
            kind: "method",
            path: relPath,
            line: i + 1,
            ...(endLine !== undefined ? { endLine } : {}),
            exported: activeClass.classExported,
            signature: rawTrimmed.slice(0, 140),
            containerName: activeClass.className,
          });
        }
      } else {
        extractTsTopLevelDecl(
          relPath,
          i,
          trimmed,
          rawTrimmed,
          maskedLines,
          symbols,
        );
      }
    }

    depth = Math.max(0, depth + opens - closes);
    while (
      classScopes.length > 0 &&
      depth <= (classScopes[classScopes.length - 1]?.depth ?? 0)
    ) {
      classScopes.pop();
    }
  }

  return symbols;
};

const extractTsTopLevelDecl = (
  relPath: string,
  index: number,
  trimmed: string,
  rawTrimmed: string,
  maskedLines: ReadonlyArray<string>,
  symbols: IndexedCodeSymbol[],
): void => {
  const fnMatch =
    /^(export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\(([^)]*)\)/u.exec(
      trimmed,
    );
  if (fnMatch !== null) {
    const endLine = findClosingBraceLine(maskedLines, index);
    symbols.push({
      name: fnMatch[2] ?? "",
      kind: "function",
      path: relPath,
      line: index + 1,
      ...(endLine !== undefined ? { endLine } : {}),
      exported: fnMatch[1] !== undefined,
      signature: rawTrimmed.slice(0, 140),
    });
    return;
  }

  const ifaceMatch =
    /^(export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(trimmed);
  if (ifaceMatch !== null) {
    const endLine = findClosingBraceLine(maskedLines, index);
    symbols.push({
      name: ifaceMatch[2] ?? "",
      kind: "interface",
      path: relPath,
      line: index + 1,
      ...(endLine !== undefined ? { endLine } : {}),
      exported: ifaceMatch[1] !== undefined,
      signature: rawTrimmed.slice(0, 140),
    });
    return;
  }

  const typeMatch = trimmed.includes("=")
    ? /^(export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(trimmed)
    : null;
  if (typeMatch !== null) {
    symbols.push({
      name: typeMatch[2] ?? "",
      kind: "type",
      path: relPath,
      line: index + 1,
      exported: typeMatch[1] !== undefined,
      signature: rawTrimmed.slice(0, 140),
    });
    return;
  }

  const enumMatch =
    /^(export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
      trimmed,
    );
  if (enumMatch !== null) {
    const endLine = findClosingBraceLine(maskedLines, index);
    symbols.push({
      name: enumMatch[2] ?? "",
      kind: "enum",
      path: relPath,
      line: index + 1,
      ...(endLine !== undefined ? { endLine } : {}),
      exported: enumMatch[1] !== undefined,
      signature: rawTrimmed.slice(0, 140),
    });
    return;
  }

  const constMatch =
    /^(export\s+)const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|[A-Za-z_$])/u.exec(
      trimmed,
    );
  if (constMatch !== null) {
    const endLine = rawTrimmed.includes("{")
      ? findClosingBraceLine(maskedLines, index)
      : undefined;
    symbols.push({
      name: constMatch[2] ?? "",
      kind: "const",
      path: relPath,
      line: index + 1,
      ...(endLine !== undefined ? { endLine } : {}),
      exported: true,
      signature: rawTrimmed.slice(0, 140),
    });
  }
};

const extractPySymbols = (
  relPath: string,
  rawLines: ReadonlyArray<string>,
  maskedLines: ReadonlyArray<string>,
): ReadonlyArray<IndexedCodeSymbol> => {
  const symbols: IndexedCodeSymbol[] = [];
  let classScope: { readonly name: string; readonly indent: number } | null =
    null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const masked = maskedLines[i] ?? "";
    const trimmed = masked.trim();
    if (trimmed.length === 0) continue;
    const indent = masked.length - masked.trimStart().length;
    if (classScope !== null && indent <= classScope.indent) {
      classScope = null;
    }

    const match = /^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
      trimmed,
    );
    if (match === null) continue;
    const rawTrimmed = (rawLines[i] ?? "").trim();
    const kindWord = match[1];
    const name = match[2] ?? "";

    if (kindWord === "class") {
      symbols.push({
        name,
        kind: "class",
        path: relPath,
        line: i + 1,
        exported: !name.startsWith("_"),
        signature: rawTrimmed.slice(0, 140),
      });
      classScope = { name, indent };
    } else if (classScope !== null && indent > classScope.indent) {
      symbols.push({
        name,
        kind: "method",
        path: relPath,
        line: i + 1,
        exported: !name.startsWith("_"),
        signature: rawTrimmed.slice(0, 140),
        containerName: classScope.name,
      });
    } else {
      symbols.push({
        name,
        kind: "function",
        path: relPath,
        line: i + 1,
        exported: !name.startsWith("_"),
        signature: rawTrimmed.slice(0, 140),
      });
    }
  }
  return symbols;
};

const extractGoSymbols = (
  relPath: string,
  rawLines: ReadonlyArray<string>,
  maskedLines: ReadonlyArray<string>,
): ReadonlyArray<IndexedCodeSymbol> => {
  const symbols: IndexedCodeSymbol[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = (maskedLines[i] ?? "").trim();
    if (trimmed.length === 0) continue;
    const rawTrimmed = (rawLines[i] ?? "").trim();

    const receiverMethod =
      /^func\s+\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*\)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
        trimmed,
      );
    if (receiverMethod !== null) {
      const containerName = receiverMethod[1] ?? "";
      const name = receiverMethod[2] ?? "";
      const endLine = findClosingBraceLine(maskedLines, i);
      symbols.push({
        name,
        kind: "method",
        path: relPath,
        line: i + 1,
        ...(endLine !== undefined ? { endLine } : {}),
        exported: /^[A-Z]/u.test(name),
        signature: rawTrimmed.slice(0, 140),
        containerName,
      });
      continue;
    }

    const goFn = /^func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(trimmed);
    if (goFn !== null) {
      const name = goFn[1] ?? "";
      const endLine = findClosingBraceLine(maskedLines, i);
      symbols.push({
        name,
        kind: "function",
        path: relPath,
        line: i + 1,
        ...(endLine !== undefined ? { endLine } : {}),
        exported: /^[A-Z]/u.test(name),
        signature: rawTrimmed.slice(0, 140),
      });
      continue;
    }

    const goType =
      /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)/u.exec(trimmed);
    if (goType !== null) {
      const name = goType[1] ?? "";
      const endLine = findClosingBraceLine(maskedLines, i);
      symbols.push({
        name,
        kind: goType[2] === "interface" ? "interface" : "class",
        path: relPath,
        line: i + 1,
        ...(endLine !== undefined ? { endLine } : {}),
        exported: /^[A-Z]/u.test(name),
        signature: rawTrimmed.slice(0, 140),
      });
    }
  }
  return symbols;
};

const extractRsSymbols = (
  relPath: string,
  rawLines: ReadonlyArray<string>,
  maskedLines: ReadonlyArray<string>,
): ReadonlyArray<IndexedCodeSymbol> => {
  const symbols: IndexedCodeSymbol[] = [];
  let depth = 0;
  let implScope: { readonly typeName: string; readonly depth: number } | null =
    null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = (maskedLines[i] ?? "").trim();
    const rawTrimmed = (rawLines[i] ?? "").trim();
    const opens = countChar(trimmed, "{");
    const closes = countChar(trimmed, "}");

    if (implScope !== null && depth <= implScope.depth) {
      implScope = null;
    }

    const implMatch =
      /^impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/u.exec(
        trimmed,
      );
    if (implMatch !== null && opens > closes) {
      implScope = { typeName: implMatch[1] ?? "", depth };
    } else {
      const rsMatch =
        /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
          trimmed,
        );
      if (rsMatch !== null) {
        const kindWord = rsMatch[2] ?? "fn";
        const name = rsMatch[3] ?? "";
        const isMethod = kindWord === "fn" && implScope !== null;
        const kindMap: Record<string, IndexedSymbolKind> = {
          fn: "function",
          struct: "class",
          enum: "enum",
          trait: "interface",
        };
        const endLine = findClosingBraceLine(maskedLines, i);
        symbols.push({
          name,
          kind: isMethod ? "method" : (kindMap[kindWord] ?? "function"),
          path: relPath,
          line: i + 1,
          ...(endLine !== undefined ? { endLine } : {}),
          exported: rsMatch[1] !== undefined,
          signature: rawTrimmed.slice(0, 140),
          ...(isMethod && implScope !== null
            ? { containerName: implScope.typeName }
            : {}),
        });
      }
    }

    depth = Math.max(0, depth + opens - closes);
    if (implScope !== null && depth <= implScope.depth) {
      implScope = null;
    }
  }
  return symbols;
};

export const extractStructuralSymbols = (
  relPath: string,
  content: string,
): ReadonlyArray<IndexedCodeSymbol> => {
  const ext = extname(relPath).toLowerCase();
  const rawLines = content.split(/\r?\n/u);
  const { maskedLines } = maskCommentsAndStrings(ext, rawLines);

  if (TS_JS_EXTS.has(ext)) {
    return extractTsJsSymbols(relPath, rawLines, maskedLines);
  }
  if (ext === ".py") {
    return extractPySymbols(relPath, rawLines, maskedLines);
  }
  if (ext === ".go") {
    return extractGoSymbols(relPath, rawLines, maskedLines);
  }
  if (ext === ".rs") {
    return extractRsSymbols(relPath, rawLines, maskedLines);
  }
  return [];
};
