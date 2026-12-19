import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  TrustedLocalProcessPort,
  type TrustedLocalProcessRequest,
} from "@arbor/ports";
import { TrustedLocalProcessPortLive } from "@arbor/sandbox-local";
import {
  type BrowserActionDriverOutcome,
  type BrowserActionInput,
  type BrowserConsoleLogEntry,
  type BrowserInspectionDriver,
  type BrowserNetworkErrorEntry,
  validateBrowserTargetUrl,
} from "@arbor/tool-runtime";
import { Effect, Fiber } from "effect";
import { WebSocket } from "ws";

const MAX_CAPTURED_LOGS = 100;
const BROWSER_STARTUP_TIMEOUT_MS = 10_000;
const BROWSER_IDLE_TIMEOUT_MS = 5 * 60_000;
const BROWSER_WALL_TIMEOUT_MS = 10 * 60_000;

interface DiscoveredBrowser {
  readonly executable: string;
  readonly isHeadlessShell: boolean;
}

const isExecutable = (filePath: string): boolean => {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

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

interface PendingCdpCommand {
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ActiveBrowserSession {
  readonly profileDir: string;
  readonly ws: WebSocket;
  readonly sessionId: string;
  readonly sendCdp: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  readonly consoleLogs: BrowserConsoleLogEntry[];
  readonly networkErrors: BrowserNetworkErrorEntry[];
  readonly close: () => Promise<void>;
  lastUsedAt: number;
  closed: boolean;
}

const buildBrowserProcessRequest = (
  profileDir: string,
  browser: DiscoveredBrowser,
): TrustedLocalProcessRequest => {
  const args = [
    ...(browser.isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    `--user-data-dir=${profileDir}`,
  ];
  return {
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
        processCount: 32,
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
            normalizedRegion: { kind: "FileTree", path: profileDir },
          },
          access: "ReadWrite",
        },
      ],
      writableRegions: [],
    },
    executable: browser.executable,
    args,
    cwd: { mount: "profile", path: "." },
    timeoutMs: BROWSER_WALL_TIMEOUT_MS,
    ambientEnvironment: process.env,
  };
};

const waitForDevToolsActivePort = async (
  profileDir: string,
  timeoutMs: number,
): Promise<{ readonly port: number; readonly wsPath: string }> => {
  const portFile = join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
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

const launchBrowserSession = async (
  browser: DiscoveredBrowser,
): Promise<ActiveBrowserSession> => {
  const profileDir = mkdtempSync(join(tmpdir(), "arbor-browser-profile-"));
  const fiber = Effect.runFork(
    Effect.gen(function* () {
      const port = yield* TrustedLocalProcessPort;
      return yield* port.run(buildBrowserProcessRequest(profileDir, browser));
    }).pipe(Effect.provide(TrustedLocalProcessPortLive)),
  );

  const cleanupProcess = async (): Promise<void> => {
    await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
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
    );
  } catch (err) {
    await cleanupProcess();
    throw err;
  }

  const ws = new WebSocket(`ws://127.0.0.1:${endpoint.port}${endpoint.wsPath}`);
  let nextId = 1;
  const pending = new Map<number, PendingCdpCommand>();
  const consoleLogs: BrowserConsoleLogEntry[] = [];
  const networkErrors: BrowserNetworkErrorEntry[] = [];
  const requestUrlById = new Map<string, { url: string; method: string }>();
  let closed = false;

  const pushLog = (entry: BrowserConsoleLogEntry): void => {
    consoleLogs.push(entry);
    if (consoleLogs.length > MAX_CAPTURED_LOGS) consoleLogs.shift();
  };
  const pushNetErr = (entry: BrowserNetworkErrorEntry): void => {
    networkErrors.push(entry);
    if (networkErrors.length > MAX_CAPTURED_LOGS) networkErrors.shift();
  };

  const sendRaw = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolveCmd, rejectCmd) => {
      if (closed || ws.readyState !== ws.OPEN) {
        rejectCmd(new Error("Browser CDP WebSocket is closed"));
        return;
      }
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectCmd(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve: resolveCmd, reject: rejectCmd, timer });
      ws.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId !== undefined ? { sessionId } : {}),
        }),
      );
    });

  ws.on("message", (raw) => {
    let msg: {
      readonly id?: number;
      readonly method?: string;
      readonly params?: Record<string, unknown>;
      readonly result?: Record<string, unknown>;
      readonly error?: { readonly message?: string };
    };
    try {
      msg = JSON.parse(raw.toString("utf8")) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const h = pending.get(msg.id);
      if (h !== undefined) {
        pending.delete(msg.id);
        clearTimeout(h.timer);
        if (msg.error !== undefined) {
          h.reject(new Error(msg.error.message ?? "CDP command failed"));
        } else {
          h.resolve(msg.result ?? {});
        }
      }
      return;
    }
    const nowIso = new Date().toISOString();
    if (msg.method === "Runtime.consoleAPICalled" && msg.params !== undefined) {
      const args = Array.isArray(msg.params.args)
        ? (msg.params.args as ReadonlyArray<{
            readonly value?: unknown;
            readonly description?: string;
          }>)
        : [];
      const text = args
        .map((a) =>
          a.value !== undefined ? String(a.value) : (a.description ?? ""),
        )
        .join(" ")
        .slice(0, 1_000);
      pushLog({
        level: String(msg.params.type ?? "log"),
        text,
        timestamp: nowIso,
      });
    } else if (
      msg.method === "Runtime.exceptionThrown" &&
      msg.params !== undefined
    ) {
      const details = msg.params.exceptionDetails as
        | { readonly text?: string }
        | undefined;
      pushLog({
        level: "error",
        text: String(details?.text ?? "Uncaught exception").slice(0, 1_000),
        timestamp: nowIso,
      });
    } else if (
      msg.method === "Network.requestWillBeSent" &&
      msg.params !== undefined
    ) {
      const reqId = String(msg.params.requestId ?? "");
      const req = msg.params.request as
        | { readonly url?: string; readonly method?: string }
        | undefined;
      if (reqId.length > 0 && typeof req?.url === "string") {
        requestUrlById.set(reqId, {
          url: req.url,
          method: req.method ?? "GET",
        });
      }
    } else if (
      msg.method === "Network.loadingFailed" &&
      msg.params !== undefined
    ) {
      const reqId = String(msg.params.requestId ?? "");
      const info = requestUrlById.get(reqId);
      pushNetErr({
        url: info?.url ?? reqId,
        ...(info?.method !== undefined ? { method: info.method } : {}),
        errorText: String(msg.params.errorText ?? "Network request failed"),
        timestamp: nowIso,
      });
    } else if (
      msg.method === "Network.responseReceived" &&
      msg.params !== undefined
    ) {
      const resp = msg.params.response as
        | {
            readonly url?: string;
            readonly status?: number;
            readonly statusText?: string;
          }
        | undefined;
      if (typeof resp?.status === "number" && resp.status >= 400) {
        pushNetErr({
          url: resp.url ?? "",
          status: resp.status,
          errorText: resp.statusText || `HTTP ${resp.status}`,
          timestamp: nowIso,
        });
      }
    }
  });

  ws.once("close", () => {
    closed = true;
    for (const [id, h] of pending) {
      clearTimeout(h.timer);
      h.reject(new Error(`Browser CDP closed while awaiting ${id}`));
    }
    pending.clear();
  });

  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", rejectOpen);
  }).catch(async (err) => {
    ws.close();
    await cleanupProcess();
    throw err;
  });

  let sessionId = "";
  try {
    const target = await sendRaw("Target.createTarget", { url: "about:blank" });
    const targetId = String(target.targetId ?? "");
    const attached = await sendRaw("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    sessionId = String(attached.sessionId ?? "");
    await sendRaw("Page.enable", {}, sessionId);
    await sendRaw("Runtime.enable", {}, sessionId);
    await sendRaw("Network.enable", {}, sessionId);
    await sendRaw(
      "Emulation.setDeviceMetricsOverride",
      {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      },
      sessionId,
    );
  } catch (err) {
    ws.close();
    await cleanupProcess();
    throw err;
  }

  return {
    profileDir,
    ws,
    sessionId,
    sendCdp: (method, params, timeoutMs) =>
      sendRaw(method, params, sessionId, timeoutMs),
    consoleLogs,
    networkErrors,
    lastUsedAt: Date.now(),
    closed: false,
    close: async () => {
      if (!closed) {
        closed = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await cleanupProcess();
    },
  };
};

const DOM_CLICK_FN =
  'function(s){const e=this.querySelector(s);if(!e)return{found:false};e.scrollIntoView({block:"center"});e.click();return{found:true,tag:e.tagName};}';
const DOM_FILL_FN =
  'function(s,v){const e=this.querySelector(s);if(!e)return{found:false};e.focus();e.value=v;e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new Event("change",{bubbles:true}));return{found:true,value:e.value};}';
const DOM_SELECT_FN =
  'function(s,v){const e=this.querySelector(s);if(!e)return{found:false};e.value=v;e.dispatchEvent(new Event("change",{bubbles:true}));return{found:true,value:e.value};}';

export const makeHeadlessBrowserCdpDriver = (options?: {
  readonly validatePublicUrl?: (url: string) => Promise<boolean>;
}): BrowserInspectionDriver => {
  const sessions = new Map<string, ActiveBrowserSession>();

  const evictIdle = (): void => {
    const now = Date.now();
    for (const [wsId, sess] of sessions) {
      if (sess.closed || now - sess.lastUsedAt > BROWSER_IDLE_TIMEOUT_MS) {
        sessions.delete(wsId);
        void sess.close();
      }
    }
  };

  const getOrLaunch = async (
    workspaceId: string,
  ): Promise<ActiveBrowserSession> => {
    evictIdle();
    const existing = sessions.get(workspaceId);
    if (existing !== undefined && !existing.closed) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const browser = discoverHeadlessBrowserExecutable();
    if (browser === null) {
      throw new Error("Headless Chromium binary not found");
    }
    const launched = await launchBrowserSession(browser);
    sessions.set(workspaceId, launched);
    return launched;
  };

  const closeWorkspace = async (workspaceId: string): Promise<void> => {
    const existing = sessions.get(workspaceId);
    if (existing === undefined) return;
    sessions.delete(workspaceId);
    existing.closed = true;
    await existing.close();
  };

  const disposeAll = async (): Promise<void> => {
    const all = [...sessions.values()];
    sessions.clear();
    await Promise.all(all.map((s) => s.close()));
  };

  const callPageFunction = async (
    session: ActiveBrowserSession,
    functionDeclaration: string,
    args: ReadonlyArray<unknown>,
    timeoutMs: number,
  ): Promise<unknown> => {
    const docEval = await session.sendCdp(
      "Runtime.evaluate",
      { expression: "document", returnByValue: false },
      timeoutMs,
    );
    const objectId = (
      docEval.result as { readonly objectId?: string } | undefined
    )?.objectId;
    if (typeof objectId !== "string" || objectId.length === 0) {
      throw new Error("Unable to acquire page document handle");
    }
    try {
      const res = await session.sendCdp(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration,
          arguments: args.map((value) => ({ value })),
          returnByValue: true,
          awaitPromise: true,
        },
        timeoutMs,
      );
      if (res.exceptionDetails !== undefined) {
        const details = res.exceptionDetails as {
          readonly text?: string;
          readonly exception?: { readonly description?: string };
        };
        throw new Error(
          details.exception?.description ??
            details.text ??
            "Browser DOM action threw an exception",
        );
      }
      const remote = res.result as { readonly value?: unknown } | undefined;
      return remote?.value;
    } finally {
      await session
        .sendCdp("Runtime.releaseObject", { objectId }, 2_000)
        .catch(() => undefined);
    }
  };

  const evalJson = async (
    session: ActiveBrowserSession,
    expression: string,
    timeoutMs: number,
  ): Promise<unknown> => {
    const res = await session.sendCdp(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      timeoutMs,
    );
    if (res.exceptionDetails !== undefined) {
      const details = res.exceptionDetails as {
        readonly text?: string;
        readonly exception?: { readonly description?: string };
      };
      throw new Error(
        details.exception?.description ??
          details.text ??
          "JavaScript evaluation threw an exception",
      );
    }
    const remote = res.result as { readonly value?: unknown } | undefined;
    return remote?.value;
  };

  const executeAction = async (
    input: BrowserActionInput,
  ): Promise<BrowserActionDriverOutcome> => {
    if (input.action === "close") {
      await closeWorkspace(input.workspaceId);
      return { ok: true, closed: true };
    }

    let session: ActiveBrowserSession;
    try {
      session = await getOrLaunch(input.workspaceId);
    } catch (err) {
      return {
        ok: false,
        code: "browser/unavailable",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    try {
      if (input.action === "navigate") {
        const targetUrl = input.url ?? "";
        const navRes = await session.sendCdp(
          "Page.navigate",
          { url: targetUrl },
          input.timeoutMs,
        );
        if (
          typeof navRes.errorText === "string" &&
          navRes.errorText.length > 0
        ) {
          return {
            ok: false,
            code: "browser/navigation-failed",
            error: navRes.errorText,
          };
        }
        await new Promise((r) => setTimeout(r, 250));
        const meta = (await evalJson(
          session,
          "({ url: window.location.href, title: document.title })",
          input.timeoutMs,
        )) as { readonly url?: string; readonly title?: string } | undefined;
        const landedUrl = meta?.url ?? targetUrl;
        const redirectCheck = await validateBrowserTargetUrl(
          landedUrl,
          input.allowedPreviewPorts,
          options?.validatePublicUrl,
        );
        if (!redirectCheck.ok) {
          await session.sendCdp("Page.navigate", { url: "about:blank" }, 3_000);
          return {
            ok: false,
            code: "browser/redirect-blocked",
            error: `Redirect target blocked: ${redirectCheck.reason}`,
          };
        }
        return {
          ok: true,
          url: landedUrl,
          title: meta?.title ?? "",
        };
      }

      if (input.action === "screenshot") {
        const meta = (await evalJson(
          session,
          "({ url: window.location.href, title: document.title })",
          input.timeoutMs,
        )) as { readonly url?: string; readonly title?: string } | undefined;
        const shot = await session.sendCdp(
          "Page.captureScreenshot",
          {
            format: "png",
            ...(input.fullPage === true ? { captureBeyondViewport: true } : {}),
          },
          input.timeoutMs,
        );
        const pngBytes = Buffer.from(String(shot.data ?? ""), "base64");
        return {
          ok: true,
          url: meta?.url ?? "",
          title: meta?.title ?? "",
          screenshotPng: pngBytes,
        };
      }

      if (
        input.action === "click" ||
        input.action === "fill" ||
        input.action === "select"
      ) {
        const fn =
          input.action === "click"
            ? DOM_CLICK_FN
            : input.action === "fill"
              ? DOM_FILL_FN
              : DOM_SELECT_FN;
        const fnArgs =
          input.action === "click"
            ? [input.selector ?? ""]
            : [input.selector ?? "", input.value ?? ""];
        const res = await callPageFunction(
          session,
          fn,
          fnArgs,
          input.timeoutMs,
        );
        if ((res as { readonly found?: boolean })?.found !== true) {
          return {
            ok: false,
            code: "browser/element-not-found",
            error: `Selector not found: ${input.selector}`,
          };
        }
        return { ok: true, value: res };
      }

      if (input.action === "press") {
        const key = input.key ?? "Enter";
        await session.sendCdp(
          "Input.dispatchKeyEvent",
          { type: "keyDown", key },
          input.timeoutMs,
        );
        await session.sendCdp(
          "Input.dispatchKeyEvent",
          { type: "keyUp", key },
          input.timeoutMs,
        );
        return { ok: true, value: { pressed: key } };
      }

      if (input.action === "evaluate") {
        const value = await evalJson(
          session,
          input.expression ?? "null",
          input.timeoutMs,
        );
        return { ok: true, value };
      }

      if (input.action === "console_logs") {
        const snapshot = [...session.consoleLogs];
        if (input.clear === true) session.consoleLogs.length = 0;
        return { ok: true, logs: snapshot };
      }

      if (input.action === "network_errors") {
        const snapshot = [...session.networkErrors];
        if (input.clear === true) session.networkErrors.length = 0;
        return { ok: true, errors: snapshot };
      }

      return { ok: false, error: `Unsupported action: ${input.action}` };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  return {
    isAvailable: () => discoverHeadlessBrowserExecutable() !== null,
    executeAction,
    closeWorkspace,
    disposeAll,
  };
};
