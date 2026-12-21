import { Resolver } from "node:dns/promises";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import type { NetworkPolicyV1, ProjectId } from "@arbor/domain";
import type { SandboxNetworkBrokerBindingV2 } from "@arbor/sandbox-native-posix";
import {
  GIT_SMART_PROXY_PORT,
  GIT_SMART_PROXY_SOCKET_NAME,
  type GitHttpsCredentialResolver,
  type GitSmartHttpProxyHandle,
  openGitSmartHttpProxyServer,
} from "./git-smart-http-proxy.js";
import {
  authorizeEgressConnectV2,
  canonicalDnsName,
  type EgressAddress,
  type ParsedUpstreamProxy,
  resolveUpstreamProxyFor,
  type UpstreamProxySettings,
  validateEgressAnswersV2,
} from "./network-egress.js";
import { handleV2HttpProxyRequest } from "./network-proxy-broker-v2-http.js";
import { NETWORK_PROXY_HELPER_PATH } from "./network-proxy-helper.js";

export type { UpstreamProxySettings };

const PROXY_PORT = 3128;
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 30_000;
const MAX_PENDING_BYTES = 64 * 1024;
const MAX_SUN_PATH_BYTES = 104;
const CONNECT_PATTERN =
  /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*):443$/u;

export interface NetworkProxyBrokerV2Dependencies {
  readonly resolveAll?: (
    hostname: string,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<string>>;
  /** T2 transport fixture only. Production always dials validated addresses. */
  readonly connect?: (options: {
    readonly host: string;
    readonly port: number;
    readonly family: 4 | 6;
  }) => Socket;
  readonly socketBaseDirectory?: string;
  readonly upstreamProxy?: UpstreamProxySettings | null;
  readonly gitCredentials?: {
    readonly projectId: ProjectId;
    readonly hosts?: ReadonlyArray<string>;
    readonly resolveCredential: GitHttpsCredentialResolver;
  };
  readonly previewBridge?: {
    readonly registerControl: (
      socketPath: string,
    ) => Promise<{ readonly close: () => Promise<void> }>;
  };
  /** Optional v4.0 domain access & interactive approval hook (preset/remembered
   * domains, 300s Domain approval wait, Bypass audit). When omitted, falls back
   * to static `authorizeEgressConnectV2(inputPolicy, hostname)`. */
  readonly authorizeConnect?: (input: {
    readonly hostname: string;
    readonly port: 443;
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string }
  >;
  /** Optional v4.0 proxy-layer `git-receive-pack` push gate (`#430`). */
  readonly authorizeGitReceivePack?: (input: {
    readonly host: string;
    readonly repoPath: string;
    readonly targetRepo: string;
    readonly phase: "refs" | "pack";
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string }
  >;
}

const resolveBrokerSocketDirectory = async (
  explicitBase?: string,
): Promise<string> => {
  const envDataDir = process.env.ARBOR_DATA_DIR?.trim();
  const envRuntimeDir = process.env.ARBOR_RUNTIME_DIR?.trim();
  const xdgRuntimeDir = process.env.XDG_RUNTIME_DIR?.trim();
  const home = homedir();
  const candidates = [
    explicitBase?.trim(),
    envRuntimeDir,
    envDataDir ? join(envDataDir, "nb") : undefined,
    xdgRuntimeDir ? join(xdgRuntimeDir, "arbor-nb") : undefined,
    home ? join(home, ".local", "share", "Arbor", "nb") : undefined,
  ].filter((value): value is string => value !== undefined && value.length > 0);

  for (const base of candidates) {
    await mkdir(base, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(base, "nb-"));
    await chmod(directory, 0o700);
    const canonicalDirectory = await realpath(directory);
    if (
      Buffer.byteLength(
        join(canonicalDirectory, GIT_SMART_PROXY_SOCKET_NAME),
      ) <= MAX_SUN_PATH_BYTES
    ) {
      return canonicalDirectory;
    }
    await rm(canonicalDirectory, { recursive: true, force: true });
  }
  throw new Error("sandbox/network-socket-path-too-long");
};

/** Standard resolver shared with the independent qualification DNS fixture.
 * Production omits servers and uses the host's DNS configuration. */
export const resolveNetworkProxyHostV2 = async (
  hostname: string,
  signal: AbortSignal,
  servers?: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  signal.throwIfAborted();
  const resolver = new Resolver();
  if (servers !== undefined) resolver.setServers([...servers]);
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const results = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    signal.throwIfAborted();
    const addresses: string[] = [];
    let hasTransientFailure = false;
    for (const result of results) {
      if (result.status === "fulfilled") {
        addresses.push(...result.value);
      } else {
        const code = (result.reason as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENODATA" && code !== "ENOTFOUND") {
          hasTransientFailure = true;
        }
      }
    }
    if (addresses.length === 0 && hasTransientFailure) {
      throw new Error("sandbox/dns-unavailable");
    }
    return addresses;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
};

const resolveTargets = async (
  hostname: string,
  signal: AbortSignal,
  dependencies: NetworkProxyBrokerV2Dependencies,
  allowEmptyWithoutCustomResolver: boolean,
): Promise<ReadonlyArray<EgressAddress>> => {
  if (!canonicalDnsName(hostname)) {
    throw new Error("sandbox/network-denied");
  }
  let answers: ReadonlyArray<string>;
  try {
    answers = await (dependencies.resolveAll ?? resolveNetworkProxyHostV2)(
      hostname,
      signal,
    );
  } catch (error) {
    if (
      allowEmptyWithoutCustomResolver &&
      dependencies.resolveAll === undefined
    ) {
      return [];
    }
    throw error;
  }
  if (
    answers.length === 0 &&
    allowEmptyWithoutCustomResolver &&
    dependencies.resolveAll === undefined
  ) {
    return [];
  }
  const candidates = validateEgressAnswersV2(answers);
  if (candidates === null || candidates.length === 0) {
    throw new Error("sandbox/network-denied");
  }
  return candidates;
};

export const resolveEgressTargetsV2 = (
  hostname: string,
  signal: AbortSignal,
  dependencies: NetworkProxyBrokerV2Dependencies,
  allowEmptyWithoutCustomResolver: boolean,
): Promise<ReadonlyArray<EgressAddress>> =>
  resolveTargets(
    hostname,
    signal,
    dependencies,
    allowEmptyWithoutCustomResolver,
  );

const closeSocket = (socket: Duplex): void => {
  if (!socket.destroyed) socket.destroy();
};

const dialCandidates = (input: {
  readonly candidates: ReadonlyArray<EgressAddress>;
  readonly port: number;
  readonly connect: NonNullable<NetworkProxyBrokerV2Dependencies["connect"]>;
  readonly signal: AbortSignal;
  readonly onTrack: (socket: Socket) => void;
  readonly onCurrentSocket: (socket: Socket) => void;
}): Promise<Socket> =>
  new Promise((resolve, reject) => {
    let index = 0;
    const tryNext = () => {
      if (input.signal.aborted) {
        reject(new Error("sandbox/upstream-aborted"));
        return;
      }
      const candidate = input.candidates[index++];
      if (candidate === undefined) {
        reject(new Error("sandbox/upstream-connect-failed"));
        return;
      }
      const target = input.connect({
        host: candidate.address,
        port: input.port,
        family: candidate.family,
      });
      input.onTrack(target);
      input.onCurrentSocket(target);
      let connected = false;
      let settled = false;
      const onFailure = () => {
        if (settled || connected) return;
        settled = true;
        closeSocket(target);
        if (index < input.candidates.length && !input.signal.aborted) {
          tryNext();
        } else {
          reject(new Error("sandbox/upstream-connect-failed"));
        }
      };
      target.once("connect", () => {
        target.off("error", onFailure);
        target.off("close", onFailure);
        if (settled) return;
        settled = true;
        connected = true;
        resolve(target);
      });
      target.once("error", onFailure);
      target.once("close", onFailure);
    };
    tryNext();
  });

const connectViaUpstreamProxy = (input: {
  readonly proxy: ParsedUpstreamProxy;
  readonly targetHost: string;
  readonly signal: AbortSignal;
  readonly onTrack: (socket: Socket) => void;
  readonly onCurrentSocket: (socket: Socket) => void;
}): Promise<{ readonly socket: Socket; readonly leftover: Buffer }> =>
  new Promise((resolve, reject) => {
    const proxySocket =
      input.proxy.protocol === "https:"
        ? tlsConnect({
            host: input.proxy.hostname,
            port: input.proxy.port,
            servername: input.proxy.hostname,
          })
        : createConnection({
            host: input.proxy.hostname,
            port: input.proxy.port,
          });
    input.onTrack(proxySocket);
    input.onCurrentSocket(proxySocket);
    let settled = false;
    let headerBuffer = Buffer.alloc(0);
    const cleanupListeners = () => {
      proxySocket.removeListener("data", onData);
      proxySocket.removeListener("error", onError);
      proxySocket.removeListener("close", onClose);
      input.signal.removeEventListener("abort", onAbort);
    };
    const failProxy = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      closeSocket(proxySocket);
      reject(new Error("sandbox/upstream-connect-failed"));
    };
    const onAbort = () => failProxy();
    const onError = () => failProxy();
    const onClose = () => failProxy();
    const onData = (chunk: Buffer) => {
      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      if (headerBuffer.byteLength > 16 * 1024) {
        failProxy();
        return;
      }
      const marker = headerBuffer.indexOf("\r\n\r\n");
      if (marker < 0) return;
      const headText = headerBuffer.subarray(0, marker).toString("latin1");
      const statusLine = headText.split("\r\n")[0] ?? "";
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/u.exec(statusLine);
      if (statusMatch?.[1] !== "200") {
        failProxy();
        return;
      }
      settled = true;
      cleanupListeners();
      resolve({
        socket: proxySocket,
        leftover: headerBuffer.subarray(marker + 4),
      });
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    proxySocket.once("error", onError);
    proxySocket.once("close", onClose);
    proxySocket.on("data", onData);
    const connectEvent =
      input.proxy.protocol === "https:" ? "secureConnect" : "connect";
    proxySocket.once(connectEvent, () => {
      if (settled || input.signal.aborted) return;
      const authLine =
        input.proxy.proxyAuthorization === undefined
          ? ""
          : `Proxy-Authorization: ${input.proxy.proxyAuthorization}\r\n`;
      proxySocket.write(
        `CONNECT ${input.targetHost}:443 HTTP/1.1\r\nHost: ${input.targetHost}:443\r\n${authLine}\r\n`,
      );
    });
  });

/**
 * V2 is a real HTTP CONNECT + HTTP :80 relay. The broker never terminates TLS:
 * the client inside bubblewrap performs certificate and hostname verification
 * against the origin. Supports IPv4/IPv6, host upstream proxy, and optional
 * per-project Git HTTPS credential / preview bridge sockets.
 */
export const openNetworkProxyBrokerV2 = async (
  inputPolicy: NetworkPolicyV1,
  dependencies: NetworkProxyBrokerV2Dependencies = {},
): Promise<SandboxNetworkBrokerBindingV2> => {
  if (inputPolicy.mode === "Disabled")
    throw new Error("sandbox/network-denied");
  const directory = await resolveBrokerSocketDirectory(
    dependencies.socketBaseDirectory,
  );
  let gitSmartProxyServer: GitSmartHttpProxyHandle | undefined;
  let previewControl: { readonly close: () => Promise<void> } | undefined;
  const extraSocketNames: string[] = [];
  try {
    if (dependencies.gitCredentials !== undefined) {
      gitSmartProxyServer = await openGitSmartHttpProxyServer({
        socketPath: join(directory, GIT_SMART_PROXY_SOCKET_NAME),
        projectId: dependencies.gitCredentials.projectId,
        ...(dependencies.gitCredentials.hosts !== undefined
          ? { allowedHosts: dependencies.gitCredentials.hosts }
          : {}),
        resolveCredential: dependencies.gitCredentials.resolveCredential,
        networkPolicy: inputPolicy,
        ...(dependencies.authorizeConnect === undefined
          ? {}
          : (() => {
              const authorizeConnect = dependencies.authorizeConnect;
              return {
                authorizeHost: async (hostname: string, signal: AbortSignal) =>
                  (
                    await authorizeConnect({
                      hostname,
                      port: 443,
                      signal,
                    })
                  ).allowed,
              };
            })()),
        ...(dependencies.authorizeGitReceivePack === undefined
          ? {}
          : { authorizeReceivePack: dependencies.authorizeGitReceivePack }),
        ...(dependencies.upstreamProxy !== undefined
          ? { upstreamProxy: dependencies.upstreamProxy }
          : {}),
        resolveTargets: (hostname, signal, allowEmpty) =>
          resolveTargets(hostname, signal, dependencies, allowEmpty),
        dialTargets: (dialInput) =>
          dialCandidates({
            ...dialInput,
            connect: dependencies.connect ?? createConnection,
            onTrack: () => undefined,
            onCurrentSocket: () => undefined,
          }),
        connectViaProxy: (proxyInput) =>
          connectViaUpstreamProxy({
            ...proxyInput,
            onTrack: () => undefined,
            onCurrentSocket: () => undefined,
          }),
      });
      extraSocketNames.push(GIT_SMART_PROXY_SOCKET_NAME);
    }
    if (dependencies.previewBridge !== undefined) {
      previewControl = await dependencies.previewBridge.registerControl(
        join(directory, "preview.sock"),
      );
      extraSocketNames.push("preview.sock");
    }
    return await openNetworkProxyBrokerV2Server({
      inputPolicy,
      dependencies,
      directory,
      socketPath: join(directory, "egress.sock"),
      helperPath: NETWORK_PROXY_HELPER_PATH,
      extraSocketNames,
      gitSmartProxyServer,
      previewControl,
    });
  } catch (error) {
    await gitSmartProxyServer?.close().catch(() => undefined);
    await previewControl?.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
};

const openNetworkProxyBrokerV2Server = async (input: {
  readonly inputPolicy: NetworkPolicyV1;
  readonly dependencies: NetworkProxyBrokerV2Dependencies;
  readonly directory: string;
  readonly socketPath: string;
  readonly helperPath: string;
  readonly extraSocketNames: ReadonlyArray<string>;
  readonly gitSmartProxyServer?: GitSmartHttpProxyHandle | undefined;
  readonly previewControl?: { readonly close: () => Promise<void> } | undefined;
}): Promise<SandboxNetworkBrokerBindingV2> => {
  const {
    inputPolicy,
    dependencies,
    directory,
    socketPath,
    helperPath,
    extraSocketNames,
    gitSmartProxyServer,
    previewControl,
  } = input;

  const sockets = new Set<Duplex>();
  const operations = new Set<AbortController>();
  let closing = false;
  let closePromise: Promise<void> | undefined;
  const track = (socket: Duplex) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => closeSocket(socket));
  };

  const server = createServer();
  server.maxConnections = 32;
  server.on("connection", (socket) => {
    track(socket);
    socket.setTimeout(IDLE_TIMEOUT_MS, () => closeSocket(socket));
  });
  server.on("request", (request, response) => {
    void handleV2HttpProxyRequest(request, response, {
      inputPolicy,
      upstreamProxy: dependencies.upstreamProxy,
      ...(dependencies.connect === undefined
        ? {}
        : { connect: dependencies.connect }),
      resolveTargets: (hostname, signal, allowEmpty) =>
        resolveTargets(hostname, signal, dependencies, allowEmpty),
      operations,
      track,
      isClosing: () => closing,
    });
  });
  server.on("connect", (request, socket, head) => {
    socket.pause();
    const hostname = CONNECT_PATTERN.exec(request.url ?? "")?.[1];
    const controller = new AbortController();
    let upstream: Socket | undefined;
    let established = false;
    let failed = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const earlyChunks: Buffer[] = head.byteLength === 0 ? [] : [head];
    let earlyBytes = head.byteLength;
    const bufferEarly = (chunk: Buffer) => {
      earlyBytes += chunk.byteLength;
      if (earlyBytes > MAX_PENDING_BYTES) {
        fail(502, "sandbox/proxy-buffer-limit");
      } else {
        earlyChunks.push(chunk);
      }
    };
    operations.add(controller);
    const finish = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      operations.delete(controller);
      socket.removeListener("close", abort);
      socket.removeListener("end", abort);
      socket.removeListener("data", bufferEarly);
    };
    const abort = () => {
      controller.abort();
      if (upstream !== undefined) closeSocket(upstream);
      closeSocket(socket);
      finish();
    };
    socket.once("close", abort);
    socket.once("end", abort);
    const fail = (status: 403 | 502 | 504, message: string) => {
      if (failed || established) return;
      failed = true;
      controller.abort();
      if (upstream !== undefined) closeSocket(upstream);
      finish();
      if (!socket.destroyed) {
        const reason =
          status === 403
            ? "Forbidden"
            : status === 502
              ? "Bad Gateway"
              : "Gateway Timeout";
        socket.end(
          `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
          () => closeSocket(socket),
        );
      }
    };
    if (
      closing ||
      hostname === undefined ||
      request.headers.host !== request.url ||
      !canonicalDnsName(hostname)
    ) {
      fail(403, "sandbox/network-denied");
      return;
    }
    if (earlyBytes > MAX_PENDING_BYTES) {
      fail(502, "sandbox/proxy-buffer-limit");
      return;
    }
    socket.on("data", bufferEarly);
    socket.resume();
    const authorizePromise =
      dependencies.authorizeConnect !== undefined
        ? dependencies.authorizeConnect({
            hostname,
            port: 443,
            signal: controller.signal,
          })
        : Promise.resolve(
            authorizeEgressConnectV2(inputPolicy, hostname)
              ? ({ allowed: true } as const)
              : ({
                  allowed: false,
                  reason: "sandbox/network-denied",
                } as const),
          );
    void authorizePromise
      .then(async (authResult) => {
        if (
          closing ||
          failed ||
          controller.signal.aborted ||
          socket.destroyed
        ) {
          finish();
          return;
        }
        if (!authResult.allowed) {
          fail(403, authResult.reason);
          return;
        }
        // Start upstream TCP connect timeout only AFTER domain authorization
        // (including any up-to-300s interactive Domain approval wait) completes.
        connectTimer = setTimeout(
          () => fail(504, "sandbox/upstream-connect-timeout"),
          CONNECT_TIMEOUT_MS,
        );
        const upstreamProxy = resolveUpstreamProxyFor(
          dependencies.upstreamProxy,
          "https",
          hostname,
          443,
        );
        const candidates = await resolveTargets(
          hostname,
          controller.signal,
          dependencies,
          upstreamProxy !== undefined,
        );
        if (
          closing ||
          failed ||
          controller.signal.aborted ||
          socket.destroyed
        ) {
          finish();
          return;
        }
        let target: Socket;
        let leftover: Buffer<ArrayBufferLike> = Buffer.alloc(0);
        if (upstreamProxy !== undefined) {
          const proxied = await connectViaUpstreamProxy({
            proxy: upstreamProxy,
            targetHost: hostname,
            signal: controller.signal,
            onTrack: track,
            onCurrentSocket: (s) => {
              upstream = s;
            },
          });
          target = proxied.socket;
          leftover = proxied.leftover;
        } else {
          target = await dialCandidates({
            candidates,
            port: 443,
            connect: dependencies.connect ?? createConnection,
            signal: controller.signal,
            onTrack: track,
            onCurrentSocket: (s) => {
              upstream = s;
            },
          });
        }
        if (connectTimer !== undefined) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
        if (
          closing ||
          failed ||
          controller.signal.aborted ||
          socket.destroyed
        ) {
          closeSocket(target);
          return;
        }
        established = true;
        socket.pause();
        socket.removeListener("data", bufferEarly);
        target.setTimeout(IDLE_TIMEOUT_MS, abort);
        target.once("close", abort);
        target.once("error", abort);
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (leftover.byteLength > 0) socket.write(leftover);
        for (const chunk of earlyChunks) target.write(chunk);
        earlyChunks.length = 0;
        socket.pipe(target);
        target.pipe(socket);
      })
      .catch((error: unknown) => {
        const msg =
          error instanceof Error ? error.message : "sandbox/dns-unavailable";
        if (msg === "sandbox/network-denied") {
          fail(403, "sandbox/network-denied");
        } else if (msg === "sandbox/upstream-connect-failed") {
          fail(502, "sandbox/upstream-connect-failed");
        } else {
          fail(502, "sandbox/dns-unavailable");
        }
      });
  });
  server.on("clientError", (_error, socket) => closeSocket(socket));
  server.on("error", () => {
    for (const socket of sockets) closeSocket(socket);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    await chmod(socketPath, 0o600);
  } catch (error) {
    server.close();
    for (const socket of sockets) closeSocket(socket);
    await gitSmartProxyServer?.close().catch(() => undefined);
    await previewControl?.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    protocol: "V2",
    socketDirectory: directory,
    socketPath,
    helperPath,
    ...(extraSocketNames.length === 0 ? {} : { extraSocketNames }),
    ...(gitSmartProxyServer !== undefined &&
    gitSmartProxyServer.allowedHosts.length > 0
      ? {
          gitProxyPort: GIT_SMART_PROXY_PORT,
          gitProxyHosts: gitSmartProxyServer.allowedHosts,
        }
      : {}),
    proxyPort: PROXY_PORT,
    close() {
      closing = true;
      closePromise ??= (async () => {
        for (const controller of operations) controller.abort();
        for (const socket of sockets) closeSocket(socket);
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await gitSmartProxyServer?.close().catch(() => undefined);
        await previewControl?.close().catch(() => undefined);
        await rm(directory, { recursive: true, force: true });
      })();
      return closePromise;
    },
  };
};
