import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  encodeLspFrame,
  type IndexedCodeSymbol,
  type IndexedDiagnostic,
  type IndexedSymbolKind,
  type IndexedSymbolReference,
  type LspJsonRpcMessage,
  parseLspFrames,
} from "./code-intelligence.js";

export interface IndexedHoverInfo {
  readonly contents: string;
  readonly path?: string;
  readonly line?: number;
  readonly column?: number;
}

export type CodeIntelligenceAction =
  | "repo_map"
  | "symbols"
  | "diagnostics"
  | "definition"
  | "references"
  | "hover";

export interface LspQueryInput {
  readonly action: CodeIntelligenceAction;
  readonly workspaceRoot: string;
  readonly filePath?: string;
  readonly fileContent?: string;
  readonly line?: number;
  readonly character?: number;
  readonly symbol?: string;
  readonly query?: string;
  readonly maxSymbols?: number;
}

export interface LspQueryResult {
  readonly ok: true;
  readonly serverName: string;
  readonly symbols?: ReadonlyArray<IndexedCodeSymbol>;
  readonly diagnostics?: ReadonlyArray<IndexedDiagnostic>;
  readonly definitions?: ReadonlyArray<IndexedCodeSymbol>;
  readonly references?: ReadonlyArray<IndexedSymbolReference>;
  readonly hover?: IndexedHoverInfo | null;
}

export interface LspQueryMiss {
  readonly ok: false;
  readonly reason: string;
}

export type LspQueryOutcome = LspQueryResult | LspQueryMiss;

export interface LspCodeIntelligenceProvider {
  readonly query: (input: LspQueryInput) => Promise<LspQueryOutcome>;
  readonly disposeAll?: () => Promise<void>;
}

export interface LspDuplexStream {
  readonly write: (chunk: Buffer) => void;
  readonly onData: (listener: (chunk: Buffer) => void) => void;
  readonly onClose: (listener: () => void) => void;
  readonly close: () => void;
}

interface PendingLspRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_LSP_REQUEST_TIMEOUT_MS = 10_000;

export class LspStreamSession {
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private closed = false;
  private initialized = false;
  private readonly pending = new Map<number, PendingLspRequest>();
  private readonly openedDocVersions = new Map<string, number>();
  private readonly openedDocContents = new Map<string, string>();
  private readonly publishedDiagnostics = new Map<
    string,
    ReadonlyArray<IndexedDiagnostic>
  >();

  constructor(
    private readonly stream: LspDuplexStream,
    private readonly workspaceRoot: string,
    private readonly defaultTimeoutMs = DEFAULT_LSP_REQUEST_TIMEOUT_MS,
  ) {
    this.stream.onData((chunk) => {
      this.handleData(chunk);
    });
    this.stream.onClose(() => {
      this.closed = true;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(`LSP stream closed while awaiting request ${id}`),
        );
      }
      this.pending.clear();
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const parsed = parseLspFrames(this.buffer);
    this.buffer = Buffer.from(parsed.remainder);
    for (const msg of parsed.messages) {
      this.dispatchMessage(msg);
    }
  }

  private dispatchMessage(msg: LspJsonRpcMessage): void {
    if (msg.id !== undefined && msg.method !== undefined) {
      const replyResult =
        msg.method === "workspace/configuration" ? [{}] : null;
      this.sendRaw({
        jsonrpc: "2.0",
        id: msg.id,
        result: replyResult,
      });
      return;
    }
    if (msg.method === "textDocument/publishDiagnostics") {
      this.recordPublishedDiagnostics(msg.params);
      return;
    }
    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (entry === undefined) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error !== undefined) {
        entry.reject(
          new Error(`LSP error (${msg.error.code}): ${msg.error.message}`),
        );
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  private sendRaw(message: LspJsonRpcMessage): void {
    if (this.closed) return;
    this.stream.write(encodeLspFrame(message));
  }

  notify(method: string, params: unknown): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  request<T>(
    method: string,
    params: unknown,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("LSP session is closed"));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(
          new Error(`LSP ${method} timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => resolvePromise(value as T),
        reject: rejectPromise,
        timer,
      });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  async ensureInitialized(rootUri: string): Promise<void> {
    if (this.initialized) return;
    await this.request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true },
        textDocument: {
          synchronization: { didSave: true },
          hover: { contentFormat: ["markdown", "plaintext"] },
          definition: { linkSupport: true },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          diagnostic: { dynamicRegistration: false },
          publishDiagnostics: {},
        },
      },
    });
    this.notify("initialized", {});
    this.initialized = true;
  }

  syncDocument(uri: string, languageId: string, text: string): void {
    const prevVersion = this.openedDocVersions.get(uri);
    const prevContent = this.openedDocContents.get(uri);
    if (prevVersion === undefined) {
      this.openedDocVersions.set(uri, 1);
      this.openedDocContents.set(uri, text);
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text },
      });
      return;
    }
    if (prevContent !== text) {
      const nextVersion = prevVersion + 1;
      this.openedDocVersions.set(uri, nextVersion);
      this.openedDocContents.set(uri, text);
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: nextVersion },
        contentChanges: [{ text }],
      });
    }
  }

  getPublishedDiagnostics(uri?: string): ReadonlyArray<IndexedDiagnostic> {
    if (uri !== undefined) {
      return this.publishedDiagnostics.get(uri) ?? [];
    }
    return [...this.publishedDiagnostics.values()].flat();
  }

  async shutdownAndClose(): Promise<void> {
    if (!this.closed) {
      try {
        await this.request("shutdown", null, 1_500);
        this.notify("exit", null);
      } catch {
        // Best-effort graceful shutdown before closing stream.
      }
      this.closed = true;
    }
    this.stream.close();
  }

  private recordPublishedDiagnostics(params: unknown): void {
    if (typeof params !== "object" || params === null) return;
    const p = params as {
      readonly uri?: string;
      readonly diagnostics?: ReadonlyArray<RawLspDiagnostic>;
    };
    if (typeof p.uri !== "string" || !Array.isArray(p.diagnostics)) return;
    const relPath = lspUriToRelativePath(p.uri, this.workspaceRoot);
    this.publishedDiagnostics.set(
      p.uri,
      normalizeLspDiagnostics(relPath, p.diagnostics),
    );
  }
}

export interface RawLspRange {
  readonly start?: { readonly line?: number; readonly character?: number };
  readonly end?: { readonly line?: number; readonly character?: number };
}

export interface RawLspDiagnostic {
  readonly range?: RawLspRange;
  readonly severity?: number;
  readonly message?: string;
  readonly source?: string;
  readonly code?: string | number;
}

export const lspUriToRelativePath = (
  uri: string,
  workspaceRoot: string,
): string => {
  try {
    const fsPath = uri.startsWith("file://") ? fileURLToPath(uri) : uri;
    const rel = relative(workspaceRoot, fsPath).replaceAll("\\", "/");
    return rel.length > 0 ? rel : fsPath;
  } catch {
    return uri.replace(/^file:\/\//u, "");
  }
};

export const normalizeLspDiagnostics = (
  relPath: string,
  items: ReadonlyArray<RawLspDiagnostic>,
): ReadonlyArray<IndexedDiagnostic> =>
  items.map((d) => ({
    path: relPath,
    line: (d.range?.start?.line ?? 0) + 1,
    column: (d.range?.start?.character ?? 0) + 1,
    severity:
      d.severity === 1 ? "error" : d.severity === 2 ? "warning" : "info",
    message:
      d.code !== undefined
        ? `[${d.code}] ${d.message ?? "LSP diagnostic"}`
        : (d.message ?? "LSP diagnostic"),
    source: d.source ?? "lsp",
  }));

const mapLspSymbolKind = (kindNum: number | undefined): IndexedSymbolKind => {
  switch (kindNum) {
    case 5:
      return "class";
    case 6:
    case 9:
      return "method";
    case 10:
      return "enum";
    case 11:
      return "interface";
    case 12:
      return "function";
    case 13:
    case 14:
      return "const";
    case 23:
    case 26:
      return "type";
    default:
      return "const";
  }
};

interface RawLspSymbolNode {
  readonly name?: string;
  readonly detail?: string;
  readonly kind?: number;
  readonly range?: RawLspRange;
  readonly selectionRange?: RawLspRange;
  readonly location?: { readonly uri?: string; readonly range?: RawLspRange };
  readonly children?: ReadonlyArray<RawLspSymbolNode>;
}

export const normalizeLspDocumentSymbols = (
  raw: unknown,
  defaultRelPath: string,
  workspaceRoot: string,
): ReadonlyArray<IndexedCodeSymbol> => {
  if (!Array.isArray(raw)) return [];
  const out: IndexedCodeSymbol[] = [];
  const visit = (
    nodes: ReadonlyArray<RawLspSymbolNode>,
    containerName?: string,
  ): void => {
    for (const node of nodes) {
      if (typeof node.name === "string" && node.name.length > 0) {
        const range = node.selectionRange ?? node.range ?? node.location?.range;
        const path =
          typeof node.location?.uri === "string"
            ? lspUriToRelativePath(node.location.uri, workspaceRoot)
            : defaultRelPath;
        const kind = mapLspSymbolKind(node.kind);
        out.push({
          name: node.name,
          kind,
          path,
          line: (range?.start?.line ?? 0) + 1,
          ...(range?.end?.line !== undefined
            ? { endLine: range.end.line + 1 }
            : {}),
          exported: true,
          signature:
            typeof node.detail === "string" && node.detail.trim().length > 0
              ? `${node.name}: ${node.detail.trim()}`
              : `${kind} ${node.name}`,
          ...(containerName !== undefined ? { containerName } : {}),
        });
      }
      if (Array.isArray(node.children) && node.children.length > 0) {
        visit(node.children, node.name ?? containerName);
      }
    }
  };
  visit(raw as ReadonlyArray<RawLspSymbolNode>);
  return out;
};

interface RawLspLocationLike {
  readonly uri?: string;
  readonly range?: RawLspRange;
  readonly targetUri?: string;
  readonly targetSelectionRange?: RawLspRange;
  readonly targetRange?: RawLspRange;
}

export const normalizeLspLocations = (
  raw: unknown,
  workspaceRoot: string,
  symbolName: string,
): {
  readonly definitions: ReadonlyArray<IndexedCodeSymbol>;
  readonly references: ReadonlyArray<IndexedSymbolReference>;
} => {
  const list: RawLspLocationLike[] = Array.isArray(raw)
    ? (raw as RawLspLocationLike[])
    : raw !== null && typeof raw === "object"
      ? [raw as RawLspLocationLike]
      : [];
  const definitions: IndexedCodeSymbol[] = [];
  const references: IndexedSymbolReference[] = [];
  for (const loc of list) {
    const uri = loc.targetUri ?? loc.uri;
    const range = loc.targetSelectionRange ?? loc.targetRange ?? loc.range;
    if (typeof uri !== "string") continue;
    const path = lspUriToRelativePath(uri, workspaceRoot);
    const line = (range?.start?.line ?? 0) + 1;
    const column = (range?.start?.character ?? 0) + 1;
    definitions.push({
      name: symbolName,
      kind: "function",
      path,
      line,
      exported: true,
      signature: `${symbolName} (${path}:${line}:${column})`,
    });
    references.push({
      path,
      line,
      column,
      snippet: `${path}:${line}:${column}`,
      isDefinition: false,
    });
  }
  return { definitions, references };
};

export const normalizeLspHover = (
  raw: unknown,
  relPath: string,
): IndexedHoverInfo | null => {
  if (raw === null || typeof raw !== "object") return null;
  const h = raw as {
    readonly contents?:
      | string
      | { readonly value?: string }
      | ReadonlyArray<string | { readonly value?: string }>;
    readonly range?: RawLspRange;
  };
  let contents = "";
  if (typeof h.contents === "string") {
    contents = h.contents;
  } else if (Array.isArray(h.contents)) {
    contents = h.contents
      .map((item) => (typeof item === "string" ? item : (item?.value ?? "")))
      .filter((s) => s.length > 0)
      .join("\n\n");
  } else if (
    h.contents !== undefined &&
    typeof h.contents === "object" &&
    "value" in h.contents &&
    typeof h.contents.value === "string"
  ) {
    contents = h.contents.value;
  }
  const trimmed = contents.trim();
  if (trimmed.length === 0) return null;
  return {
    contents: trimmed.slice(0, 4_000),
    path: relPath,
    ...(h.range?.start?.line !== undefined
      ? { line: h.range.start.line + 1 }
      : {}),
    ...(h.range?.start?.character !== undefined
      ? { column: h.range.start.character + 1 }
      : {}),
  };
};
