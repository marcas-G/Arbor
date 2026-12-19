import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { posix, relative, resolve } from "node:path";
import { Effect } from "effect";
import {
  buildWorkspaceRepoMap,
  collectLightweightDiagnostics,
  collectWorkspaceSourceFiles,
  extractSymbolsFromSource,
  findWorkspaceSymbolDefinitions,
  findWorkspaceSymbolReferences,
  type IndexedCodeSymbol,
  type IndexedDiagnostic,
  type WorkspaceSourceFile,
} from "../code-intelligence.js";
import type {
  CodeIntelligenceAction,
  LspCodeIntelligenceProvider,
} from "../lsp-protocol.js";
import { boundedJsonObservation } from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";
import { hasSymlinkComponent, isContainedWithin } from "./memory-store.js";

const VALID_ACTIONS: ReadonlyArray<CodeIntelligenceAction> = [
  "repo_map",
  "symbols",
  "diagnostics",
  "definition",
  "references",
  "hover",
];
const VALID_KINDS: ReadonlySet<IndexedCodeSymbol["kind"]> = new Set([
  "function",
  "class",
  "interface",
  "type",
  "const",
  "method",
  "enum",
]);
const MAX_FILES_CAP = 500;
const MAX_SYMBOLS_CAP = 400;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_REPO_MAP_CHARS = 8_000;

const expectedFailureJson = (
  payload: Record<string, unknown>,
): ToolExecutionResult => {
  const rawText = JSON.stringify(payload);
  return {
    settlement: { _tag: "ExpectedFailure" },
    observation: boundedJsonObservation(
      () => ({ value: payload, truncated: false }),
      { fullRawText: rawText },
    ),
    resultRef: null,
  };
};

const succeedJson = (payload: Record<string, unknown>): ToolExecutionResult => {
  const rawText = JSON.stringify(payload);
  return {
    settlement: { _tag: "Success" },
    observation: boundedJsonObservation(
      () => ({ value: payload, truncated: false }),
      { fullRawText: rawText },
    ),
    resultRef: null,
  };
};

const validateRelativePath = (
  rawPath: unknown,
):
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false; readonly reason: string } => {
  if (rawPath === undefined) return { ok: true, value: undefined };
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { ok: false, reason: "path must be a non-empty relative string" };
  }
  const normalized = rawPath.trim().replaceAll("\\", "/");
  if (
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    return {
      ok: false,
      reason: "path must remain within workspace without .. or leading /",
    };
  }
  return { ok: true, value: normalized };
};

const renderFilteredRepoMap = (
  symbols: ReadonlyArray<IndexedCodeSymbol>,
): string => {
  const byFile = new Map<string, IndexedCodeSymbol[]>();
  for (const sym of symbols) {
    const existing = byFile.get(sym.path) ?? [];
    existing.push(sym);
    byFile.set(sym.path, existing);
  }
  const lines: string[] = [];
  let charCount = 0;
  for (const [file, fileSymbols] of byFile) {
    const header = `- \`${file}\``;
    if (charCount + header.length + 1 > MAX_REPO_MAP_CHARS) {
      lines.push("- ...(repoMapMarkdown truncated)");
      break;
    }
    lines.push(header);
    charCount += header.length + 1;
    for (const sym of fileSymbols.slice(0, 20)) {
      const entry = `  - ${sym.exported ? "export " : ""}${sym.kind} \`${sym.name}\` (L${sym.line})`;
      if (charCount + entry.length + 1 > MAX_REPO_MAP_CHARS) {
        lines.push("  - ...(truncated)");
        return lines.join("\n");
      }
      lines.push(entry);
      charCount += entry.length + 1;
    }
  }
  return lines.join("\n");
};

const findFirstSymbolPosition = (
  text: string,
  symbol: string,
): { readonly line: number; readonly character: number } | undefined => {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`\\b${escaped}\\b`, "u");
  const lines = text.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? "";
    const match = pattern.exec(lineText);
    if (match !== null) {
      return { line: i + 1, character: match.index + 1 };
    }
  }
  return undefined;
};

const parsePositiveIntOptional = (
  raw: unknown,
  fieldName: string,
):
  | { readonly ok: true; readonly value: number | undefined }
  | { readonly ok: false; readonly reason: string } => {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    return {
      ok: false,
      reason: `${fieldName} must be a positive 1-based integer`,
    };
  }
  return { ok: true, value: raw };
};

export interface CodeIntelligenceExecutorOptions {
  readonly lspProvider?: LspCodeIntelligenceProvider;
}

interface ParsedCodeIntelligenceArgs {
  readonly action: CodeIntelligenceAction;
  readonly relSubpath: string | undefined;
  readonly symbolArg: string | undefined;
  readonly queryLower: string;
  readonly kindFilter: IndexedCodeSymbol["kind"] | undefined;
  readonly exportedOnly: boolean;
  readonly line: number | undefined;
  readonly character: number | undefined;
  readonly maxFiles: number;
  readonly maxSymbols: number;
}

interface ResolvedCodeTarget {
  readonly rootReal: string;
  readonly targetReal: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly fileText: string;
}

const failResult = (
  error: string,
): { readonly ok: false; readonly result: ToolExecutionResult } => ({
  ok: false,
  result: expectedFailureJson({ ok: false, error }),
});

const parseCodeIntelligenceArgs = (
  argumentsJson: string,
):
  | { readonly ok: true; readonly args: ParsedCodeIntelligenceArgs }
  | { readonly ok: false; readonly result: ToolExecutionResult } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return failResult("code_intelligence arguments are not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return failResult("code_intelligence arguments must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  const rawAction = obj.action === undefined ? "repo_map" : String(obj.action);
  if (!(VALID_ACTIONS as ReadonlyArray<string>).includes(rawAction)) {
    return failResult(`action must be one of: ${VALID_ACTIONS.join(", ")}`);
  }
  const pathCheck = validateRelativePath(obj.path);
  if (!pathCheck.ok) return failResult(pathCheck.reason);
  if (obj.symbol !== undefined && typeof obj.symbol !== "string") {
    return failResult("symbol must be a string");
  }
  if (obj.query !== undefined && typeof obj.query !== "string") {
    return failResult("query must be a string");
  }
  const lineCheck = parsePositiveIntOptional(obj.line, "line");
  if (!lineCheck.ok) return failResult(lineCheck.reason);
  const charCheck = parsePositiveIntOptional(obj.character, "character");
  if (!charCheck.ok) return failResult(charCheck.reason);
  if (
    obj.kind !== undefined &&
    (typeof obj.kind !== "string" ||
      !VALID_KINDS.has(obj.kind as IndexedCodeSymbol["kind"]))
  ) {
    return failResult(`kind must be one of: ${[...VALID_KINDS].join(", ")}`);
  }
  if (obj.exportedOnly !== undefined && typeof obj.exportedOnly !== "boolean") {
    return failResult("exportedOnly must be a boolean");
  }
  const maxFiles = obj.maxFiles ?? 200;
  if (
    typeof maxFiles !== "number" ||
    !Number.isInteger(maxFiles) ||
    maxFiles < 1 ||
    maxFiles > MAX_FILES_CAP
  ) {
    return failResult(
      `maxFiles must be an integer between 1 and ${MAX_FILES_CAP}`,
    );
  }
  const maxSymbols = obj.maxSymbols ?? 150;
  if (
    typeof maxSymbols !== "number" ||
    !Number.isInteger(maxSymbols) ||
    maxSymbols < 1 ||
    maxSymbols > MAX_SYMBOLS_CAP
  ) {
    return failResult(
      `maxSymbols must be an integer between 1 and ${MAX_SYMBOLS_CAP}`,
    );
  }
  const symbolArg =
    typeof obj.symbol === "string" && obj.symbol.trim().length > 0
      ? obj.symbol.trim()
      : typeof obj.query === "string" && obj.query.trim().length > 0
        ? obj.query.trim()
        : undefined;
  return {
    ok: true,
    args: {
      action: rawAction as CodeIntelligenceAction,
      relSubpath: pathCheck.value,
      symbolArg,
      queryLower:
        typeof obj.query === "string" ? obj.query.trim().toLowerCase() : "",
      kindFilter: obj.kind as IndexedCodeSymbol["kind"] | undefined,
      exportedOnly: obj.exportedOnly === true,
      line: lineCheck.value,
      character: charCheck.value,
      maxFiles,
      maxSymbols,
    },
  };
};

const resolveSafeCodeTarget = (
  workspaceRoot: string,
  relSubpath: string | undefined,
):
  | { readonly ok: true; readonly target: ResolvedCodeTarget }
  | { readonly ok: false; readonly result: ToolExecutionResult } => {
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return {
      ok: false,
      result: expectedFailureJson({
        ok: false,
        error: "workspace root unavailable",
      }),
    };
  }
  const targetCandidate =
    relSubpath === undefined ? rootReal : resolve(rootReal, relSubpath);
  if (hasSymlinkComponent(rootReal, targetCandidate)) {
    return {
      ok: false,
      result: expectedFailureJson({
        ok: false,
        error: "symlink traversal outside contained path is prohibited",
      }),
    };
  }
  let targetReal: string;
  let openedFd: number | undefined;
  let isFile = false;
  let isDirectory = false;
  let fileText = "";
  let fileTooLarge = false;
  try {
    targetReal = realpathSync(targetCandidate);
    if (!isContainedWithin(rootReal, targetReal)) {
      return {
        ok: false,
        result: expectedFailureJson({
          ok: false,
          error: "target escapes workspace boundary",
        }),
      };
    }
    openedFd = openSync(
      targetReal,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const st = fstatSync(openedFd);
    if (st.isFile()) {
      isFile = true;
      if (st.size > MAX_FILE_BYTES) {
        fileTooLarge = true;
      } else {
        fileText = readFileSync(openedFd, "utf8");
      }
    } else if (st.isDirectory()) {
      isDirectory = true;
    }
  } catch {
    return {
      ok: false,
      result: expectedFailureJson({
        ok: false,
        error: `path not found: ${relSubpath ?? "."}`,
      }),
    };
  } finally {
    if (openedFd !== undefined) closeSync(openedFd);
  }
  if (fileTooLarge) {
    return {
      ok: false,
      result: expectedFailureJson({
        ok: false,
        error: `target file must be a regular file <= ${MAX_FILE_BYTES} bytes`,
      }),
    };
  }
  return {
    ok: true,
    target: { rootReal, targetReal, isFile, isDirectory, fileText },
  };
};

const filterIndexedSymbols = (
  list: ReadonlyArray<IndexedCodeSymbol>,
  args: ParsedCodeIntelligenceArgs,
  matchQuery: boolean,
): ReadonlyArray<IndexedCodeSymbol> =>
  list
    .filter((sym) => {
      if (args.kindFilter !== undefined && sym.kind !== args.kindFilter) {
        return false;
      }
      if (args.exportedOnly && !sym.exported) return false;
      if (
        matchQuery &&
        args.queryLower.length > 0 &&
        !sym.name.toLowerCase().includes(args.queryLower) &&
        !sym.path.toLowerCase().includes(args.queryLower)
      ) {
        return false;
      }
      return true;
    })
    .slice(0, args.maxSymbols);

const tryLspCodeQuery = async (
  lspProvider: LspCodeIntelligenceProvider,
  args: ParsedCodeIntelligenceArgs,
  target: ResolvedCodeTarget,
  resolvedPosition:
    | { readonly line: number; readonly character: number }
    | undefined,
): Promise<
  | { readonly hit: true; readonly result: ToolExecutionResult }
  | { readonly hit: false; readonly reason: string }
> => {
  const lspOutcome = await lspProvider
    .query({
      action: args.action,
      workspaceRoot: target.rootReal,
      filePath: target.targetReal,
      fileContent: target.fileText,
      ...(resolvedPosition !== undefined
        ? {
            line: resolvedPosition.line,
            character: resolvedPosition.character,
          }
        : {}),
      ...(args.symbolArg !== undefined ? { symbol: args.symbolArg } : {}),
      ...(args.queryLower.length > 0 ? { query: args.queryLower } : {}),
      maxSymbols: args.maxSymbols,
    })
    .catch((err: unknown) => ({
      ok: false as const,
      reason: err instanceof Error ? err.message : String(err),
    }));

  if (!lspOutcome.ok) {
    return { hit: false, reason: lspOutcome.reason };
  }
  const syms = filterIndexedSymbols(
    lspOutcome.symbols ?? [],
    args,
    args.action === "symbols",
  );
  const defs = filterIndexedSymbols(lspOutcome.definitions ?? [], args, false);
  const refs = (lspOutcome.references ?? []).slice(0, args.maxSymbols);
  const diags = (lspOutcome.diagnostics ?? []).slice(0, 100);
  const isDefOrRef =
    args.action === "definition" || args.action === "references";
  return {
    hit: true,
    result: succeedJson({
      action: args.action,
      engine: "lsp",
      serverName: lspOutcome.serverName,
      fileCount: 1,
      symbolCount: isDefOrRef ? defs.length : syms.length,
      truncated: false,
      symbols:
        args.action === "diagnostics" || args.action === "hover"
          ? []
          : isDefOrRef
            ? defs
            : syms,
      diagnostics: args.action === "diagnostics" ? diags : [],
      ...(isDefOrRef ? { definitions: defs } : {}),
      ...(args.action === "references" ? { references: refs } : {}),
      ...(args.action === "hover" ? { hover: lspOutcome.hover ?? null } : {}),
    }),
  };
};

const executeAstHover = (
  args: ParsedCodeIntelligenceArgs,
  target: ResolvedCodeTarget,
  resolvedPosition:
    | { readonly line: number; readonly character: number }
    | undefined,
  lspFallbackReason: string | undefined,
): ToolExecutionResult => {
  const relFile = relative(target.rootReal, target.targetReal).replaceAll(
    "\\",
    "/",
  );
  const defs =
    args.symbolArg !== undefined
      ? findWorkspaceSymbolDefinitions(
          [{ path: relFile, content: target.fileText }],
          args.symbolArg,
        )
      : [];
  const lineText =
    target.fileText.split(/\r?\n/u)[(resolvedPosition?.line ?? 1) - 1] ?? "";
  return succeedJson({
    action: args.action,
    engine: "fallback-ast",
    ...(lspFallbackReason !== undefined ? { lspFallbackReason } : {}),
    fileCount: 1,
    symbolCount: defs.length,
    truncated: false,
    symbols: defs,
    diagnostics: [],
    hover:
      defs[0] !== undefined
        ? {
            contents: `${defs[0].exported ? "export " : ""}${defs[0].kind} ${defs[0].name} (${defs[0].path}:${defs[0].line})`,
            path: relFile,
            line: defs[0].line,
          }
        : lineText.trim().length > 0
          ? {
              contents: lineText.trim(),
              path: relFile,
              line: resolvedPosition?.line ?? 1,
            }
          : null,
  });
};

const executeAstDefinitionOrReferences = (
  args: ParsedCodeIntelligenceArgs,
  target: ResolvedCodeTarget,
  lspFallbackReason: string | undefined,
): ToolExecutionResult => {
  if (args.symbolArg === undefined) {
    return expectedFailureJson({
      ok: false,
      error: `action '${args.action}' requires non-empty symbol or query`,
    });
  }
  let scopedFiles: ReadonlyArray<WorkspaceSourceFile>;
  if (target.isFile) {
    scopedFiles = [
      {
        path: relative(target.rootReal, target.targetReal).replaceAll(
          "\\",
          "/",
        ),
        content: target.fileText,
      },
    ];
  } else if (target.isDirectory) {
    const prefix = relative(target.rootReal, target.targetReal).replaceAll(
      "\\",
      "/",
    );
    const normalizeRel = (p: string): string =>
      prefix.length === 0 ? p : posix.join(prefix, p);
    scopedFiles = collectWorkspaceSourceFiles(
      target.targetReal,
      args.maxFiles,
    ).map((file) => ({
      path: normalizeRel(file.path),
      content: file.content,
    }));
  } else {
    return expectedFailureJson({
      ok: false,
      error: "target must be a regular file or directory",
    });
  }

  if (args.action === "definition") {
    const defs = filterIndexedSymbols(
      findWorkspaceSymbolDefinitions(scopedFiles, args.symbolArg),
      args,
      false,
    );
    return succeedJson({
      action: args.action,
      engine: "fallback-ast",
      ...(lspFallbackReason !== undefined ? { lspFallbackReason } : {}),
      fileCount: scopedFiles.length,
      symbolCount: defs.length,
      truncated: false,
      symbols: defs,
      diagnostics: [],
      definitions: defs,
    });
  }

  const refResult = findWorkspaceSymbolReferences(
    scopedFiles,
    args.symbolArg,
    args.maxSymbols,
  );
  const defs = filterIndexedSymbols(refResult.definitions, args, false);
  return succeedJson({
    action: args.action,
    engine: "fallback-ast",
    ...(lspFallbackReason !== undefined ? { lspFallbackReason } : {}),
    fileCount: scopedFiles.length,
    symbolCount: defs.length,
    truncated: refResult.truncated,
    symbols: defs,
    diagnostics: [],
    definitions: defs,
    references: refResult.references,
  });
};

const executeAstSymbolsOrDiagnostics = (
  args: ParsedCodeIntelligenceArgs,
  target: ResolvedCodeTarget,
  lspFallbackReason: string | undefined,
): ToolExecutionResult => {
  let fileCount = 0;
  let allSymbols: ReadonlyArray<IndexedCodeSymbol> = [];
  let allDiagnostics: ReadonlyArray<IndexedDiagnostic> = [];

  if (target.isFile) {
    const relFile = relative(target.rootReal, target.targetReal).replaceAll(
      "\\",
      "/",
    );
    fileCount = 1;
    allSymbols = extractSymbolsFromSource(relFile, target.fileText).filter(
      (sym) =>
        args.queryLower.length === 0
          ? true
          : sym.name.toLowerCase().includes(args.queryLower) ||
            sym.path.toLowerCase().includes(args.queryLower),
    );
    allDiagnostics = collectLightweightDiagnostics(relFile, target.fileText);
  } else if (target.isDirectory) {
    const prefix = relative(target.rootReal, target.targetReal).replaceAll(
      "\\",
      "/",
    );
    const mapped = buildWorkspaceRepoMap(target.targetReal, {
      maxFiles: args.maxFiles,
      maxSymbols: MAX_SYMBOLS_CAP,
      ...(args.queryLower.length > 0 ? { query: args.queryLower } : {}),
    });
    fileCount = mapped.fileCount;
    const normalizeRel = (p: string): string =>
      prefix.length === 0 ? p : posix.join(prefix, p);
    allSymbols = mapped.symbols.map((sym) => ({
      ...sym,
      path: normalizeRel(sym.path),
    }));
    allDiagnostics = mapped.diagnostics.map((diag) => ({
      ...diag,
      path: normalizeRel(diag.path),
    }));
  } else {
    return expectedFailureJson({
      ok: false,
      error: "target must be a regular file or directory",
    });
  }

  const filteredSymbols = allSymbols.filter((sym) => {
    if (args.kindFilter !== undefined && sym.kind !== args.kindFilter) {
      return false;
    }
    if (args.exportedOnly && !sym.exported) return false;
    return true;
  });
  const boundedSymbols = filteredSymbols.slice(0, args.maxSymbols);
  const boundedDiagnostics = allDiagnostics.slice(0, 100);
  const truncated =
    filteredSymbols.length > boundedSymbols.length ||
    allDiagnostics.length > boundedDiagnostics.length;

  return succeedJson({
    action: args.action,
    engine: "fallback-ast",
    ...(lspFallbackReason !== undefined ? { lspFallbackReason } : {}),
    fileCount,
    symbolCount: boundedSymbols.length,
    truncated,
    symbols: args.action === "diagnostics" ? [] : boundedSymbols,
    diagnostics: args.action === "symbols" ? [] : boundedDiagnostics,
    ...(args.action === "repo_map"
      ? { repoMapMarkdown: renderFilteredRepoMap(boundedSymbols) }
      : {}),
  });
};

export const makeCodeIntelligenceExecutor = (
  options?: CodeIntelligenceExecutorOptions,
): ToolExecutor => ({
  name: "code_intelligence",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.promise(async (): Promise<ToolExecutionResult> => {
      const parsed = parseCodeIntelligenceArgs(intent.argumentsJson);
      if (!parsed.ok) return parsed.result;
      const { args } = parsed;

      const workspaceRoot =
        sandbox.mounts?.find((entry) => entry.ref === "workspace")?.rootPath ??
        sandbox.rootPath;
      const targetRes = resolveSafeCodeTarget(workspaceRoot, args.relSubpath);
      if (!targetRes.ok) return targetRes.result;
      const { target } = targetRes;

      const resolvedPosition =
        args.line !== undefined
          ? { line: args.line, character: args.character ?? 1 }
          : target.isFile && args.symbolArg !== undefined
            ? findFirstSymbolPosition(target.fileText, args.symbolArg)
            : undefined;

      if (
        args.action === "hover" &&
        (!target.isFile || resolvedPosition === undefined)
      ) {
        return expectedFailureJson({
          ok: false,
          error:
            "action 'hover' requires a file path and either line/character or a matching symbol",
        });
      }

      let lspFallbackReason: string | undefined;
      if (
        options?.lspProvider !== undefined &&
        target.isFile &&
        args.action !== "repo_map"
      ) {
        const lsp = await tryLspCodeQuery(
          options.lspProvider,
          args,
          target,
          resolvedPosition,
        );
        if (lsp.hit) return lsp.result;
        lspFallbackReason = lsp.reason;
      }

      if (args.action === "hover") {
        return executeAstHover(
          args,
          target,
          resolvedPosition,
          lspFallbackReason,
        );
      }
      if (args.action === "definition" || args.action === "references") {
        return executeAstDefinitionOrReferences(
          args,
          target,
          lspFallbackReason,
        );
      }
      return executeAstSymbolsOrDiagnostics(args, target, lspFallbackReason);
    }),
});

export const codeIntelligenceExecutor: ToolExecutor =
  makeCodeIntelligenceExecutor();
