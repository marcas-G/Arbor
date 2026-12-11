/**
 * W-00 — the consolidated view transport (single Query fetcher).
 *
 * Merges the prototype's two fetch layers (data/client.ts +
 * session/useSessionFetch.ts) into one module consumed by TanStack Query:
 * POST /views/:view with Bearer; unwrap the frozen QueryResult envelope
 * ({value, watermark, lag}); server Problem wins; network/non-JSON degrade
 * to a local `unavailable` Problem; category "unauthenticated" escalates to
 * the global session gate. TanStack Query is the ONLY server-state cache.
 */
import type {
  Problem,
  ViewRequestMap,
  ViewResponseMap,
} from "@arbor/api-contracts";
import {
  detectConfigurationRequiredReason,
  recordModelConfigStatus,
} from "./modelConfigurationEvents.js";

export type ViewOutcome<Res> =
  | { readonly ok: true; readonly dto: Res }
  | { readonly ok: false; readonly problem: Problem };

const localProblem = (code: string): Problem => ({
  code,
  category: "unavailable",
  message: code,
  correlationId: null,
  retryDisposition: "retryable",
  safeDetails: {},
});

const unauthenticatedProblem = (code: string): Problem => ({
  code,
  category: "unauthenticated",
  message: code,
  correlationId: null,
  retryDisposition: "non-retryable",
  safeDetails: {},
});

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

type ParsedJsonOutcome =
  | { readonly ok: true; readonly parsed: unknown }
  | { readonly ok: false; readonly problem: Problem };

type TransportScope = "project-resources" | "project-directory" | "view";

const SCOPE_PROBLEM_CODES: Readonly<
  Record<
    TransportScope,
    { readonly unauthenticated: string; readonly nonJson: string }
  >
> = {
  "project-resources": {
    unauthenticated: "project-resources/unauthenticated",
    nonJson: "project-resources/non-json-body",
  },
  "project-directory": {
    unauthenticated: "project-directory/unauthenticated",
    nonJson: "project-directory/non-json-body",
  },
  view: {
    unauthenticated: "view/unauthenticated",
    nonJson: "view/non-json-body",
  },
};

const parseJsonWithAuthEscalation = async (
  response: Response,
  scope: TransportScope,
  onUnauthenticated?: ((problem: Problem) => void) | undefined,
): Promise<ParsedJsonOutcome> => {
  const codes = SCOPE_PROBLEM_CODES[scope];
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    if (response.status === 401) {
      const problem = unauthenticatedProblem(codes.unauthenticated);
      onUnauthenticated?.(problem);
      return { ok: false, problem };
    }
    return { ok: false, problem: localProblem(codes.nonJson) };
  }

  if (typeof parsed === "object" && parsed !== null) {
    const record = parsed as Record<string, unknown>;
    const candidate =
      record.ok === false && isProblem(record.problem)
        ? record.problem
        : isProblem(parsed)
          ? parsed
          : null;
    if (candidate !== null) {
      if (candidate.category === "unauthenticated") {
        onUnauthenticated?.(candidate);
        return { ok: false, problem: candidate };
      }
      if (response.status === 401) {
        const problem: Problem = {
          ...candidate,
          category: "unauthenticated",
          retryDisposition: "non-retryable",
        };
        onUnauthenticated?.(problem);
        return { ok: false, problem };
      }
    }
  }

  if (response.status === 401) {
    const problem = unauthenticatedProblem(codes.unauthenticated);
    onUnauthenticated?.(problem);
    return { ok: false, problem };
  }

  return { ok: true, parsed };
};

/** Normalize a query-library rejection after transport validation. */
export const problemFromUnknown = (value: unknown): Problem =>
  isProblem(value) ? value : localProblem("view/unexpected-error");

export interface ViewFetchOptions {
  readonly token: string | null;
  readonly signal?: AbortSignal | undefined;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
}

export interface ProjectDirectoryEntry {
  readonly directoryPath?: string | null;
  readonly projectId: string;
  readonly name: string;
  readonly lifecycle: "Open" | "Closed";
  readonly rootWorkspaceId: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly lastActivityAt?: string | null;
  readonly activeWorkspaceCount?: number;
  readonly pendingAttentionCount?: number;
  readonly resourceSource:
    | {
        readonly _tag: "Profile";
        readonly resourceProfileRef: string;
        readonly version: string;
      }
    | { readonly _tag: "ConversationOnly" }
    | { readonly _tag: "LegacyUnknown" };
}

export interface ProjectResourceProfileEntry {
  readonly resourceProfileRef: string;
  readonly version: string;
  readonly displayName: string;
  readonly available: boolean;
}

export interface ProjectResourceCatalog {
  readonly profiles: ReadonlyArray<ProjectResourceProfileEntry>;
  readonly conversationOnlySupported?: boolean;
  readonly directorySelectionSupported?: boolean;
}

/** Authenticated host bootstrap catalog (P12 `10` §9). Keep only the frozen
 * public fields; a server or intermediary extra field such as a filesystem
 * path is never copied into Web state. No token is valid for the local
 * single-user loopback daemon; configured authenticators enforce auth. */
export const fetchProjectResources = async (
  options: ViewFetchOptions,
): Promise<ViewOutcome<ProjectResourceCatalog>> => {
  let response: Response;
  try {
    response = await fetch("/project-resources", {
      ...(options.token === null
        ? {}
        : { headers: { Authorization: `Bearer ${options.token}` } }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;
    return {
      ok: false,
      problem: localProblem("project-resources/fetch-failed"),
    };
  }
  const parsedOutcome = await parseJsonWithAuthEscalation(
    response,
    "project-resources",
    options.onUnauthenticated,
  );
  if (!parsedOutcome.ok) {
    return parsedOutcome;
  }
  const parsed = parsedOutcome.parsed;
  if (typeof parsed !== "object" || parsed === null) {
    return {
      ok: false,
      problem: localProblem("project-resources/invalid-response"),
    };
  }
  const envelope = parsed as Record<string, unknown>;
  const configReason = detectConfigurationRequiredReason(
    response.status,
    envelope,
  );
  if (configReason !== null) {
    recordModelConfigStatus("unconfigured", configReason);
    return {
      ok: false,
      problem: localProblem(configReason),
    };
  }
  const body = envelope.body;
  if (envelope.ok !== true || typeof body !== "object" || body === null) {
    return {
      ok: false,
      problem: isProblem(envelope.problem)
        ? envelope.problem
        : localProblem("project-resources/unavailable"),
    };
  }
  const dto = body as Record<string, unknown>;
  if (!Array.isArray(dto.profiles)) {
    return {
      ok: false,
      problem: localProblem("project-resources/invalid-response"),
    };
  }
  const profiles: ProjectResourceProfileEntry[] = [];
  for (const candidate of dto.profiles) {
    if (typeof candidate !== "object" || candidate === null) {
      return {
        ok: false,
        problem: localProblem("project-resources/invalid-response"),
      };
    }
    const profile = candidate as Record<string, unknown>;
    if (
      typeof profile.resourceProfileRef !== "string" ||
      typeof profile.version !== "string" ||
      typeof profile.displayName !== "string" ||
      typeof profile.available !== "boolean"
    ) {
      return {
        ok: false,
        problem: localProblem("project-resources/invalid-response"),
      };
    }
    profiles.push({
      resourceProfileRef: profile.resourceProfileRef,
      version: profile.version,
      displayName: profile.displayName,
      available: profile.available,
    });
  }
  return {
    ok: true,
    dto: {
      profiles,
      ...(typeof dto.conversationOnlySupported === "boolean"
        ? { conversationOnlySupported: dto.conversationOnlySupported }
        : {}),
      ...(dto.directorySelectionSupported === true
        ? { directorySelectionSupported: true }
        : {}),
    },
  };
};

export const fetchProjectDirectory = async (
  options: ViewFetchOptions,
): Promise<
  ViewOutcome<{ readonly projects: ReadonlyArray<ProjectDirectoryEntry> }>
> => {
  if (options.token === null)
    return {
      ok: false,
      problem: localProblem("project-directory/no-session-token"),
    };
  let response: Response;
  try {
    response = await fetch("/projects", {
      headers: { Authorization: `Bearer ${options.token}` },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;
    return {
      ok: false,
      problem: localProblem("project-directory/fetch-failed"),
    };
  }
  const parsedOutcome = await parseJsonWithAuthEscalation(
    response,
    "project-directory",
    options.onUnauthenticated,
  );
  if (!parsedOutcome.ok) {
    return parsedOutcome;
  }
  const parsed = parsedOutcome.parsed;
  const configReason = detectConfigurationRequiredReason(
    response.status,
    parsed,
  );
  if (configReason !== null) {
    recordModelConfigStatus("unconfigured", configReason);
    return { ok: false, problem: localProblem(configReason) };
  }
  if (typeof parsed === "object" && parsed !== null) {
    const record = parsed as Record<string, unknown>;
    if (
      record.ok === true &&
      typeof record.body === "object" &&
      record.body !== null
    )
      return {
        ok: true,
        dto: record.body as {
          readonly projects: ReadonlyArray<ProjectDirectoryEntry>;
        },
      };
    if (record.ok === false && isProblem(record.problem))
      return { ok: false, problem: record.problem };
  }
  return { ok: false, problem: localProblem("project-directory/fetch-failed") };
};

export const fetchView = async <View extends keyof ViewRequestMap & string>(
  view: View,
  request: ViewRequestMap[View],
  options: ViewFetchOptions,
): Promise<ViewOutcome<ViewResponseMap[View]>> => {
  if (options.token === null) {
    return { ok: false, problem: localProblem("view/no-session-token") };
  }
  let response: Response;
  try {
    response = await fetch(`/views/${view}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${options.token}`,
      },
      body: JSON.stringify(request),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, problem: localProblem("view/fetch-failed") };
  }
  const parsedOutcome = await parseJsonWithAuthEscalation(
    response,
    "view",
    options.onUnauthenticated,
  );
  if (!parsedOutcome.ok) {
    return parsedOutcome;
  }
  const parsed = parsedOutcome.parsed;
  if (typeof parsed === "object" && parsed !== null) {
    const configReason = detectConfigurationRequiredReason(
      response.status,
      parsed,
    );
    if (configReason !== null) {
      recordModelConfigStatus("unconfigured", configReason);
      return { ok: false, problem: localProblem(configReason) };
    }
    const record = parsed as Record<string, unknown>;
    if (record.ok === true && "body" in record) {
      const body = record.body;
      const dto =
        typeof body === "object" &&
        body !== null &&
        "value" in body &&
        typeof (body as Record<string, unknown>).watermark === "number"
          ? (body as { readonly value: unknown }).value
          : body;
      return { ok: true, dto: dto as ViewResponseMap[View] };
    }
    if (record.ok === false && isProblem(record.problem)) {
      return { ok: false, problem: record.problem };
    }
  }
  return { ok: false, problem: localProblem("view/unexpected-body") };
};

/** The canonical query key root for all view queries. */
export const viewQueryKey = <View extends keyof ViewRequestMap & string>(
  view: View,
  request: ViewRequestMap[View],
): readonly [string, View, ViewRequestMap[View]] => ["view", view, request];
