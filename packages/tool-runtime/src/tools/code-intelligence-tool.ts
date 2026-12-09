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
import { boundedJsonObservation } from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";
import { hasSymlinkComponent, isContainedWithin } from "./memory-store.js";

const VALID_ACTIONS = [
  "repo_map",
  "symbols",
  "diagnostics",
  "definition",
  "references",
] as const;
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

export const codeIntelligenceExecutor: ToolExecutor = {
  name: "code_intelligence",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync((): ToolExecutionResult => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(intent.argumentsJson);
      } catch {
        return expectedFailureJson({
          ok: false,
          error: "code_intelligence arguments are not valid JSON",
        });
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return expectedFailureJson({
          ok: false,
          error: "code_intelligence arguments must be a JSON object",
        });
      }
      const obj = parsed as Record<string, unknown>;
      const action = obj.action === undefined ? "repo_map" : String(obj.action);
      if (!(VALID_ACTIONS as ReadonlyArray<string>).includes(action)) {
        return expectedFailureJson({
          ok: false,
          error: `action must be one of: ${VALID_ACTIONS.join(", ")}`,
        });
      }
      const pathCheck = validateRelativePath(obj.path);
      if (!pathCheck.ok) {
        return expectedFailureJson({ ok: false, error: pathCheck.reason });
      }
      if (obj.symbol !== undefined && typeof obj.symbol !== "string") {
        return expectedFailureJson({
          ok: false,
          error: "symbol must be a string",
        });
      }
      if (obj.query !== undefined && typeof obj.query !== "string") {
        return expectedFailureJson({
          ok: false,
          error: "query must be a string",
        });
      }
      if (
        obj.kind !== undefined &&
        (typeof obj.kind !== "string" ||
          !VALID_KINDS.has(obj.kind as IndexedCodeSymbol["kind"]))
      ) {
        return expectedFailureJson({
          ok: false,
          error: `kind must be one of: ${[...VALID_KINDS].join(", ")}`,
        });
      }
      if (
        obj.exportedOnly !== undefined &&
        typeof obj.exportedOnly !== "boolean"
      ) {
        return expectedFailureJson({
          ok: false,
          error: "exportedOnly must be a boolean",
        });
      }
      const maxFiles = obj.maxFiles ?? 200;
      if (
        typeof maxFiles !== "number" ||
        !Number.isInteger(maxFiles) ||
        maxFiles < 1 ||
        maxFiles > MAX_FILES_CAP
      ) {
        return expectedFailureJson({
          ok: false,
          error: `maxFiles must be an integer between 1 and ${MAX_FILES_CAP}`,
        });
      }
      const maxSymbols = obj.maxSymbols ?? 150;
      if (
        typeof maxSymbols !== "number" ||
        !Number.isInteger(maxSymbols) ||
        maxSymbols < 1 ||
        maxSymbols > MAX_SYMBOLS_CAP
      ) {
        return expectedFailureJson({
          ok: false,
          error: `maxSymbols must be an integer between 1 and ${MAX_SYMBOLS_CAP}`,
        });
      }

      const workspaceRoot =
        sandbox.mounts?.find((entry) => entry.ref === "workspace")?.rootPath ??
        sandbox.rootPath;
      let rootReal: string;
      try {
        rootReal = realpathSync(workspaceRoot);
      } catch {
        return expectedFailureJson({
          ok: false,
          error: "workspace root unavailable",
        });
      }

      const relSubpath = pathCheck.value;
      const targetCandidate =
        relSubpath === undefined ? rootReal : resolve(rootReal, relSubpath);
      if (hasSymlinkComponent(rootReal, targetCandidate)) {
        return expectedFailureJson({
          ok: false,
          error: "symlink traversal outside contained path is prohibited",
        });
      }

      let targetReal: string;
      let openedFd: number | undefined;
      let targetIsFile = false;
      let targetIsDirectory = false;
      let targetFileText = "";
      let fileTooLarge = false;
      try {
        targetReal = realpathSync(targetCandidate);
        if (!isContainedWithin(rootReal, targetReal)) {
          return expectedFailureJson({
            ok: false,
            error: "target escapes workspace boundary",
          });
        }
        openedFd = openSync(
          targetReal,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
        const st = fstatSync(openedFd);
        if (st.isFile()) {
          targetIsFile = true;
          if (st.size > MAX_FILE_BYTES) {
            fileTooLarge = true;
          } else {
            targetFileText = readFileSync(openedFd, "utf8");
          }
        } else if (st.isDirectory()) {
          targetIsDirectory = true;
        }
      } catch {
        return expectedFailureJson({
          ok: false,
          error: `path not found: ${relSubpath ?? "."}`,
        });
      } finally {
        if (openedFd !== undefined) closeSync(openedFd);
      }

      if (fileTooLarge) {
        return expectedFailureJson({
          ok: false,
          error: `target file must be a regular file <= ${MAX_FILE_BYTES} bytes`,
        });
      }

      const symbolArg =
        typeof obj.symbol === "string" && obj.symbol.trim().length > 0
          ? obj.symbol.trim()
          : typeof obj.query === "string" && obj.query.trim().length > 0
            ? obj.query.trim()
            : undefined;
      const queryLower =
        typeof obj.query === "string" ? obj.query.trim().toLowerCase() : "";
      const kindFilter = obj.kind as IndexedCodeSymbol["kind"] | undefined;
      const exportedOnly = obj.exportedOnly === true;

      if (action === "definition" || action === "references") {
        if (symbolArg === undefined) {
          return expectedFailureJson({
            ok: false,
            error: `action '${action}' requires non-empty symbol or query`,
          });
        }
        let scopedFiles: ReadonlyArray<WorkspaceSourceFile>;
        if (targetIsFile) {
          scopedFiles = [
            {
              path: relative(rootReal, targetReal).replaceAll("\\", "/"),
              content: targetFileText,
            },
          ];
        } else if (targetIsDirectory) {
          const prefix = relative(rootReal, targetReal).replaceAll("\\", "/");
          const normalizeRel = (p: string): string =>
            prefix.length === 0 ? p : posix.join(prefix, p);
          scopedFiles = collectWorkspaceSourceFiles(targetReal, maxFiles).map(
            (file) => ({
              path: normalizeRel(file.path),
              content: file.content,
            }),
          );
        } else {
          return expectedFailureJson({
            ok: false,
            error: "target must be a regular file or directory",
          });
        }

        const filterDefs = (
          defs: ReadonlyArray<IndexedCodeSymbol>,
        ): ReadonlyArray<IndexedCodeSymbol> =>
          defs
            .filter((sym) => {
              if (kindFilter !== undefined && sym.kind !== kindFilter)
                return false;
              if (exportedOnly && !sym.exported) return false;
              return true;
            })
            .slice(0, maxSymbols);

        if (action === "definition") {
          const defs = filterDefs(
            findWorkspaceSymbolDefinitions(scopedFiles, symbolArg),
          );
          return succeedJson({
            action,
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
          symbolArg,
          maxSymbols,
        );
        const defs = filterDefs(refResult.definitions);
        return succeedJson({
          action,
          fileCount: scopedFiles.length,
          symbolCount: defs.length,
          truncated: refResult.truncated,
          symbols: defs,
          diagnostics: [],
          definitions: defs,
          references: refResult.references,
        });
      }

      let fileCount = 0;
      let allSymbols: ReadonlyArray<IndexedCodeSymbol> = [];
      let allDiagnostics: ReadonlyArray<IndexedDiagnostic> = [];

      if (targetIsFile) {
        const relFile = relative(rootReal, targetReal).replaceAll("\\", "/");
        fileCount = 1;
        allSymbols = extractSymbolsFromSource(relFile, targetFileText).filter(
          (sym) =>
            queryLower.length === 0
              ? true
              : sym.name.toLowerCase().includes(queryLower) ||
                sym.path.toLowerCase().includes(queryLower),
        );
        allDiagnostics = collectLightweightDiagnostics(relFile, targetFileText);
      } else if (targetIsDirectory) {
        const prefix = relative(rootReal, targetReal).replaceAll("\\", "/");
        const mapped = buildWorkspaceRepoMap(targetReal, {
          maxFiles,
          maxSymbols: MAX_SYMBOLS_CAP,
          ...(queryLower.length > 0 ? { query: queryLower } : {}),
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
        if (kindFilter !== undefined && sym.kind !== kindFilter) return false;
        if (exportedOnly && !sym.exported) return false;
        return true;
      });
      const boundedSymbols = filteredSymbols.slice(0, maxSymbols);
      const boundedDiagnostics = allDiagnostics.slice(0, 100);
      const truncated =
        filteredSymbols.length > boundedSymbols.length ||
        allDiagnostics.length > boundedDiagnostics.length;

      return succeedJson({
        action,
        fileCount,
        symbolCount: boundedSymbols.length,
        truncated,
        symbols: action === "diagnostics" ? [] : boundedSymbols,
        diagnostics: action === "symbols" ? [] : boundedDiagnostics,
        ...(action === "repo_map"
          ? { repoMapMarkdown: renderFilteredRepoMap(boundedSymbols) }
          : {}),
      });
    }),
};
