import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { newUuid7 } from "@arbor/application";
import {
  type CanonicalResourceRegion,
  ExecutionId,
  encodeSandboxEnforcementRuleSetV2,
  type NetworkPolicyV1,
  networkBrokerControlsV2ForMode,
  parse,
  type SandboxProviderCapability,
  sandboxEnforcementRuleSetV2ForProvider,
} from "@arbor/domain";
import {
  SANDBOX_ENV_ALLOWLIST,
  type SandboxProcessLimits,
  type SandboxProcessPortService,
  type SandboxProcessRequest,
  type SandboxProcessStdinHandle,
  sha256Hex,
  TrustedLocalProcessPort,
  type TrustedLocalProcessRequest,
} from "@arbor/ports";
import { TrustedLocalProcessPortLive } from "@arbor/sandbox-local";
import { LspStreamSession } from "@arbor/tool-runtime";
import { Effect, Exit, Fiber } from "effect";

const LINUX_BWRAP_PROVIDER = "linux-bwrap" as const;
const STANDARD_EXECUTABLE_ROOTS = [
  "/usr/bin",
  "/bin",
  "/usr/local/bin",
] as const;
const LSP_PROCESS_WALL_MS = 10 * 60_000;
const LSP_CONNECT_TIMEOUT_MS = 5_000;
const SANDBOX_WORKSPACE_MOUNT_PATH = "/arbor/mounts/workspace";

export type LspProcessExecutionMode = "Disabled" | "NativeOsSupportedOnly";

export interface ResolvedLspServerSpec {
  readonly serverName: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly languageId: string;
}

export interface LaunchedLspSession {
  readonly spec: ResolvedLspServerSpec;
  readonly session: LspStreamSession;
  readonly effectiveWorkspaceRoot: string;
  readonly hostWorkspaceRoot: string;
  readonly sandboxed: boolean;
  readonly stopProcess: () => Promise<void>;
  lastUsedAt: number;
}

interface ProbedLinuxCapability extends SandboxProviderCapability {
  readonly failureCode?: string | null;
  readonly qualificationTuples?: ReadonlyArray<{
    readonly profile: "ReadOnly" | "WorkspaceWrite";
    readonly networkMode: "Disabled" | "Restricted" | "Enabled";
    readonly qualificationEvidenceRef: string;
    readonly validatedLimits: SandboxProcessLimits;
  }>;
}

const isWithinDir = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
  );
};

const isUnderStandardExecutableRoot = (canonicalPath: string): boolean =>
  STANDARD_EXECUTABLE_ROOTS.some((root) => isWithinDir(root, canonicalPath));

const buildTrustedLocalLspRequest = (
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
          normalizedRegion: { _tag: "FileTree", path: workspaceRoot },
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

export interface LaunchLspSessionOptions {
  readonly workspaceRoot: string;
  readonly spec: ResolvedLspServerSpec;
  readonly processExecutionMode?: LspProcessExecutionMode;
  readonly allowTrustedLocalForFunctionalTests?: boolean;
  readonly resolveSandboxProcessPort?: () =>
    | Promise<SandboxProcessPortService | undefined>
    | SandboxProcessPortService
    | undefined;
}

const launchSandboxedLspViaStdio = async (input: {
  readonly workspaceRoot: string;
  readonly spec: ResolvedLspServerSpec;
  readonly sandboxPort: SandboxProcessPortService;
}): Promise<LaunchedLspSession> => {
  const capabilities = (await Effect.runPromise(
    input.sandboxPort.capabilities(),
  )) as ReadonlyArray<ProbedLinuxCapability>;
  const cap = capabilities.find(
    (c) =>
      c.providerId === LINUX_BWRAP_PROVIDER &&
      c.status === "Supported" &&
      (c.failureCode ?? null) === null &&
      c.boundary === "OsEnforced",
  );
  const ruleSet = sandboxEnforcementRuleSetV2ForProvider(LINUX_BWRAP_PROVIDER);
  const proof =
    cap?.qualificationTuples?.find(
      (t) => t.profile === "ReadOnly" && t.networkMode === "Disabled",
    ) ?? cap?.qualificationTuples?.find((t) => t.profile === "ReadOnly");
  if (
    cap === undefined ||
    ruleSet === undefined ||
    proof === undefined ||
    cap.qualificationEvidenceRef === null
  ) {
    throw new Error(
      "Qualified Linux ReadOnly sandbox tuple unavailable for code_intelligence LSP",
    );
  }

  const canonicalRoot = realpathSync.native(input.workspaceRoot);
  const canonicalExe = realpathSync.native(input.spec.command);
  const needsExtraBinMount =
    !isUnderStandardExecutableRoot(canonicalExe) &&
    !isWithinDir(canonicalRoot, canonicalExe);
  const canonicalBinDir = realpathSync.native(dirname(canonicalExe));

  const workspaceRegion: CanonicalResourceRegion = {
    resourceSpaceId: "filesystem",
    normalizedRegion: { _tag: "FileTree", path: canonicalRoot },
  };
  const admittedMounts: Array<{
    readonly ref: string;
    readonly rootPath: string;
    readonly access: "ReadOnly";
  }> = [{ ref: "workspace", rootPath: canonicalRoot, access: "ReadOnly" }];
  const handleMounts: Array<{
    readonly ref: string;
    readonly rootPath: string;
    readonly region: CanonicalResourceRegion;
    readonly access: "ReadOnly";
  }> = [
    {
      ref: "workspace",
      rootPath: canonicalRoot,
      region: workspaceRegion,
      access: "ReadOnly",
    },
  ];
  if (needsExtraBinMount) {
    admittedMounts.push({
      ref: "lsp_bin",
      rootPath: canonicalBinDir,
      access: "ReadOnly",
    });
    handleMounts.push({
      ref: "lsp_bin",
      rootPath: canonicalBinDir,
      region: {
        resourceSpaceId: "filesystem",
        normalizedRegion: { _tag: "FileTree", path: canonicalBinDir },
      },
      access: "ReadOnly",
    });
  }

  const executionId = parse(ExecutionId)(
    `exe_${newUuid7("lsp", `${canonicalRoot}:${randomUUID()}`)}`,
  );
  const handleId = `sbx_lsp_${executionId}`;
  const networkMode =
    proof.networkMode === "Disabled" ? "Disabled" : proof.networkMode;
  const networkPolicy: NetworkPolicyV1 = {
    version: 1,
    mode: networkMode,
    destinations: [],
  };
  const wallTimeMs = Math.max(
    10_000,
    Math.min(LSP_PROCESS_WALL_MS, proof.validatedLimits.wallTimeMs),
  );
  const limits: SandboxProcessLimits = {
    wallTimeMs,
    stdoutBytes: proof.validatedLimits.stdoutBytes,
    stderrBytes: Math.min(256 * 1024, proof.validatedLimits.stderrBytes),
    processCount: Math.min(64, proof.validatedLimits.processCount),
    memoryBytes: Math.min(
      2 * 1024 * 1024 * 1024,
      proof.validatedLimits.memoryBytes,
    ),
    cpuTimeMs: Math.min(wallTimeMs, proof.validatedLimits.cpuTimeMs),
  };

  let stdinHandle: SandboxProcessStdinHandle | undefined;
  let resolveStdinReady!: (handle: SandboxProcessStdinHandle) => void;
  let rejectStdinReady!: (err: Error) => void;
  const stdinReadyPromise = new Promise<SandboxProcessStdinHandle>(
    (res, rej) => {
      resolveStdinReady = res;
      rejectStdinReady = rej;
    },
  );

  const dataListeners = new Set<(chunk: Buffer) => void>();
  const closeListeners = new Set<() => void>();
  let transportClosed = false;
  const notifyClosed = (): void => {
    if (transportClosed) return;
    transportClosed = true;
    for (const listener of closeListeners) {
      try {
        listener();
      } catch {
        // ignore listener failure
      }
    }
    closeListeners.clear();
  };

  const sandboxExecutable = isUnderStandardExecutableRoot(canonicalExe)
    ? canonicalExe
    : isWithinDir(canonicalRoot, canonicalExe)
      ? join(
          SANDBOX_WORKSPACE_MOUNT_PATH,
          relative(canonicalRoot, canonicalExe),
        )
      : join("/arbor/mounts/lsp_bin", basename(canonicalExe));
  const useEnvLauncher = !isUnderStandardExecutableRoot(sandboxExecutable);

  const request: SandboxProcessRequest = {
    policy: {
      kind: "OsEnforcedProcessPolicyV2",
      executionId,
      episodeBinding: {
        _tag: "InboxEpisode",
        entryKey: `lsp:${executionId}`,
        inputKind: "HumanInput",
      },
      sandboxHandleId: handleId,
      policyRevision: 1,
      expiresAt: new Date(Date.now() + wallTimeMs + 30_000).toISOString(),
      policyDigest: sha256Hex(`lsp:${canonicalRoot}:${executionId}`),
      admittedMounts,
      environmentAllowlist: SANDBOX_ENV_ALLOWLIST,
      limits,
      auditRefs: [`lsp:${input.spec.serverName}`],
      profile: "ReadOnly",
      providerId: LINUX_BWRAP_PROVIDER,
      providerVersion: cap.providerVersion,
      capabilityRevision: cap.capabilityRevision,
      enforcementRuleSetDigest: sha256Hex(
        encodeSandboxEnforcementRuleSetV2(ruleSet),
      ),
      qualificationEvidenceRef: proof.qualificationEvidenceRef,
      boundary: "OsEnforced",
      networkPolicy,
      networkBrokerControls: networkBrokerControlsV2ForMode(networkMode),
    },
    handle: {
      handleId,
      rootPath: canonicalRoot,
      mounts: handleMounts,
      writableRegions: [],
    },
    executable: useEnvLauncher ? "env" : sandboxExecutable,
    args: useEnvLauncher
      ? ["--", sandboxExecutable, ...input.spec.args]
      : input.spec.args,
    cwd: { mount: "workspace", path: "." },
    timeoutMs: wallTimeMs,
    ambientEnvironment: {},
    onOutputChunk: (stream, chunk) => {
      if (stream !== "stdout" || transportClosed) return;
      const buf = Buffer.from(chunk, "utf8");
      for (const listener of dataListeners) {
        listener(buf);
      }
    },
    onStdinReady: (handle) => {
      stdinHandle = handle;
      resolveStdinReady(handle);
    },
  };

  const fiber = Effect.runFork(input.sandboxPort.run(request));
  void Effect.runPromise(Fiber.await(fiber)).then((exit) => {
    if (stdinHandle === undefined) {
      if (Exit.isSuccess(exit)) {
        const outcome = exit.value;
        if (outcome._tag === "Unavailable") {
          rejectStdinReady(
            new Error(`Sandboxed LSP unavailable: ${outcome.failureCode}`),
          );
        } else {
          rejectStdinReady(
            new Error(
              `Sandboxed LSP exited before stdio ready (code=${outcome.exitCode}): ${outcome.stderr.slice(0, 300)}`,
            ),
          );
        }
      } else {
        rejectStdinReady(
          new Error(`Sandboxed LSP failed: ${String(exit.cause)}`),
        );
      }
    }
    notifyClosed();
  });

  const stopProcess = async (): Promise<void> => {
    notifyClosed();
    stdinHandle?.end();
    await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
  };

  try {
    await Promise.race([
      stdinReadyPromise,
      new Promise<never>((_res, rej) => {
        const t = setTimeout(
          () =>
            rej(
              new Error(
                `Sandboxed LSP server ${input.spec.serverName} did not start stdio in time`,
              ),
            ),
          LSP_CONNECT_TIMEOUT_MS,
        );
        t.unref?.();
      }),
    ]);
  } catch (err) {
    await stopProcess();
    throw err;
  }

  const session = new LspStreamSession(
    {
      write: (chunk) => {
        if (!transportClosed) stdinHandle?.write(chunk);
      },
      onData: (listener) => {
        dataListeners.add(listener);
      },
      onClose: (listener) => {
        if (transportClosed) {
          listener();
        } else {
          closeListeners.add(listener);
        }
      },
      close: () => {
        notifyClosed();
        stdinHandle?.end();
      },
    },
    SANDBOX_WORKSPACE_MOUNT_PATH,
  );

  try {
    await session.ensureInitialized(
      pathToFileURL(SANDBOX_WORKSPACE_MOUNT_PATH).href,
    );
  } catch (err) {
    await session.shutdownAndClose().catch(() => undefined);
    await stopProcess();
    throw err;
  }

  return {
    spec: input.spec,
    session,
    effectiveWorkspaceRoot: SANDBOX_WORKSPACE_MOUNT_PATH,
    hostWorkspaceRoot: canonicalRoot,
    sandboxed: true,
    stopProcess,
    lastUsedAt: Date.now(),
  };
};

export const launchManagedLspSession = async (
  options: LaunchLspSessionOptions,
): Promise<LaunchedLspSession> => {
  const mode = options.processExecutionMode;
  const allowTrustedLocal =
    options.allowTrustedLocalForFunctionalTests === true;

  if (mode === "Disabled" && !allowTrustedLocal) {
    throw new Error(
      "Sandboxed LSP execution is disabled in the current process execution mode",
    );
  }

  const mustUseOsSandbox =
    mode === "NativeOsSupportedOnly" && !allowTrustedLocal;
  const sandboxPort =
    mustUseOsSandbox || options.resolveSandboxProcessPort !== undefined
      ? await options.resolveSandboxProcessPort?.()
      : undefined;

  if (mustUseOsSandbox && sandboxPort === undefined) {
    throw new Error(
      "NativeOsSupportedOnly LSP execution requires SandboxProcessPort",
    );
  }

  if (sandboxPort !== undefined && (mustUseOsSandbox || !allowTrustedLocal)) {
    return await launchSandboxedLspViaStdio({
      workspaceRoot: options.workspaceRoot,
      spec: options.spec,
      sandboxPort,
    });
  }

  // Explicit test-only / standalone TrustedLocal fallback.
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
        new Error(
          `LSP server ${options.spec.serverName} did not connect in time`,
        ),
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
        buildTrustedLocalLspRequest(options.workspaceRoot, port, options.spec),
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
    options.workspaceRoot,
  );

  try {
    await session.ensureInitialized(pathToFileURL(options.workspaceRoot).href);
  } catch (err) {
    await session.shutdownAndClose().catch(() => undefined);
    await stopProcess();
    throw err;
  }

  return {
    spec: options.spec,
    session,
    effectiveWorkspaceRoot: options.workspaceRoot,
    hostWorkspaceRoot: options.workspaceRoot,
    sandboxed: false,
    stopProcess,
    lastUsedAt: Date.now(),
  };
};
