import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SandboxProcessPortService } from "@arbor/ports";
import {
  type LspCodeIntelligenceProvider,
  type LspQueryInput,
  type LspQueryOutcome,
  lspUriToRelativePath,
  normalizeLspDiagnostics,
  normalizeLspDocumentSymbols,
  normalizeLspHover,
  normalizeLspLocations,
  type RawLspDiagnostic,
} from "@arbor/tool-runtime";
import {
  type LaunchedLspSession,
  type LspProcessExecutionMode,
  launchManagedLspSession,
  type ResolvedLspServerSpec,
} from "./lsp-sandbox-launch.js";

export type { LspProcessExecutionMode, ResolvedLspServerSpec };

const LSP_SESSION_IDLE_MS = 5 * 60_000;

const isExecutableFile = (candidate: string): boolean => {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const findBinaryOnPath = (name: string): string | null => {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
};

const probeNativeTsExeInDir = (rootDir: string): string | null => {
  const direct = join(
    rootDir,
    "node_modules",
    "@typescript",
    `typescript-${process.platform}-${process.arch}`,
    "lib",
    "tsc",
  );
  if (isExecutableFile(direct)) return direct;

  const pkgBase = join(rootDir, "node_modules", ".pnpm");
  if (!existsSync(pkgBase)) return null;
  try {
    const entries = readdirSync(pkgBase);
    const prefix = `@typescript+typescript-${process.platform}-`;
    const tsNative = entries.find((e) => e.startsWith(prefix));
    if (tsNative !== undefined) {
      const inner = join(pkgBase, tsNative, "node_modules", "@typescript");
      if (existsSync(inner)) {
        for (const archDir of readdirSync(inner)) {
          const exe = join(inner, archDir, "lib", "tsc");
          if (isExecutableFile(exe)) return exe;
        }
      }
    }
  } catch {
    // Ignore directory scan errors.
  }
  return null;
};

const walkAncestorsForNativeTs = (startDir: string): string | null => {
  let current = resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    const found = probeNativeTsExeInDir(current);
    if (found !== null) return found;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
};

let cachedFallbackNativeTsExe: string | null | undefined;

const resolveNativeTypeScriptLspExe = (
  workspaceRoot: string,
): string | null => {
  const inWorkspace = walkAncestorsForNativeTs(workspaceRoot);
  if (inWorkspace !== null) return inWorkspace;
  if (cachedFallbackNativeTsExe !== undefined) return cachedFallbackNativeTsExe;
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const found =
    walkAncestorsForNativeTs(process.cwd()) ??
    walkAncestorsForNativeTs(moduleDir);
  cachedFallbackNativeTsExe = found;
  return found;
};

const languageIdForExt = (ext: string): string => {
  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
      return "typescriptreact";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "javascriptreact";
    case ".py":
      return "python";
    case ".go":
      return "go";
    case ".rs":
      return "rust";
    case ".c":
    case ".h":
      return "c";
    case ".cpp":
    case ".cc":
    case ".hpp":
      return "cpp";
    default:
      return "plaintext";
  }
};

const loadWorkspaceLspOverride = (
  workspaceRoot: string,
  ext: string,
  isTrusted: boolean,
): ResolvedLspServerSpec | null => {
  if (!isTrusted) return null;
  const cfgPath = join(workspaceRoot, ".arbor", "lsp.json");
  if (!existsSync(cfgPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      readonly servers?: Readonly<
        Record<
          string,
          {
            readonly command?: string;
            readonly args?: ReadonlyArray<string>;
            readonly name?: string;
          }
        >
      >;
    };
    const entry = raw.servers?.[ext];
    if (
      typeof entry?.command !== "string" ||
      entry.command.trim().length === 0
    ) {
      return null;
    }
    const cmd = entry.command.trim();
    const resolvedCmd =
      cmd.includes("/") && isExecutableFile(cmd) ? cmd : findBinaryOnPath(cmd);
    if (resolvedCmd === null) return null;
    return {
      serverName: entry.name?.trim() || cmd,
      command: resolvedCmd,
      args: Array.isArray(entry.args)
        ? entry.args.filter((a): a is string => typeof a === "string")
        : [],
      languageId: languageIdForExt(ext),
    };
  } catch {
    return null;
  }
};

export const discoverLspServerForFile = (
  workspaceRoot: string,
  filePath: string,
  isTrusted = false,
): ResolvedLspServerSpec | null => {
  const ext = extname(filePath).toLowerCase();
  const override = loadWorkspaceLspOverride(workspaceRoot, ext, isTrusted);
  if (override !== null) return override;

  if (
    ext === ".ts" ||
    ext === ".tsx" ||
    ext === ".mts" ||
    ext === ".cts" ||
    ext === ".js" ||
    ext === ".jsx" ||
    ext === ".mjs" ||
    ext === ".cjs"
  ) {
    const nativeTs = resolveNativeTypeScriptLspExe(workspaceRoot);
    if (nativeTs !== null) {
      return {
        serverName: "typescript-native-lsp",
        command: nativeTs,
        args: ["--lsp", "--stdio"],
        languageId: languageIdForExt(ext),
      };
    }
    const tsLs = findBinaryOnPath("typescript-language-server");
    if (tsLs !== null) {
      return {
        serverName: "typescript-language-server",
        command: tsLs,
        args: ["--stdio"],
        languageId: languageIdForExt(ext),
      };
    }
    return null;
  }

  if (ext === ".py") {
    const pyright = findBinaryOnPath("pyright-langserver");
    if (pyright !== null) {
      return {
        serverName: "pyright-langserver",
        command: pyright,
        args: ["--stdio"],
        languageId: "python",
      };
    }
    const pylsp = findBinaryOnPath("pylsp");
    if (pylsp !== null) {
      return {
        serverName: "pylsp",
        command: pylsp,
        args: [],
        languageId: "python",
      };
    }
    return null;
  }

  if (ext === ".go") {
    const gopls = findBinaryOnPath("gopls");
    return gopls !== null
      ? { serverName: "gopls", command: gopls, args: [], languageId: "go" }
      : null;
  }

  if (ext === ".rs") {
    const ra = findBinaryOnPath("rust-analyzer");
    return ra !== null
      ? {
          serverName: "rust-analyzer",
          command: ra,
          args: [],
          languageId: "rust",
        }
      : null;
  }

  if (
    ext === ".c" ||
    ext === ".h" ||
    ext === ".cpp" ||
    ext === ".cc" ||
    ext === ".hpp"
  ) {
    const clangd = findBinaryOnPath("clangd");
    return clangd !== null
      ? {
          serverName: "clangd",
          command: clangd,
          args: [],
          languageId: languageIdForExt(ext),
        }
      : null;
  }

  return null;
};

const toSessionDocumentPath = (
  hostFilePath: string,
  cached: LaunchedLspSession,
): string => {
  if (!cached.sandboxed) return hostFilePath;
  const canonicalFile = existsSync(hostFilePath)
    ? realpathSync.native(hostFilePath)
    : resolve(hostFilePath);
  const rel = relative(cached.hostWorkspaceRoot, canonicalFile);
  return join(cached.effectiveWorkspaceRoot, rel);
};

export interface LspSocketCodeIntelligenceProviderOptions {
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
  readonly processExecutionMode?: LspProcessExecutionMode;
  readonly allowTrustedLocalForFunctionalTests?: boolean;
  readonly resolveSandboxProcessPort?: () =>
    | Promise<SandboxProcessPortService | undefined>
    | SandboxProcessPortService
    | undefined;
}

export const makeLspSocketCodeIntelligenceProvider = (
  options?: LspSocketCodeIntelligenceProviderOptions,
): LspCodeIntelligenceProvider => {
  const sessions = new Map<string, LaunchedLspSession>();
  const inFlight = new Map<string, Promise<LaunchedLspSession>>();
  const generationByKey = new Map<string, number>();

  const bumpGeneration = (key: string): number => {
    const next = (generationByKey.get(key) ?? 0) + 1;
    generationByKey.set(key, next);
    return next;
  };

  const evictIdle = (): void => {
    const now = Date.now();
    for (const [key, entry] of sessions) {
      if (
        entry.session.isClosed ||
        now - entry.lastUsedAt > LSP_SESSION_IDLE_MS
      ) {
        sessions.delete(key);
        void entry.session
          .shutdownAndClose()
          .catch(() => undefined)
          .finally(() => entry.stopProcess());
      }
    }
  };

  const getOrCreateSession = async (
    workspaceRoot: string,
    spec: ResolvedLspServerSpec,
  ): Promise<LaunchedLspSession> => {
    evictIdle();
    const key = `${workspaceRoot}::${spec.serverName}`;
    const existing = sessions.get(key);
    if (existing !== undefined && !existing.session.isClosed) {
      existing.lastUsedAt = Date.now();
      return existing;
    }

    const pending = inFlight.get(key);
    if (pending !== undefined) {
      const joined = await pending;
      joined.lastUsedAt = Date.now();
      return joined;
    }

    const startGen = generationByKey.get(key) ?? 0;
    const launchPromise = launchManagedLspSession({
      workspaceRoot,
      spec,
      ...(options?.processExecutionMode !== undefined
        ? { processExecutionMode: options.processExecutionMode }
        : {}),
      ...(options?.allowTrustedLocalForFunctionalTests !== undefined
        ? {
            allowTrustedLocalForFunctionalTests:
              options.allowTrustedLocalForFunctionalTests,
          }
        : {}),
      ...(options?.resolveSandboxProcessPort !== undefined
        ? { resolveSandboxProcessPort: options.resolveSandboxProcessPort }
        : {}),
    }).then(async (created) => {
      if ((generationByKey.get(key) ?? 0) !== startGen) {
        await created.session.shutdownAndClose().catch(() => undefined);
        await created.stopProcess();
        throw new Error("LSP session was disposed during launch");
      }
      sessions.set(key, created);
      return created;
    });
    inFlight.set(key, launchPromise);
    try {
      return await launchPromise;
    } finally {
      if (inFlight.get(key) === launchPromise) {
        inFlight.delete(key);
      }
    }
  };

  const query = async (input: LspQueryInput): Promise<LspQueryOutcome> => {
    if (input.filePath === undefined || input.fileContent === undefined) {
      return { ok: false, reason: "LSP query requires a target file" };
    }
    const isTrusted =
      options?.isWorkspaceRootTrusted?.(input.workspaceRoot) ?? false;
    const spec = discoverLspServerForFile(
      input.workspaceRoot,
      input.filePath,
      isTrusted,
    );
    if (spec === null) {
      return {
        ok: false,
        reason: `No LSP server available for ${extname(input.filePath) || "file"}`,
      };
    }

    let cached: LaunchedLspSession;
    try {
      cached = await getOrCreateSession(input.workspaceRoot, spec);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    const effectiveFilePath = toSessionDocumentPath(input.filePath, cached);
    const docUri = pathToFileURL(effectiveFilePath).href;
    const relPath = lspUriToRelativePath(docUri, cached.effectiveWorkspaceRoot);
    cached.session.syncDocument(docUri, spec.languageId, input.fileContent);
    cached.lastUsedAt = Date.now();

    const pos = {
      line: Math.max(0, (input.line ?? 1) - 1),
      character: Math.max(0, (input.character ?? 1) - 1),
    };

    try {
      if (input.action === "hover") {
        const raw = await cached.session.request("textDocument/hover", {
          textDocument: { uri: docUri },
          position: pos,
        });
        return {
          ok: true,
          serverName: spec.serverName,
          hover: normalizeLspHover(raw, relPath),
        };
      }

      if (input.action === "definition") {
        const raw = await cached.session.request("textDocument/definition", {
          textDocument: { uri: docUri },
          position: pos,
        });
        const norm = normalizeLspLocations(
          raw,
          cached.effectiveWorkspaceRoot,
          input.symbol ?? "symbol",
        );
        return {
          ok: true,
          serverName: spec.serverName,
          definitions: norm.definitions,
          symbols: norm.definitions,
        };
      }

      if (input.action === "references") {
        const raw = await cached.session.request("textDocument/references", {
          textDocument: { uri: docUri },
          position: pos,
          context: { includeDeclaration: true },
        });
        const norm = normalizeLspLocations(
          raw,
          cached.effectiveWorkspaceRoot,
          input.symbol ?? "symbol",
        );
        return {
          ok: true,
          serverName: spec.serverName,
          definitions: norm.definitions,
          references: norm.references,
        };
      }

      if (input.action === "symbols") {
        const raw = await cached.session.request(
          "textDocument/documentSymbol",
          { textDocument: { uri: docUri } },
        );
        return {
          ok: true,
          serverName: spec.serverName,
          symbols: normalizeLspDocumentSymbols(
            raw,
            relPath,
            cached.effectiveWorkspaceRoot,
          ),
        };
      }

      if (input.action === "diagnostics") {
        let items: ReadonlyArray<RawLspDiagnostic> | undefined;
        try {
          const pull = await cached.session.request<{
            readonly items?: ReadonlyArray<RawLspDiagnostic>;
          }>("textDocument/diagnostic", { textDocument: { uri: docUri } });
          if (Array.isArray(pull?.items)) {
            items = pull.items;
          }
        } catch {
          // Server may use push publishDiagnostics instead of pull diagnostics.
        }
        const diagnostics =
          items !== undefined
            ? normalizeLspDiagnostics(relPath, items)
            : cached.session.getPublishedDiagnostics(docUri);
        return {
          ok: true,
          serverName: spec.serverName,
          diagnostics,
        };
      }

      return { ok: false, reason: `Unsupported LSP action: ${input.action}` };
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const disposeAll = async (): Promise<void> => {
    const keys = new Set<string>([...sessions.keys(), ...inFlight.keys()]);
    for (const key of keys) bumpGeneration(key);
    const entries = [...sessions.values()];
    const launching = [...inFlight.values()];
    sessions.clear();
    inFlight.clear();
    await Promise.all([
      ...entries.map((entry) =>
        entry.session
          .shutdownAndClose()
          .catch(() => undefined)
          .finally(() => entry.stopProcess()),
      ),
      ...launching.map((p) =>
        p
          .then((entry) =>
            entry.session
              .shutdownAndClose()
              .catch(() => undefined)
              .finally(() => entry.stopProcess()),
          )
          .catch(() => undefined),
      ),
    ]);
  };

  return { query, disposeAll };
};
