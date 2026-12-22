import { Effect } from "effect";
import { validateBrowserNavigationUrl } from "../browser-automation.js";
import { boundedJsonObservation } from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";

export type BrowserToolAction =
  | "navigate"
  | "screenshot"
  | "click"
  | "fill"
  | "select"
  | "press"
  | "evaluate"
  | "console_logs"
  | "network_errors"
  | "close";

export interface BrowserConsoleLogEntry {
  readonly level: string;
  readonly text: string;
  readonly timestamp: string;
}

export interface BrowserNetworkErrorEntry {
  readonly url: string;
  readonly method?: string;
  readonly status?: number;
  readonly errorText: string;
  readonly timestamp: string;
}

export interface BrowserActionInput {
  readonly workspaceId: string;
  readonly action: BrowserToolAction;
  readonly url?: string;
  readonly selector?: string;
  readonly value?: string;
  readonly key?: string;
  readonly expression?: string;
  readonly fullPage?: boolean;
  readonly clear?: boolean;
  readonly timeoutMs: number;
  readonly allowedPreviewPorts: ReadonlySet<number>;
}

export interface BrowserActionDriverResult {
  readonly ok: true;
  readonly url?: string;
  readonly title?: string;
  readonly statusCode?: number | null;
  readonly screenshotPng?: Uint8Array;
  readonly value?: unknown;
  readonly logs?: ReadonlyArray<BrowserConsoleLogEntry>;
  readonly errors?: ReadonlyArray<BrowserNetworkErrorEntry>;
  readonly closed?: boolean;
}

export interface BrowserActionDriverFailure {
  readonly ok: false;
  readonly error: string;
  readonly code?: string;
}

export type BrowserActionDriverOutcome =
  | BrowserActionDriverResult
  | BrowserActionDriverFailure;

export interface BrowserInspectionDriver {
  readonly isAvailable: () => boolean;
  readonly executeAction: (
    input: BrowserActionInput,
  ) => Promise<BrowserActionDriverOutcome>;
  readonly closeWorkspace?: (workspaceId: string) => Promise<void>;
  readonly disposeAll?: () => Promise<void>;
}

export interface BrowserToolExecutorOptions {
  readonly driver?: BrowserInspectionDriver;
  readonly isEnabled?: () => boolean;
  readonly resolveAllowedPreviewPorts?: (
    workspaceId: string,
  ) => ReadonlySet<number>;
  readonly validatePublicUrl?: (url: string) => Promise<boolean>;
  readonly authorizeDomain?: (input: {
    readonly projectId: string;
    readonly workspaceId: string;
    readonly executionId: string;
    readonly url: URL;
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string }
  >;
  readonly putScreenshotBlob?: (input: {
    readonly workspaceId: string;
    readonly bytes: Uint8Array;
    readonly mimeType: "image/png";
  }) => Promise<string>;
}

const VALID_BROWSER_ACTIONS: ReadonlySet<BrowserToolAction> = new Set([
  "navigate",
  "screenshot",
  "click",
  "fill",
  "select",
  "press",
  "evaluate",
  "console_logs",
  "network_errors",
  "close",
]);

const MAX_EXPRESSION_CHARS = 4_000;
const MAX_EVAL_VALUE_CHARS = 16_000;
const DEFAULT_TIMEOUT_MS = 15_000;

const expectedFailureJson = (
  payload: Record<string, unknown>,
): ToolExecutionResult => {
  const rawText = JSON.stringify(payload);
  return {
    settlement: { _tag: "ExpectedFailure" },
    observation: boundedJsonObservation(
      () => ({ value: payload, truncated: false }),
      { fullRawText: rawText },
    ),
    resultRef: null,
  };
};

const succeedJson = (payload: Record<string, unknown>): ToolExecutionResult => {
  const rawText = JSON.stringify(payload);
  return {
    settlement: { _tag: "Success" },
    observation: boundedJsonObservation(
      () => ({ value: payload, truncated: false }),
      { fullRawText: rawText },
    ),
    resultRef: null,
  };
};

const isLoopbackHostname = (hostname: string): boolean => {
  const lower = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower.startsWith("127.")
  );
};

export const validateBrowserTargetUrl = async (
  rawUrl: string,
  allowedPreviewPorts: ReadonlySet<number>,
  validatePublicUrl?: (url: string) => Promise<boolean>,
): Promise<
  | { readonly ok: true; readonly normalizedUrl: string }
  | { readonly ok: false; readonly reason: string }
> => {
  const staticCheck = validateBrowserNavigationUrl(rawUrl.trim(), {
    allowLoopback: true,
  });
  if (!staticCheck.ok) {
    return { ok: false, reason: staticCheck.reason };
  }
  const parsed = staticCheck.url;

  if (isLoopbackHostname(parsed.hostname)) {
    const port =
      parsed.port.length > 0
        ? Number.parseInt(parsed.port, 10)
        : parsed.protocol === "https:"
          ? 443
          : 80;
    if (!allowedPreviewPorts.has(port)) {
      return {
        ok: false,
        reason: `Loopback port ${port} is not an active Dev Preview port registered for this workspace`,
      };
    }
    return { ok: true, normalizedUrl: parsed.toString() };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: "External browser navigation requires https://",
    };
  }
  if (validatePublicUrl !== undefined) {
    const safe = await validatePublicUrl(parsed.toString()).catch(() => false);
    if (!safe) {
      return {
        ok: false,
        reason: "Target URL blocked by SSRF/private-network policy",
      };
    }
  }
  return { ok: true, normalizedUrl: parsed.toString() };
};

const boundEvalValue = (value: unknown): unknown => {
  if (value === undefined || value === null) return null;
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length <= MAX_EVAL_VALUE_CHARS) return value;
    return `${serialized.slice(0, MAX_EVAL_VALUE_CHARS)}...(truncated)`;
  } catch {
    return String(value).slice(0, MAX_EVAL_VALUE_CHARS);
  }
};

export const makeBrowserExecutor = (
  options?: BrowserToolExecutorOptions,
): ToolExecutor => ({
  name: "browser",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, context }) =>
    Effect.promise(async (): Promise<ToolExecutionResult> => {
      if (options?.isEnabled !== undefined && !options.isEnabled()) {
        return expectedFailureJson({
          ok: false,
          code: "browser/disabled",
          error:
            "Sandboxed browser inspection is disabled in the current process execution mode.",
        });
      }
      if (options?.driver === undefined || !options.driver.isAvailable()) {
        return expectedFailureJson({
          ok: false,
          code: "browser/unavailable",
          error:
            "Headless Chromium runtime is not installed or unavailable on this host.",
        });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(intent.argumentsJson);
      } catch {
        return expectedFailureJson({
          ok: false,
          error: "browser arguments are not valid JSON",
        });
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return expectedFailureJson({
          ok: false,
          error: "browser arguments must be a JSON object",
        });
      }
      const obj = parsed as Record<string, unknown>;
      const rawAction = typeof obj.action === "string" ? obj.action : "";
      if (!VALID_BROWSER_ACTIONS.has(rawAction as BrowserToolAction)) {
        return expectedFailureJson({
          ok: false,
          error: `action must be one of: ${[...VALID_BROWSER_ACTIONS].join(", ")}`,
        });
      }
      const action = rawAction as BrowserToolAction;
      const timeoutMs =
        typeof obj.timeoutMs === "number" &&
        Number.isInteger(obj.timeoutMs) &&
        obj.timeoutMs >= 500 &&
        obj.timeoutMs <= 30_000
          ? obj.timeoutMs
          : DEFAULT_TIMEOUT_MS;

      const workspaceId = String(context.workspaceId);
      const allowedPreviewPorts =
        options.resolveAllowedPreviewPorts?.(workspaceId) ?? new Set<number>();

      let validatedUrl: string | undefined;
      if (action === "navigate") {
        if (typeof obj.url !== "string" || obj.url.trim().length === 0) {
          return expectedFailureJson({
            ok: false,
            error: "action 'navigate' requires a non-empty url",
          });
        }
        const urlCheck = await validateBrowserTargetUrl(
          obj.url,
          allowedPreviewPorts,
          options.validatePublicUrl,
        );
        if (!urlCheck.ok) {
          return expectedFailureJson({
            ok: false,
            code: "browser/url-blocked",
            error: urlCheck.reason,
          });
        }
        const parsedTarget = new URL(urlCheck.normalizedUrl);
        if (
          !isLoopbackHostname(parsedTarget.hostname) &&
          options.authorizeDomain !== undefined
        ) {
          const decision = await options
            .authorizeDomain({
              projectId: String(context.projectId),
              workspaceId,
              executionId: String(context.executionId),
              url: parsedTarget,
              signal: AbortSignal.timeout(timeoutMs),
            })
            .catch(() => ({
              allowed: false as const,
              reason: "sandbox/network-denied",
            }));
          if (!decision.allowed) {
            return expectedFailureJson({
              ok: false,
              code: "browser/url-blocked",
              error: decision.reason,
            });
          }
        }
        validatedUrl = urlCheck.normalizedUrl;
      }

      if (
        (action === "click" || action === "fill" || action === "select") &&
        (typeof obj.selector !== "string" || obj.selector.trim().length === 0)
      ) {
        return expectedFailureJson({
          ok: false,
          error: `action '${action}' requires a non-empty CSS selector`,
        });
      }
      if (
        (action === "fill" || action === "select") &&
        typeof obj.value !== "string"
      ) {
        return expectedFailureJson({
          ok: false,
          error: `action '${action}' requires a string value`,
        });
      }
      if (
        action === "press" &&
        (typeof obj.key !== "string" || obj.key.trim().length === 0)
      ) {
        return expectedFailureJson({
          ok: false,
          error: "action 'press' requires a non-empty key",
        });
      }
      if (action === "evaluate") {
        if (
          typeof obj.expression !== "string" ||
          obj.expression.trim().length === 0 ||
          obj.expression.length > MAX_EXPRESSION_CHARS
        ) {
          return expectedFailureJson({
            ok: false,
            error: `action 'evaluate' requires an expression (1..${MAX_EXPRESSION_CHARS} chars)`,
          });
        }
      }

      const driverOutcome = await options.driver
        .executeAction({
          workspaceId,
          action,
          ...(validatedUrl !== undefined ? { url: validatedUrl } : {}),
          ...(typeof obj.selector === "string"
            ? { selector: obj.selector.trim() }
            : {}),
          ...(typeof obj.value === "string" ? { value: obj.value } : {}),
          ...(typeof obj.key === "string" ? { key: obj.key.trim() } : {}),
          ...(typeof obj.expression === "string"
            ? { expression: obj.expression }
            : {}),
          ...(typeof obj.fullPage === "boolean"
            ? { fullPage: obj.fullPage }
            : {}),
          ...(typeof obj.clear === "boolean" ? { clear: obj.clear } : {}),
          timeoutMs,
          allowedPreviewPorts,
        })
        .catch(
          (err: unknown): BrowserActionDriverFailure => ({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );

      if (!driverOutcome.ok) {
        return expectedFailureJson({
          ok: false,
          action,
          ...(driverOutcome.code !== undefined
            ? { code: driverOutcome.code }
            : {}),
          error: driverOutcome.error,
        });
      }

      if (
        action === "screenshot" &&
        driverOutcome.screenshotPng !== undefined
      ) {
        let blobRef: string | undefined;
        if (options.putScreenshotBlob !== undefined) {
          blobRef = await options.putScreenshotBlob({
            workspaceId,
            bytes: driverOutcome.screenshotPng,
            mimeType: "image/png",
          });
        }
        return succeedJson({
          action,
          ok: true,
          ...(driverOutcome.url !== undefined
            ? { url: driverOutcome.url }
            : {}),
          ...(driverOutcome.title !== undefined
            ? { title: driverOutcome.title }
            : {}),
          ...(blobRef !== undefined ? { blobRef } : {}),
          mimeType: "image/png",
          byteSize: driverOutcome.screenshotPng.byteLength,
        });
      }

      return succeedJson({
        action,
        ok: true,
        ...(driverOutcome.url !== undefined ? { url: driverOutcome.url } : {}),
        ...(driverOutcome.title !== undefined
          ? { title: driverOutcome.title }
          : {}),
        ...(driverOutcome.statusCode !== undefined
          ? { statusCode: driverOutcome.statusCode }
          : {}),
        ...(driverOutcome.value !== undefined
          ? { value: boundEvalValue(driverOutcome.value) }
          : {}),
        ...(driverOutcome.logs !== undefined
          ? { logs: driverOutcome.logs }
          : {}),
        ...(driverOutcome.errors !== undefined
          ? { errors: driverOutcome.errors }
          : {}),
        ...(driverOutcome.closed !== undefined
          ? { closed: driverOutcome.closed }
          : {}),
      });
    }),
});

export const browserExecutor: ToolExecutor = makeBrowserExecutor();
