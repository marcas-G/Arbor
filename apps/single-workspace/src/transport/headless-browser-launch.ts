import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import type { ClientRequestArgs } from "node:http";
import type { Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Duplex } from "node:stream";
import { newUuid7 } from "@arbor/application";
import {
  type CanonicalResourceRegion,
  ExecutionId,
  encodeSandboxEnforcementRuleSetV2,
  type NetworkDestinationV1,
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
  sha256Hex,
  TrustedLocalProcessPort,
  type TrustedLocalProcessRequest,
} from "@arbor/ports";
import { TrustedLocalProcessPortLive } from "@arbor/sandbox-local";
import type { SandboxNetworkBrokerBindingV2 } from "@arbor/sandbox-native-posix";
import { Effect, Exit, Fiber } from "effect";
import { WebSocket } from "ws";
import {
  type BrowserEgressProxyHandle,
  type BrowserSandboxBrokerHandle,
  openBrowserEgressProxy,
  openBrowserSandboxBrokerV2,
} from "./browser-egress-proxy.js";
import type { UpstreamProxySettings } from "./network-egress.js";

const LINUX_BWRAP_PROVIDER = "linux-bwrap" as const;
const STANDARD_TOOLCHAIN_ROOTS = [
  "/usr/bin",
  "/bin",
  "/usr/local/bin",
] as const;
const BROWSER_STARTUP_TIMEOUT_MS = 10_000;
const BROWSER_WALL_TIMEOUT_MS = 10 * 60_000;
const RESTRICTED_PLACEHOLDER_ORIGIN: NetworkDestinationV1 =
  "https://browser-egress.invalid";

export interface DiscoveredBrowser {
  readonly executable: string;
  readonly isHeadlessShell: boolean;
}

export type BrowserSandboxBrokerRegistry = Map<
  string,
  () => Promise<SandboxNetworkBrokerBindingV2>
>;

export type BrowserProcessExecutionMode = "Disabled" | "NativeOsSupportedOnly";

interface ProbedLinuxCapability extends SandboxProviderCapability {
  readonly failureCode?: string | null;
  readonly qualificationTuples?: ReadonlyArray<{
    readonly profile: "ReadOnly" | "WorkspaceWrite";
    readonly networkMode: "Disabled" | "Restricted" | "Enabled";
    readonly qualificationEvidenceRef: string;
    readonly validatedLimits: SandboxProcessLimits;
  }>;
}

const isExecutable = (filePath: string): boolean => {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const isUnderStandardExecutableRoot = (canonicalPath: string): boolean =>
  STANDARD_TOOLCHAIN_ROOTS.some((root) => {
    const rel = relative(root, canonicalPath);
    return (
      rel === "" ||
      (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
    );
  });

export const discoverHeadlessBrowserExecutable =
  (): DiscoveredBrowser | null => {
    const envExe = process.env.ARBOR_BROWSER_EXECUTABLE?.trim();
    if (envExe && envExe.length > 0 && isExecutable(envExe)) {
      return {
        executable: envExe,
        isHeadlessShell: envExe.includes("headless-shell"),
      };
    }

    const pwCache = join(homedir(), ".cache", "ms-playwright");
    if (existsSync(pwCache)) {
      try {
        const dirs = readdirSync(pwCache).sort().reverse();
        for (const d of dirs) {
          if (d.startsWith("chromium_headless_shell-")) {
            for (const sub of [
              "chrome-headless-shell-linux64",
              "chrome-linux",
            ]) {
              const bin = join(pwCache, d, sub, "chrome-headless-shell");
              if (isExecutable(bin)) {
                return { executable: bin, isHeadlessShell: true };
              }
            }
          }
        }
        for (const d of dirs) {
          if (d.startsWith("chromium-")) {
            for (const sub of ["chrome-linux64", "chrome-linux"]) {
              const bin = join(pwCache, d, sub, "chrome");
              if (isExecutable(bin)) {
                return { executable: bin, isHeadlessShell: false };
              }
            }
          }
        }
      } catch {
        // Ignore cache scan failures.
      }
    }

    for (const candidate of [
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
    ]) {
      if (isExecutable(candidate)) {
        return { executable: candidate, isHeadlessShell: false };
      }
    }
    return null;
  };

const waitForDevToolsActivePort = async (
  profileDir: string,
  timeoutMs: number,
  getEarlyFailure: () => string | null,
): Promise<{ readonly port: number; readonly wsPath: string }> => {
  const portFile = join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const earlyFailure = getEarlyFailure();
    if (earlyFailure !== null) {
      throw new Error(earlyFailure);
    }
    if (existsSync(portFile)) {
      const content = readFileSync(portFile, "utf8").trim();
      const lines = content.split(/\r?\n/u);
      const port = Number.parseInt(lines[0] ?? "", 10);
      const wsPath = lines[1]?.trim() ?? "";
      if (Number.isSafeInteger(port) && port > 0 && wsPath.startsWith("/")) {
        return { port, wsPath };
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for headless Chromium DevTools port");
};

const commonChromiumArgs = (
  browser: DiscoveredBrowser,
  userDataDir: string,
  proxyServerUrl: string,
  insideOsSandbox: boolean,
): ReadonlyArray<string> => [
  ...(insideOsSandbox ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
  ...(browser.isHeadlessShell ? [] : ["--headless=new"]),
  "--remote-debugging-port=0",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-sync",
  "--metrics-recording-only",
  `--user-data-dir=${userDataDir}`,
  `--proxy-server=${proxyServerUrl}`,
  // Force Chromium to route loopback requests (127.0.0.1/localhost) through the
  // egress policy proxy too so unauthorized local ports are blocked pre-dial.
  "--proxy-bypass-list=<-loopback>",
];

const buildTrustedLocalBrowserRequest = (
  profileDir: string,
  browser: DiscoveredBrowser,
  proxyServerUrl: string,
): TrustedLocalProcessRequest => ({
  policy: {
    kind: "TrustedLocalUnconfinedRuntimePolicy",
    executionId: "exe_headless_browser" as never,
    episodeBinding: {
      _tag: "WorkEpisode",
      workId: "work_headless_browser" as never,
      targetWorkRevision: 0 as never,
    },
    sandboxHandleId: "sbx_headless_browser",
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
      { ref: "profile", rootPath: profileDir, access: "ReadWrite" },
    ],
    environmentAllowlist: [
      "PATH",
      "HOME",
      "USER",
      "LANG",
      "LC_ALL",
      "TMPDIR",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
    ],
    limits: {
      wallTimeMs: BROWSER_WALL_TIMEOUT_MS,
      stdoutBytes: 256 * 1024,
      stderrBytes: 256 * 1024,
      processCount: 64,
      memoryBytes: 1024 * 1024 * 1024,
      cpuTimeMs: BROWSER_WALL_TIMEOUT_MS,
    },
    auditRefs: ["headless-browser-inspection"],
  },
  handle: {
    handleId: "sbx_headless_browser",
    rootPath: profileDir,
    mounts: [
      {
        ref: "profile",
        rootPath: profileDir,
        region: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { _tag: "FileTree", path: profileDir },
        },
        access: "ReadWrite",
      },
    ],
    writableRegions: [],
  },
  executable: browser.executable,
  args: commonChromiumArgs(browser, profileDir, proxyServerUrl, false),
  cwd: { mount: "profile", path: "." },
  timeoutMs: BROWSER_WALL_TIMEOUT_MS,
  ambientEnvironment: process.env,
});

export interface LaunchBrowserProcessOptions {
  readonly workspaceId: string;
  readonly browser: DiscoveredBrowser;
  readonly processExecutionMode?: BrowserProcessExecutionMode;
  readonly allowTrustedLocalForFunctionalTests?: boolean;
  readonly resolveSandboxProcessPort?: () =>
    | Promise<SandboxProcessPortService | undefined>
    | SandboxProcessPortService
    | undefined;
  readonly browserBrokerRegistry?: BrowserSandboxBrokerRegistry;
  readonly resolveAllowedPreviewPorts: () => ReadonlySet<number>;
  readonly resolveNetworkPolicy?: () => NetworkPolicyV1;
  readonly authorizeDomain?: (input: {
    readonly hostname: string;
    readonly port: 443;
    readonly networkPolicy: NetworkPolicyV1;
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string }
  >;
  readonly resolveHost?: (
    hostname: string,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<string>>;
  readonly connect?: (options: {
    readonly host: string;
    readonly port: number;
    readonly family: 4 | 6;
  }) => Socket;
  readonly upstreamProxy?: UpstreamProxySettings | null;
}

export interface LaunchedBrowserProcess {
  readonly profileDir: string;
  readonly ws: WebSocket;
  readonly sandboxed: boolean;
  readonly cleanup: () => Promise<void>;
}

const openCdpWebSocket = (
  wsUrl: string,
  connectToSandboxPort?: (sandboxPort: number) => Promise<Duplex>,
  sandboxPort?: number,
): WebSocket => {
  if (connectToSandboxPort === undefined || sandboxPort === undefined) {
    return new WebSocket(wsUrl);
  }
  const wsOptions: ClientRequestArgs = {
    createConnection: (_opts, oncreate) => {
      const notify = oncreate as (err: Error | null, socket?: Duplex) => void;
      void connectToSandboxPort(sandboxPort).then(
        (sock) => notify(null, sock),
        (err) => notify(err instanceof Error ? err : new Error(String(err))),
      );
      return null;
    },
  };
  return new WebSocket(wsUrl, wsOptions as never);
};

export const launchManagedBrowserProcess = async (
  options: LaunchBrowserProcessOptions,
): Promise<LaunchedBrowserProcess> => {
  const mode = options.processExecutionMode;
  const allowTrustedLocal =
    options.allowTrustedLocalForFunctionalTests === true;

  if (mode === "Disabled" && !allowTrustedLocal) {
    throw new Error(
      "Sandboxed browser execution is disabled in the current process execution mode",
    );
  }

  const profileDir = realpathSync.native(
    mkdtempSync(join(tmpdir(), "arbor-browser-profile-")),
  );
  const mustUseOsSandbox =
    mode === "NativeOsSupportedOnly" && !allowTrustedLocal;
  const sandboxPort =
    mustUseOsSandbox || options.resolveSandboxProcessPort !== undefined
      ? await options.resolveSandboxProcessPort?.()
      : undefined;

  if (mustUseOsSandbox && sandboxPort === undefined) {
    rmSync(profileDir, { recursive: true, force: true });
    throw new Error(
      "NativeOsSupportedOnly browser execution requires SandboxProcessPort",
    );
  }

  if (sandboxPort !== undefined && (mustUseOsSandbox || !allowTrustedLocal)) {
    const capabilities = (await Effect.runPromise(
      sandboxPort.capabilities(),
    )) as ReadonlyArray<ProbedLinuxCapability>;
    const cap = capabilities.find(
      (c) =>
        c.providerId === LINUX_BWRAP_PROVIDER &&
        c.status === "Supported" &&
        (c.failureCode ?? null) === null &&
        c.boundary === "OsEnforced",
    );
    const ruleSet =
      sandboxEnforcementRuleSetV2ForProvider(LINUX_BWRAP_PROVIDER);
    const proof = cap?.qualificationTuples?.find(
      (t) => t.profile === "WorkspaceWrite" && t.networkMode === "Restricted",
    );
    if (
      cap === undefined ||
      ruleSet === undefined ||
      proof === undefined ||
      cap.qualificationEvidenceRef === null
    ) {
      rmSync(profileDir, { recursive: true, force: true });
      throw new Error(
        "Qualified Linux WorkspaceWrite × Restricted sandbox tuple unavailable for headless browser",
      );
    }

    const canonicalExe = realpathSync.native(options.browser.executable);
    const needsBinMount = !isUnderStandardExecutableRoot(canonicalExe);
    const canonicalBinDir = realpathSync.native(dirname(canonicalExe));

    const profileRegion: CanonicalResourceRegion = {
      resourceSpaceId: "filesystem",
      normalizedRegion: { _tag: "FileTree", path: profileDir },
    };
    const admittedMounts: Array<{
      readonly ref: string;
      readonly rootPath: string;
      readonly access: "ReadOnly" | "ReadWrite";
    }> = [{ ref: "profile", rootPath: profileDir, access: "ReadWrite" }];
    const handleMounts: Array<{
      readonly ref: string;
      readonly rootPath: string;
      readonly region: CanonicalResourceRegion;
      readonly access: "ReadOnly" | "ReadWrite";
    }> = [
      {
        ref: "profile",
        rootPath: profileDir,
        region: profileRegion,
        access: "ReadWrite",
      },
    ];
    if (needsBinMount) {
      admittedMounts.push({
        ref: "browser_bin",
        rootPath: canonicalBinDir,
        access: "ReadOnly",
      });
      handleMounts.push({
        ref: "browser_bin",
        rootPath: canonicalBinDir,
        region: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { _tag: "FileTree", path: canonicalBinDir },
        },
        access: "ReadOnly",
      });
    }

    const executionId = parse(ExecutionId)(
      `exe_${newUuid7("browser", `${options.workspaceId}:${randomUUID()}`)}`,
    );
    const handleId = `sbx_browser_${executionId}`;
    const workspaceNetPolicy = options.resolveNetworkPolicy?.();
    const bwrapEnvelopeDestinations: ReadonlyArray<NetworkDestinationV1> =
      workspaceNetPolicy?.mode === "Restricted" &&
      workspaceNetPolicy.destinations.length > 0
        ? workspaceNetPolicy.destinations
        : [RESTRICTED_PLACEHOLDER_ORIGIN];
    const bwrapNetworkPolicy: NetworkPolicyV1 = {
      version: 1,
      mode: "Restricted",
      destinations: bwrapEnvelopeDestinations,
    };
    const wallTimeMs = Math.max(
      10_000,
      Math.min(BROWSER_WALL_TIMEOUT_MS, proof.validatedLimits.wallTimeMs),
    );
    const limits: SandboxProcessLimits = {
      wallTimeMs,
      stdoutBytes: Math.min(256 * 1024, proof.validatedLimits.stdoutBytes),
      stderrBytes: Math.min(256 * 1024, proof.validatedLimits.stderrBytes),
      processCount: Math.min(128, proof.validatedLimits.processCount),
      memoryBytes: Math.min(
        2 * 1024 * 1024 * 1024,
        proof.validatedLimits.memoryBytes,
      ),
      cpuTimeMs: Math.min(wallTimeMs, proof.validatedLimits.cpuTimeMs),
    };

    let brokerHandle: BrowserSandboxBrokerHandle | undefined;
    try {
      brokerHandle = await openBrowserSandboxBrokerV2({
        resolveAllowedPreviewPorts: options.resolveAllowedPreviewPorts,
        ...(options.resolveNetworkPolicy !== undefined
          ? { resolveNetworkPolicy: options.resolveNetworkPolicy }
          : {}),
        ...(options.authorizeDomain !== undefined
          ? { authorizeDomain: options.authorizeDomain }
          : {}),
        ...(options.resolveHost !== undefined
          ? { resolveHost: options.resolveHost }
          : {}),
        ...(options.connect !== undefined ? { connect: options.connect } : {}),
        ...(options.upstreamProxy !== undefined
          ? { upstreamProxy: options.upstreamProxy }
          : {}),
      });
    } catch (err) {
      rmSync(profileDir, { recursive: true, force: true });
      throw err;
    }

    const activeBroker = brokerHandle;
    const brokerKey = String(executionId);
    options.browserBrokerRegistry?.set(
      brokerKey,
      async () => activeBroker.broker,
    );

    const sandboxExecutable = needsBinMount
      ? join("/arbor/mounts/browser_bin", basename(canonicalExe))
      : canonicalExe;
    const chromiumArgs = commonChromiumArgs(
      options.browser,
      "/arbor/mounts/profile",
      `http://127.0.0.1:${activeBroker.broker.proxyPort}`,
      true,
    );

    const request: SandboxProcessRequest = {
      policy: {
        kind: "OsEnforcedProcessPolicyV2",
        executionId,
        episodeBinding: {
          _tag: "InboxEpisode",
          entryKey: `headless-browser:${options.workspaceId}:${executionId}`,
          inputKind: "HumanInput",
        },
        sandboxHandleId: handleId,
        policyRevision: 1,
        expiresAt: new Date(Date.now() + wallTimeMs + 30_000).toISOString(),
        policyDigest: sha256Hex(
          `headless-browser:${options.workspaceId}:${executionId}`,
        ),
        admittedMounts,
        environmentAllowlist: SANDBOX_ENV_ALLOWLIST,
        limits,
        auditRefs: [`headless-browser:${options.workspaceId}`],
        profile: "WorkspaceWrite",
        providerId: LINUX_BWRAP_PROVIDER,
        providerVersion: cap.providerVersion,
        capabilityRevision: cap.capabilityRevision,
        enforcementRuleSetDigest: sha256Hex(
          encodeSandboxEnforcementRuleSetV2(ruleSet),
        ),
        qualificationEvidenceRef: proof.qualificationEvidenceRef,
        boundary: "OsEnforced",
        networkPolicy: bwrapNetworkPolicy,
        networkBrokerControls: networkBrokerControlsV2ForMode("Restricted"),
      },
      handle: {
        handleId,
        rootPath: profileDir,
        mounts: handleMounts,
        writableRegions: [profileRegion],
      },
      executable: needsBinMount ? "env" : sandboxExecutable,
      args: needsBinMount
        ? ["--", sandboxExecutable, ...chromiumArgs]
        : chromiumArgs,
      cwd: { mount: "profile", path: "." },
      timeoutMs: wallTimeMs,
      ambientEnvironment: {},
    };

    let earlyFailure: string | null = null;
    const fiber = Effect.runFork(sandboxPort.run(request));
    void Effect.runPromise(Fiber.await(fiber)).then((exit) => {
      if (Exit.isSuccess(exit)) {
        const outcome = exit.value;
        if (outcome._tag === "Unavailable") {
          earlyFailure = `Sandboxed browser unavailable: ${outcome.failureCode}`;
        } else {
          earlyFailure = `Sandboxed browser exited early (code=${outcome.exitCode}): ${outcome.stderr.slice(0, 400)}`;
        }
      } else {
        earlyFailure = `Sandboxed browser launch failed: ${String(exit.cause)}`;
      }
    });

    const cleanup = async (): Promise<void> => {
      options.browserBrokerRegistry?.delete(brokerKey);
      await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
      await activeBroker.close().catch(() => undefined);
      try {
        rmSync(profileDir, { recursive: true, force: true });
      } catch {
        // Best-effort profile cleanup.
      }
    };

    let endpoint: { readonly port: number; readonly wsPath: string };
    try {
      endpoint = await waitForDevToolsActivePort(
        profileDir,
        BROWSER_STARTUP_TIMEOUT_MS,
        () => earlyFailure,
      );
    } catch (err) {
      await cleanup();
      throw err;
    }

    const ws = openCdpWebSocket(
      `ws://127.0.0.1:${endpoint.port}${endpoint.wsPath}`,
      (port) => activeBroker.connectToSandboxPort(port),
      endpoint.port,
    );
    return { profileDir, ws, sandboxed: true, cleanup };
  }

  // Explicit test-only / non-NativeOsSupportedOnly fallback: still routes ALL
  // Chromium traffic through the DNS-pinned Browser Egress Policy Proxy.
  let tcpProxy: BrowserEgressProxyHandle;
  try {
    tcpProxy = await openBrowserEgressProxy({
      resolveAllowedPreviewPorts: options.resolveAllowedPreviewPorts,
      ...(options.resolveNetworkPolicy !== undefined
        ? { resolveNetworkPolicy: options.resolveNetworkPolicy }
        : {}),
      ...(options.authorizeDomain !== undefined
        ? { authorizeDomain: options.authorizeDomain }
        : {}),
      ...(options.resolveHost !== undefined
        ? { resolveHost: options.resolveHost }
        : {}),
      ...(options.connect !== undefined ? { connect: options.connect } : {}),
      ...(options.upstreamProxy !== undefined
        ? { upstreamProxy: options.upstreamProxy }
        : {}),
      listenMode: { kind: "tcp" },
    });
  } catch (err) {
    rmSync(profileDir, { recursive: true, force: true });
    throw err;
  }

  let earlyFailure: string | null = null;
  const fiber = Effect.runFork(
    Effect.gen(function* () {
      const port = yield* TrustedLocalProcessPort;
      return yield* port.run(
        buildTrustedLocalBrowserRequest(
          profileDir,
          options.browser,
          tcpProxy.proxyUrl ?? "http://127.0.0.1:0",
        ),
      );
    }).pipe(Effect.provide(TrustedLocalProcessPortLive)),
  );
  void Effect.runPromise(Fiber.await(fiber)).then((exit) => {
    if (Exit.isSuccess(exit)) {
      const outcome = exit.value;
      if (outcome._tag === "Completed") {
        earlyFailure = `Browser process exited early (code=${outcome.exitCode}): ${outcome.stderr.slice(0, 400)}`;
      }
    } else {
      earlyFailure = `Browser launch failed: ${String(exit.cause)}`;
    }
  });

  const cleanup = async (): Promise<void> => {
    await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
    await tcpProxy.close().catch(() => undefined);
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // Best-effort profile cleanup.
    }
  };

  let endpoint: { readonly port: number; readonly wsPath: string };
  try {
    endpoint = await waitForDevToolsActivePort(
      profileDir,
      BROWSER_STARTUP_TIMEOUT_MS,
      () => earlyFailure,
    );
  } catch (err) {
    await cleanup();
    throw err;
  }

  const ws = openCdpWebSocket(
    `ws://127.0.0.1:${endpoint.port}${endpoint.wsPath}`,
  );
  return { profileDir, ws, sandboxed: false, cleanup };
};
