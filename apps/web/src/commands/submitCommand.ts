/**
 * P13 `05` §3 submission face: every human-actionable form POSTs its envelope
 * to `/commands`. The transport result envelope ({ok,status,body|problem}) is
 * mirrored here. Fetch failure / non-JSON / unexpected body degrade to a local
 * `transport/unavailable` Problem (category `unavailable`, retryable — retry
 * MUST reuse the same commandId, owned by the form state, not this module).
 */
import type { Problem } from "@arbor/api-contracts";
import {
  detectConfigurationRequiredReason,
  recordModelConfigStatus,
} from "../api/modelConfigurationEvents.js";
import { enMessages } from "../i18n/locales/en/index.js";
import { zhCNMessages } from "../i18n/locales/zh-CN/index.js";
import type { ExternalCommandEnvelope } from "./envelope.js";

export interface CommandReceiptView {
  readonly commandId: string;
  readonly resolution: "Committed" | "TerminalRejected";
  readonly result?: unknown;
  readonly rejection?: string;
}

export type TransportResponse<A> =
  | { readonly ok: true; readonly status: number; readonly body: A }
  | { readonly ok: false; readonly status: number; readonly problem: Problem };

const activeUnavailableMessage = (): string =>
  typeof document !== "undefined" && document.documentElement.lang === "en"
    ? enMessages.problems.unavailableMessage
    : zhCNMessages.problems.unavailableMessage;

const activeUnauthenticatedMessage = (): string =>
  typeof document !== "undefined" && document.documentElement.lang === "en"
    ? enMessages.problems.unauthenticated.description
    : zhCNMessages.problems.unauthenticated.description;

const unavailableProblem = (detail: string): Problem => ({
  code: "transport/unavailable",
  category: "unavailable",
  message: activeUnavailableMessage(),
  correlationId: null,
  retryDisposition: "retryable",
  safeDetails: { detail },
});

const unauthenticatedProblem = (detail: string): Problem => ({
  code: "auth/unauthenticated",
  category: "unauthenticated",
  message: activeUnauthenticatedMessage(),
  correlationId: null,
  retryDisposition: "non-retryable",
  safeDetails: { detail },
});

const isReceipt = (value: unknown): value is CommandReceiptView => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.commandId === "string" &&
    (record.resolution === "Committed" ||
      record.resolution === "TerminalRejected")
  );
};

const isProblem = (value: unknown): value is Problem => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.code === "string" &&
    typeof record.category === "string" &&
    typeof record.message === "string" &&
    (record.retryDisposition === "retryable" ||
      record.retryDisposition === "non-retryable") &&
    typeof record.safeDetails === "object" &&
    record.safeDetails !== null
  );
};

export async function submitCommand(
  envelope: ExternalCommandEnvelope,
  token?: string | undefined,
  onUnauthenticated?: ((problem: Problem) => void) | undefined,
): Promise<TransportResponse<CommandReceiptView>> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token !== undefined) {
    headers.Authorization = `Bearer ${token}`;
  }
  let response: Response;
  try {
    response = await fetch("/commands", {
      method: "POST",
      headers,
      body: JSON.stringify(envelope),
    });
  } catch {
    return {
      ok: false,
      status: 0,
      problem: unavailableProblem("fetch failed"),
    };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    if (response.status === 401) {
      const problem = unauthenticatedProblem("non-JSON response body");
      onUnauthenticated?.(problem);
      return {
        ok: false,
        status: response.status,
        problem,
      };
    }
    return {
      ok: false,
      status: response.status,
      problem: unavailableProblem("non-JSON response body"),
    };
  }
  if (typeof parsed === "object" && parsed !== null) {
    const configReason = detectConfigurationRequiredReason(
      response.status,
      parsed,
    );
    if (configReason !== null) {
      recordModelConfigStatus("unconfigured", configReason);
      return {
        ok: false,
        status: response.status,
        problem: {
          code: configReason,
          category:
            configReason === "local-configuration-required"
              ? "forbidden"
              : "unavailable",
          message: configReason,
          correlationId: null,
          retryDisposition: "non-retryable",
          safeDetails: {},
        },
      };
    }
    const record = parsed as Record<string, unknown>;
    if (record.ok === true && isReceipt(record.body)) {
      return { ok: true, status: response.status, body: record.body };
    }
    if (record.ok === false && isProblem(record.problem)) {
      if (
        record.problem.category === "unauthenticated" ||
        response.status === 401
      ) {
        const problem: Problem =
          record.problem.category === "unauthenticated"
            ? record.problem
            : {
                ...record.problem,
                category: "unauthenticated",
                retryDisposition: "non-retryable",
              };
        onUnauthenticated?.(problem);
        return {
          ok: false,
          status: response.status,
          problem,
        };
      }
      return {
        ok: false,
        status: response.status,
        problem: record.problem,
      };
    }
  }
  if (response.status === 401) {
    const problem = unauthenticatedProblem("unexpected response body");
    onUnauthenticated?.(problem);
    return {
      ok: false,
      status: response.status,
      problem,
    };
  }
  return {
    ok: false,
    status: response.status,
    problem: unavailableProblem("unexpected response body"),
  };
}
