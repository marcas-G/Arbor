import {
  type BrowserActionDriverOutcome,
  type BrowserActionInput,
  type BrowserInspectionDriver,
  validateBrowserTargetUrl,
} from "@arbor/tool-runtime";
import {
  type ActiveBrowserSession,
  type HeadlessBrowserCdpDriverOptions,
  launchBrowserSession,
  validateCdpInterceptedRequestUrl,
} from "./headless-browser-cdp-session.js";
import {
  type BrowserProcessExecutionMode,
  type BrowserSandboxBrokerRegistry,
  type DiscoveredBrowser,
  discoverHeadlessBrowserExecutable,
} from "./headless-browser-launch.js";

export {
  type BrowserProcessExecutionMode,
  type BrowserSandboxBrokerRegistry,
  type DiscoveredBrowser,
  discoverHeadlessBrowserExecutable,
  type HeadlessBrowserCdpDriverOptions,
  validateCdpInterceptedRequestUrl,
};

const BROWSER_IDLE_TIMEOUT_MS = 5 * 60_000;

const DOM_CLICK_FN =
  'function(s){const e=this.querySelector(s);if(!e)return{found:false};e.scrollIntoView({block:"center"});e.click();return{found:true,tag:e.tagName};}';
const DOM_FILL_FN =
  'function(s,v){const e=this.querySelector(s);if(!e)return{found:false};e.focus();e.value=v;e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new Event("change",{bubbles:true}));return{found:true,value:e.value};}';
const DOM_SELECT_FN =
  'function(s,v){const e=this.querySelector(s);if(!e)return{found:false};e.value=v;e.dispatchEvent(new Event("change",{bubbles:true}));return{found:true,value:e.value};}';

export const makeHeadlessBrowserCdpDriver = (
  options?: HeadlessBrowserCdpDriverOptions,
): BrowserInspectionDriver => {
  const sessions = new Map<string, ActiveBrowserSession>();
  const inFlight = new Map<string, Promise<ActiveBrowserSession>>();
  const generationByWorkspace = new Map<string, number>();

  const bumpGeneration = (workspaceId: string): number => {
    const next = (generationByWorkspace.get(workspaceId) ?? 0) + 1;
    generationByWorkspace.set(workspaceId, next);
    return next;
  };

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
    allowedPreviewPorts: ReadonlySet<number>,
  ): Promise<ActiveBrowserSession> => {
    evictIdle();
    const existing = sessions.get(workspaceId);
    if (existing !== undefined && !existing.closed) {
      existing.lastUsedAt = Date.now();
      existing.setAllowedPreviewPorts(allowedPreviewPorts);
      return existing;
    }

    const pendingLaunch = inFlight.get(workspaceId);
    if (pendingLaunch !== undefined) {
      const joined = await pendingLaunch;
      joined.lastUsedAt = Date.now();
      joined.setAllowedPreviewPorts(allowedPreviewPorts);
      return joined;
    }

    const browser = discoverHeadlessBrowserExecutable();
    if (browser === null) {
      throw new Error("Headless Chromium binary not found");
    }

    const startGen = generationByWorkspace.get(workspaceId) ?? 0;
    const launchPromise = launchBrowserSession(
      workspaceId,
      browser,
      allowedPreviewPorts,
      options,
    ).then(async (launched) => {
      if ((generationByWorkspace.get(workspaceId) ?? 0) !== startGen) {
        launched.closed = true;
        await launched.close();
        throw new Error("Browser session was closed during launch");
      }
      sessions.set(workspaceId, launched);
      return launched;
    });
    inFlight.set(workspaceId, launchPromise);
    try {
      return await launchPromise;
    } finally {
      if (inFlight.get(workspaceId) === launchPromise) {
        inFlight.delete(workspaceId);
      }
    }
  };

  const closeWorkspace = async (workspaceId: string): Promise<void> => {
    bumpGeneration(workspaceId);
    const existing = sessions.get(workspaceId);
    if (existing !== undefined) {
      sessions.delete(workspaceId);
      existing.closed = true;
      await existing.close();
    }
    const pendingLaunch = inFlight.get(workspaceId);
    if (pendingLaunch !== undefined) {
      inFlight.delete(workspaceId);
      await pendingLaunch.then((sess) => sess.close()).catch(() => undefined);
    }
  };

  const disposeAll = async (): Promise<void> => {
    const keys = new Set<string>([...sessions.keys(), ...inFlight.keys()]);
    for (const wsId of keys) bumpGeneration(wsId);
    const active = [...sessions.values()];
    const launching = [...inFlight.values()];
    sessions.clear();
    inFlight.clear();
    await Promise.all([
      ...active.map((s) => s.close()),
      ...launching.map((p) => p.then((s) => s.close()).catch(() => undefined)),
    ]);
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
      session = await getOrLaunch(input.workspaceId, input.allowedPreviewPorts);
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
        session.resetBlockedDocumentReason();
        const navRes = await session.sendCdp(
          "Page.navigate",
          { url: targetUrl },
          input.timeoutMs,
        );
        const preBlockedReason = session.consumeBlockedDocumentReason();
        if (preBlockedReason !== null) {
          await session
            .sendCdp("Page.navigate", { url: "about:blank" }, 3_000)
            .catch(() => undefined);
          return {
            ok: false,
            code: "browser/redirect-blocked",
            error: `Navigation/redirect blocked before request: ${preBlockedReason}`,
          };
        }
        if (
          typeof navRes.errorText === "string" &&
          navRes.errorText.length > 0
        ) {
          return {
            ok: false,
            code:
              navRes.errorText === "net::ERR_BLOCKED_BY_CLIENT"
                ? "browser/redirect-blocked"
                : "browser/navigation-failed",
            error: navRes.errorText,
          };
        }
        await new Promise((r) => setTimeout(r, 250));
        const lateBlockedReason = session.consumeBlockedDocumentReason();
        if (lateBlockedReason !== null) {
          await session
            .sendCdp("Page.navigate", { url: "about:blank" }, 3_000)
            .catch(() => undefined);
          return {
            ok: false,
            code: "browser/redirect-blocked",
            error: `Navigation/redirect blocked before request: ${lateBlockedReason}`,
          };
        }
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
          await session
            .sendCdp("Page.navigate", { url: "about:blank" }, 3_000)
            .catch(() => undefined);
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
