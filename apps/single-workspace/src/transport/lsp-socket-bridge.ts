import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  TrustedLocalProcessPort,
  type TrustedLocalProcessRequest,
} from "@arbor/ports";
import { TrustedLocalProcessPortLive } from "@arbor/sandbox-local";
import {
  type LspCodeIntelligenceProvider,
  type LspQueryInput,
  type LspQueryOutcome,
  LspStreamSession,
  lspUriToRelativePath,
  normalizeLspDiagnostics,
  normalizeLspDocumentSymbols,
  normalizeLspHover,
  normalizeLspLocations,
  type RawLspDiagnostic,
} from "@arbor/tool-runtime";
import { Effect, Fiber } from "effect";

interface ResolvedLspServerSpec {
  readonly serverName: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly languageId: string;
}

interface CachedLspSession {
  readonly spec: ResolvedLspServerSpec;
  readonly session: LspStreamSession;
  readonly stopProcess: () => Promise<void>;
  lastUsedAt: number;
}

const LSP_SESSION_IDLE_MS = 5 * 60_000;
const LSP_PROCESS_WALL_MS = 10 * 60_000;
const LSP_CONNECT_TIMEOUT_MS = 5_000;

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

const buildLspProcessRequest = (
  workspaceRoot: string,
  port: number,
  spec: ResolvedLspServerSpec,
): TrustedLocalProcessRequest => ({
  policy: {
    kind: "TrustedLocalUnconfinedRuntimePolicy",
    executionId: "exe_lsp_code_intelligence" as never,
    episodeBinding: {
      _tag: "WorkEpisode",
      workId: "work_lsp_code_intelligence" as never,
      targetWorkRevision: 0 as never,
    },
    sandboxHandleId: "sbx_lsp_code_intelligence",
    policyRevision: 1,
    profile: "FullAccess",
    providerId: "TrustedLocal",
    providerVersion: "builtin-v1",
    capabilityRevision: "builtin-v1",
    boundary: "TrustedLocal",
    trustedRuntimeIdentity: "TrustedLocal",
    trustedRuntimeVersion: "builtin-v1",
    networkBoundary: "Unconfined",
    policyDigest: "0".repeat(64),
    admittedMounts: [
      { ref: "workspace", rootPath: workspaceRoot, access: "ReadWrite" },
    ],
    environmentAllowlist: ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR"],
    limits: {
      wallTimeMs: LSP_PROCESS_WALL_MS,
      stdoutBytes: 256 * 1024,
      stderrBytes: 256 * 1024,
      processCount: 16,
      memoryBytes: 1024 * 1024 * 1024,
      cpuTimeMs: LSP_PROCESS_WALL_MS,
    },
    auditRefs: ["lsp-code-intelligence"],
  },
  handle: {
    handleId: "sbx_lsp_code_intelligence",
    rootPath: workspaceRoot,
    mounts: [
      {
        ref: "workspace",
        rootPath: workspaceRoot,
        region: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { kind: "FileTree", path: workspaceRoot },
        },
        access: "ReadWrite",
      },
    ],
    writableRegions: [],
  },
  executable: "/bin/bash",
  args: [
    "-c",
    `exec 3<>/dev/tcp/127.0.0.1/${port}; exec "$0" "$@" <&3 >&3`,
    spec.command,
    ...spec.args,
  ],
  cwd: { mount: "workspace", path: "." },
  timeoutMs: LSP_PROCESS_WALL_MS,
  ambientEnvironment: process.env,
});

const startLspSessionProcess = async (
  workspaceRoot: string,
  spec: ResolvedLspServerSpec,
): Promise<CachedLspSession> => {
  const server = createServer();
  let acceptedSocket: Socket | null = null;

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr !== null && typeof addr === "object") {
        resolvePort(addr.port);
      } else {
        rejectPort(new Error("Failed to bind ephemeral LSP loopback socket"));
      }
    });
  });

  const socketPromise = new Promise<Socket>((resolveSocket, rejectSocket) => {
    const timer = setTimeout(() => {
      server.close();
      rejectSocket(
        new Error(`LSP server ${spec.serverName} did not connect in time`),
      );
    }, LSP_CONNECT_TIMEOUT_MS);
    timer.unref?.();
    server.once("connection", (sock) => {
      clearTimeout(timer);
      acceptedSocket = sock;
      server.close();
      resolveSocket(sock);
    });
  });

  const fiber = Effect.runFork(
    Effect.gen(function* () {
      const portService = yield* TrustedLocalProcessPort;
      return yield* portService.run(
        buildLspProcessRequest(workspaceRoot, port, spec),
      );
    }).pipe(Effect.provide(TrustedLocalProcessPortLive)),
  );

  const stopProcess = async (): Promise<void> => {
    acceptedSocket?.destroy();
    server.close();
    await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
  };

  let sock: Socket;
  try {
    sock = await socketPromise;
  } catch (err) {
    await stopProcess();
    throw err;
  }

  const session = new LspStreamSession(
    {
      write: (chunk) => {
        if (!sock.destroyed) sock.write(chunk);
      },
      onData: (listener) => {
        sock.on("data", listener);
      },
      onClose: (listener) => {
        sock.once("close", listener);
        sock.once("error", listener);
      },
      close: () => {
        sock.destroy();
      },
    },
    workspaceRoot,
  );

  try {
    await session.ensureInitialized(pathToFileURL(workspaceRoot).href);
  } catch (err) {
    await session.shutdownAndClose();
    await stopProcess();
    throw err;
  }

  return {
    spec,
    session,
    stopProcess,
    lastUsedAt: Date.now(),
  };
};

export const makeLspSocketCodeIntelligenceProvider = (options?: {
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
}): LspCodeIntelligenceProvider => {
  const sessions = new Map<string, CachedLspSession>();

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
          .finally(() => entry.stopProcess());
      }
    }
  };

  const getOrCreateSession = async (
    workspaceRoot: string,
    spec: ResolvedLspServerSpec,
  ): Promise<CachedLspSession> => {
    evictIdle();
    const key = `${workspaceRoot}::${spec.serverName}`;
    const existing = sessions.get(key);
    if (existing !== undefined && !existing.session.isClosed) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const created = await startLspSessionProcess(workspaceRoot, spec);
    sessions.set(key, created);
    return created;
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

    let cached: CachedLspSession;
    try {
      cached = await getOrCreateSession(input.workspaceRoot, spec);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    const docUri = pathToFileURL(input.filePath).href;
    const relPath = lspUriToRelativePath(docUri, input.workspaceRoot);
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
          input.workspaceRoot,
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
          input.workspaceRoot,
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
            input.workspaceRoot,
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
    const entries = [...sessions.values()];
    sessions.clear();
    await Promise.all(
      entries.map((entry) =>
        entry.session
          .shutdownAndClose()
          .catch(() => undefined)
          .finally(() => entry.stopProcess()),
      ),
    );
  };

  return { query, disposeAll };
};
