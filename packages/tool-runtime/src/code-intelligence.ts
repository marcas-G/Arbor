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
import {
  extractStructuralSymbols,
  type IndexedCodeSymbol,
  type IndexedDiagnostic,
  type IndexedSymbolKind,
  type IndexedSymbolReference,
  type WorkspaceSourceFile,
} from "./code-intelligence-ast.js";
import {
  collectStructuralDiagnostics,
  findSymbolReferencesInSource,
  findWorkspaceSymbolDefinitions,
  findWorkspaceSymbolReferences,
} from "./code-intelligence-diagnostics.js";

export {
  findSymbolReferencesInSource,
  findWorkspaceSymbolDefinitions,
  findWorkspaceSymbolReferences,
  type IndexedCodeSymbol,
  type IndexedDiagnostic,
  type IndexedSymbolKind,
  type IndexedSymbolReference,
  type WorkspaceSourceFile,
};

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
): ReadonlyArray<IndexedCodeSymbol> =>
  extractStructuralSymbols(relPath, content);

export const collectLightweightDiagnostics = (
  relPath: string,
  content: string,
): ReadonlyArray<IndexedDiagnostic> =>
  collectStructuralDiagnostics(relPath, content);

export const collectWorkspaceSourceFiles = (
  workspaceRoot: string,
  maxFiles = 300,
): ReadonlyArray<WorkspaceSourceFile> => {
  const files: WorkspaceSourceFile[] = [];
  if (!existsSync(workspaceRoot)) return files;

  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || files.length >= maxFiles) return;
    let entries: ReadonlyArray<import("node:fs").Dirent> = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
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
      files.push({
        path: relative(workspaceRoot, full).replace(/\\/gu, "/"),
        content: text,
      });
    }
  };
  walk(workspaceRoot, 0);
  return files;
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
  const sourceFiles = collectWorkspaceSourceFiles(workspaceRoot, maxFiles);
  const fileCount = sourceFiles.length;

  for (const file of sourceFiles) {
    for (const sym of extractSymbolsFromSource(file.path, file.content)) {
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
    for (const diag of collectLightweightDiagnostics(file.path, file.content)) {
      if (diagnostics.length < 200) {
        diagnostics.push(diag);
      }
    }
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
