import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { extname, join, relative } from "node:path";

/**
 * Code Intelligence engine (Issue 216):
 * 1. Pure-TypeScript/JS/Python/Go/Rust structural AST/Symbol Repo Map indexer
 *    with zero `node:child_process` usage.
 * 2. Real LSP (Language Server Protocol) `Content-Length` JSON-RPC framing
 *    codec and session wrapper (`initialize`, `textDocument/didOpen`,
 *    `textDocument/definition`, `textDocument/references`, diagnostics).
 */

export interface IndexedCodeSymbol {
  readonly name: string;
  readonly kind:
    | "function"
    | "class"
    | "interface"
    | "type"
    | "const"
    | "method"
    | "enum";
  readonly path: string;
  readonly line: number;
  readonly exported: boolean;
  readonly signature: string;
}

export interface IndexedDiagnostic {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly source: string;
}

export interface RepoMapResult {
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly symbols: ReadonlyArray<IndexedCodeSymbol>;
  readonly diagnostics: ReadonlyArray<IndexedDiagnostic>;
  readonly repoMapMarkdown: string;
}

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "coverage",
  ".cache",
  ".arbor",
]);

const SUPPORTED_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".py",
  ".go",
  ".rs",
]);

export const extractSymbolsFromSource = (
  relPath: string,
  content: string,
): ReadonlyArray<IndexedCodeSymbol> => {
  const ext = extname(relPath).toLowerCase();
  const lines = content.split(/\r?\n/u);
  const symbols: IndexedCodeSymbol[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("*") ||
      trimmed.startsWith("#")
    ) {
      continue;
    }

    if (
      ext === ".ts" ||
      ext === ".tsx" ||
      ext === ".js" ||
      ext === ".jsx" ||
      ext === ".mjs"
    ) {
      const fnMatch =
        /^(export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)/u.exec(
          trimmed,
        );
      if (fnMatch !== null) {
        symbols.push({
          name: fnMatch[2] ?? "",
          kind: "function",
          path: relPath,
          line: i + 1,
          exported: fnMatch[1] !== undefined,
          signature: trimmed.slice(0, 140),
        });
        continue;
      }
      const clsMatch =
        /^(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
          trimmed,
        );
      if (clsMatch !== null) {
        symbols.push({
          name: clsMatch[2] ?? "",
          kind: "class",
          path: relPath,
          line: i + 1,
          exported: clsMatch[1] !== undefined,
          signature: trimmed.slice(0, 140),
        });
        continue;
      }
      const ifaceMatch =
        /^(export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(trimmed);
      if (ifaceMatch !== null) {
        symbols.push({
          name: ifaceMatch[2] ?? "",
          kind: "interface",
          path: relPath,
          line: i + 1,
          exported: ifaceMatch[1] !== undefined,
          signature: trimmed.slice(0, 140),
        });
        continue;
      }
      const typeMatch = trimmed.includes("=")
        ? /^(export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(trimmed)
        : null;
      if (typeMatch !== null) {
        symbols.push({
          name: typeMatch[2] ?? "",
          kind: "type",
          path: relPath,
          line: i + 1,
          exported: typeMatch[1] !== undefined,
          signature: trimmed.slice(0, 140),
        });
        continue;
      }
      const enumMatch =
        /^(export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
          trimmed,
        );
      if (enumMatch !== null) {
        symbols.push({
          name: enumMatch[2] ?? "",
          kind: "enum",
          path: relPath,
          line: i + 1,
          exported: enumMatch[1] !== undefined,
          signature: trimmed.slice(0, 140),
        });
        continue;
      }
      const constFnMatch =
        /^(export\s+)const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|[A-Za-z_$])/u.exec(
          trimmed,
        );
      if (constFnMatch !== null) {
        symbols.push({
          name: constFnMatch[2] ?? "",
          kind: "const",
          path: relPath,
          line: i + 1,
          exported: true,
          signature: trimmed.slice(0, 140),
        });
      }
      continue;
    }

    if (ext === ".py") {
      const pyMatch =
        /^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(trimmed);
      if (pyMatch !== null) {
        symbols.push({
          name: pyMatch[2] ?? "",
          kind: pyMatch[1] === "class" ? "class" : "function",
          path: relPath,
          line: i + 1,
          exported: !(pyMatch[2] ?? "").startsWith("_"),
          signature: trimmed.slice(0, 140),
        });
      }
      continue;
    }

    if (ext === ".go") {
      const goFn =
        /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(trimmed);
      if (goFn !== null) {
        const name = goFn[1] ?? "";
        symbols.push({
          name,
          kind: "function",
          path: relPath,
          line: i + 1,
          exported: /^[A-Z]/u.test(name),
          signature: trimmed.slice(0, 140),
        });
      }
      continue;
    }

    if (ext === ".rs") {
      const rsMatch =
        /^(pub\s+)?(?:async\s+)?(fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
          trimmed,
        );
      if (rsMatch !== null) {
        const kindMap: Record<string, IndexedCodeSymbol["kind"]> = {
          fn: "function",
          struct: "class",
          enum: "enum",
          trait: "interface",
        };
        symbols.push({
          name: rsMatch[3] ?? "",
          kind: kindMap[rsMatch[2] ?? "fn"] ?? "function",
          path: relPath,
          line: i + 1,
          exported: rsMatch[1] !== undefined,
          signature: trimmed.slice(0, 140),
        });
      }
    }
  }
  return symbols;
};

export const collectLightweightDiagnostics = (
  relPath: string,
  content: string,
): ReadonlyArray<IndexedDiagnostic> => {
  const diagnostics: IndexedDiagnostic[] = [];
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const conflictIdx = line.indexOf("<<<<<<<");
    if (conflictIdx === 0) {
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
  return diagnostics;
};

export const buildWorkspaceRepoMap = (
  workspaceRoot: string,
  options?: {
    readonly maxFiles?: number;
    readonly maxSymbols?: number;
    readonly query?: string;
  },
): RepoMapResult => {
  const maxFiles = options?.maxFiles ?? 300;
  const maxSymbols = options?.maxSymbols ?? 400;
  const queryLower = options?.query?.trim().toLowerCase() ?? "";
  const symbols: IndexedCodeSymbol[] = [];
  const diagnostics: IndexedDiagnostic[] = [];
  let fileCount = 0;

  if (existsSync(workspaceRoot)) {
    const walk = (dir: string, depth: number): void => {
      if (depth > 8 || fileCount >= maxFiles) return;
      let entries: ReadonlyArray<import("node:fs").Dirent> = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
      } catch {
        return;
      }
      for (const entry of entries) {
        if (fileCount >= maxFiles) break;
        const name = entry.name;
        if (IGNORED_DIRS.has(name) || entry.isSymbolicLink()) continue;
        const full = join(dir, name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!SUPPORTED_EXTS.has(extname(name).toLowerCase())) continue;
        let text = "";
        let fd: number | undefined;
        try {
          fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          const fdStat = fstatSync(fd);
          if (!fdStat.isFile() || fdStat.size > 256 * 1024) continue;
          text = readFileSync(fd, "utf8");
        } catch {
          continue;
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
        fileCount += 1;
        const rel = relative(workspaceRoot, full).replace(/\\/gu, "/");
        for (const sym of extractSymbolsFromSource(rel, text)) {
          if (
            queryLower.length > 0 &&
            !sym.name.toLowerCase().includes(queryLower) &&
            !sym.path.toLowerCase().includes(queryLower)
          ) {
            continue;
          }
          if (symbols.length < maxSymbols) {
            symbols.push(sym);
          }
        }
        for (const diag of collectLightweightDiagnostics(rel, text)) {
          if (diagnostics.length < 200) {
            diagnostics.push(diag);
          }
        }
      }
    };
    walk(workspaceRoot, 0);
  }

  const byFile = new Map<string, IndexedCodeSymbol[]>();
  for (const sym of symbols) {
    const list = byFile.get(sym.path) ?? [];
    list.push(sym);
    byFile.set(sym.path, list);
  }
  const mdLines: string[] = [];
  for (const [file, fileSymbols] of byFile) {
    mdLines.push(`- \`${file}\``);
    for (const sym of fileSymbols.slice(0, 20)) {
      mdLines.push(
        `  - ${sym.exported ? "export " : ""}${sym.kind} \`${sym.name}\` (L${sym.line})`,
      );
    }
  }

  return {
    fileCount,
    symbolCount: symbols.length,
    symbols,
    diagnostics,
    repoMapMarkdown: mdLines.join("\n"),
  };
};

// ── LSP JSON-RPC Content-Length Framing & Client Session ──────────────

export interface LspJsonRpcMessage {
  readonly jsonrpc: "2.0";
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

export const encodeLspFrame = (message: LspJsonRpcMessage): Buffer => {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.from(
    `Content-Length: ${body.byteLength}\r\n\r\n`,
    "ascii",
  );
  return Buffer.concat([header, body]);
};

export const parseLspFrames = (
  buffer: Buffer,
): {
  readonly messages: ReadonlyArray<LspJsonRpcMessage>;
  readonly remainder: Buffer;
} => {
  const messages: LspJsonRpcMessage[] = [];
  let offset = 0;

  while (offset < buffer.byteLength) {
    const sepIndex = buffer.indexOf("\r\n\r\n", offset, "ascii");
    if (sepIndex < 0) break;
    const headerText = buffer.subarray(offset, sepIndex).toString("ascii");
    const lenMatch = /Content-Length:\s*(\d+)/iu.exec(headerText);
    if (lenMatch === null) break;
    const contentLength = Number.parseInt(lenMatch[1] ?? "0", 10);
    const bodyStart = sepIndex + 4;
    const bodyEnd = bodyStart + contentLength;
    if (bodyEnd > buffer.byteLength) break;
    const bodyText = buffer.subarray(bodyStart, bodyEnd).toString("utf8");
    try {
      messages.push(JSON.parse(bodyText) as LspJsonRpcMessage);
    } catch {
      // skip malformed frame
    }
    offset = bodyEnd;
  }

  return {
    messages,
    remainder: buffer.subarray(offset),
  };
};

export interface LspTransport {
  readonly exchange: (frame: Buffer) => Promise<Buffer>;
}

export class LspClientSession {
  private nextId = 1;
  private readonly diagnosticsByUri = new Map<
    string,
    ReadonlyArray<IndexedDiagnostic>
  >();

  constructor(private readonly transport: LspTransport) {}

  async request<T>(method: string, params: unknown): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    const frame = encodeLspFrame({ jsonrpc: "2.0", id, method, params });
    const rawReply = await this.transport.exchange(frame);
    const { messages } = parseLspFrames(rawReply);
    for (const msg of messages) {
      if (msg.method === "textDocument/publishDiagnostics") {
        this.recordPublishedDiagnostics(msg.params);
      }
    }
    const response = messages.find((m) => m.id === id);
    if (response?.error !== undefined) {
      throw new Error(
        `LSP ${method} error (${response.error.code}): ${response.error.message}`,
      );
    }
    return response?.result as T;
  }

  private recordPublishedDiagnostics(params: unknown): void {
    if (typeof params !== "object" || params === null) return;
    const p = params as {
      readonly uri?: string;
      readonly diagnostics?: ReadonlyArray<{
        readonly range?: {
          readonly start?: {
            readonly line?: number;
            readonly character?: number;
          };
        };
        readonly severity?: number;
        readonly message?: string;
        readonly source?: string;
      }>;
    };
    if (typeof p.uri !== "string" || !Array.isArray(p.diagnostics)) return;
    const path = p.uri.replace(/^file:\/\//u, "");
    const mapped: IndexedDiagnostic[] = p.diagnostics.map((d) => ({
      path,
      line: (d.range?.start?.line ?? 0) + 1,
      column: (d.range?.start?.character ?? 0) + 1,
      severity:
        d.severity === 1 ? "error" : d.severity === 2 ? "warning" : "info",
      message: d.message ?? "LSP diagnostic",
      source: d.source ?? "lsp",
    }));
    this.diagnosticsByUri.set(p.uri, mapped);
  }

  getDiagnostics(uri?: string): ReadonlyArray<IndexedDiagnostic> {
    if (uri !== undefined) {
      return this.diagnosticsByUri.get(uri) ?? [];
    }
    return [...this.diagnosticsByUri.values()].flat();
  }
}
