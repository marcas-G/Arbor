import {
  type WebSearchError,
  WebSearchPort,
  type WebSearchPortService,
  type WebSearchProviderKind,
} from "@arbor/ports";
import { Effect } from "effect";
import { boundedJsonObservation, truncateHeadTail } from "../runtime/errors.js";
import { bounded, type ToolExecutor } from "../runtime.js";
import {
  type NetworkRequestResponse,
  validatePublicHttpUrl,
} from "./network-safety.js";

const isWebSearchError = (value: unknown): value is WebSearchError =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  (value._tag === "WebSearchRequestFailed" ||
    value._tag === "WebSearchResponseInvalid") &&
  "reason" in value &&
  typeof value.reason === "string";

const errorReason = (value: unknown): string =>
  value instanceof Error ? value.message : "invalid response";

export interface WebSearchPortConfig {
  readonly providerKind: WebSearchProviderKind;
  readonly endpoint: string;
  readonly apiKey: string;
  readonly request?: (input: {
    readonly url: URL;
    readonly method: "GET" | "POST";
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
  }) => Promise<NetworkRequestResponse>;
}

const MAX_WEBSEARCH_BYTES = 512 * 1024;

const parseResponse = async (
  response: NetworkRequestResponse,
): Promise<ReadonlyArray<{ title: string; url: string; snippet: string }>> => {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for await (const chunk of response.body) {
    const bytes = chunk instanceof Uint8Array ? chunk : Uint8Array.from(chunk);
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_WEBSEARCH_BYTES) {
      throw {
        _tag: "WebSearchResponseInvalid",
        reason: "response exceeded 512 KiB limit",
      };
    }
    chunks.push(bytes);
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const body = new TextDecoder("utf-8", { fatal: true }).decode(merged);
  const parsed = JSON.parse(body) as Record<string, unknown>;
  const rawResults =
    (parsed.results as ReadonlyArray<Record<string, unknown>> | undefined) ??
    (
      parsed.web as
        | { results?: ReadonlyArray<Record<string, unknown>> }
        | undefined
    )?.results ??
    [];
  return rawResults.flatMap((item) => {
    const url = typeof item.url === "string" ? item.url : undefined;
    const title = typeof item.title === "string" ? item.title : undefined;
    const snippet =
      typeof item.snippet === "string"
        ? item.snippet
        : typeof item.description === "string"
          ? item.description
          : typeof item.content === "string"
            ? item.content
            : "";
    return url !== undefined && title !== undefined
      ? [{ title, url, snippet }]
      : [];
  });
};

export const makeWebSearchPort = (
  config: WebSearchPortConfig,
): WebSearchPortService => ({
  search: (input) =>
    Effect.tryPromise({
      try: async () => {
        const endpoint = validatePublicHttpUrl(config.endpoint);
        if (endpoint === undefined || endpoint.protocol !== "https:")
          throw { _tag: "WebSearchRequestFailed", reason: "endpoint denied" };
        const apiKey = config.apiKey.trim();
        if (apiKey.length === 0 || /[\r\n\0]/u.test(apiKey))
          throw { _tag: "WebSearchRequestFailed", reason: "invalid api key" };
        const headers: Record<string, string> = {
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          ...(config.providerKind === "brave"
            ? { "X-Subscription-Token": apiKey }
            : {}),
        };
        const method = config.providerKind === "brave" ? "GET" : "POST";
        const url = new URL(endpoint.href);
        if (config.providerKind === "brave") {
          url.pathname = "/res/v1/web/search";
          url.searchParams.set("q", input.query);
          url.searchParams.set("count", String(input.maxResults));
        }
        const requestBody =
          method === "POST"
            ? JSON.stringify({
                query: input.query,
                max_results: input.maxResults,
              })
            : undefined;
        const response: NetworkRequestResponse = config.request
          ? await config.request({
              url,
              method,
              headers,
              ...(requestBody === undefined ? {} : { body: requestBody }),
            })
          : await (async (): Promise<NetworkRequestResponse> => {
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), 30_000);
              const onAbort = () => controller.abort();
              input.signal?.addEventListener("abort", onAbort, { once: true });
              try {
                const fetched = await fetch(url, {
                  method,
                  headers,
                  ...(requestBody === undefined ? {} : { body: requestBody }),
                  redirect: "error",
                  signal: controller.signal,
                });
                if (fetched.status < 200 || fetched.status >= 300) {
                  await fetched.body?.cancel().catch(() => undefined);
                  throw {
                    _tag: "WebSearchRequestFailed",
                    reason: "provider rejected request",
                  };
                }
                const declaredLength = fetched.headers.get("content-length");
                if (
                  declaredLength !== null &&
                  Number.isFinite(Number(declaredLength)) &&
                  Number(declaredLength) > MAX_WEBSEARCH_BYTES
                ) {
                  await fetched.body?.cancel().catch(() => undefined);
                  throw {
                    _tag: "WebSearchResponseInvalid",
                    reason: "response exceeded 512 KiB limit",
                  };
                }
                let bytes: Uint8Array;
                if (fetched.body !== null) {
                  const reader = fetched.body.getReader();
                  const chunks: Uint8Array[] = [];
                  let total = 0;
                  let completed = false;
                  try {
                    while (true) {
                      const { done, value } = await reader.read();
                      if (done) {
                        completed = true;
                        break;
                      }
                      if (value === undefined) continue;
                      total += value.byteLength;
                      if (total > MAX_WEBSEARCH_BYTES) {
                        throw {
                          _tag: "WebSearchResponseInvalid",
                          reason: "response exceeded 512 KiB limit",
                        };
                      }
                      chunks.push(value);
                    }
                  } finally {
                    if (!completed) {
                      await reader.cancel().catch(() => undefined);
                    }
                    reader.releaseLock();
                  }
                  bytes = new Uint8Array(total);
                  let offset = 0;
                  for (const chunk of chunks) {
                    bytes.set(chunk, offset);
                    offset += chunk.byteLength;
                  }
                } else {
                  bytes = new Uint8Array(await fetched.arrayBuffer());
                  if (bytes.byteLength > MAX_WEBSEARCH_BYTES) {
                    throw {
                      _tag: "WebSearchResponseInvalid",
                      reason: "response exceeded 512 KiB limit",
                    };
                  }
                }
                const responseHeaders: Record<string, string> = {};
                fetched.headers.forEach((value, key) => {
                  responseHeaders[key.toLowerCase()] = value;
                });
                return {
                  status: fetched.status,
                  headers: responseHeaders,
                  body: (async function* () {
                    yield bytes;
                  })(),
                  close: () => undefined,
                };
              } finally {
                clearTimeout(timer);
                input.signal?.removeEventListener("abort", onAbort);
              }
            })();
        try {
          if (response.status < 200 || response.status >= 300)
            throw {
              _tag: "WebSearchRequestFailed",
              reason: "provider rejected request",
            };
          const parsedResults = await parseResponse(response);
          return {
            providerKind: config.providerKind,
            results: parsedResults.slice(0, input.maxResults + 1),
          };
        } finally {
          response.close();
        }
      },
      catch: (error) =>
        isWebSearchError(error)
          ? error
          : {
              _tag: "WebSearchResponseInvalid" as const,
              reason: errorReason(error),
            },
    }),
});

export const websearchExecutor: ToolExecutor = {
  name: "websearch",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, webSearch }) =>
    Effect.gen(function* () {
      if (webSearch === undefined) {
        return {
          settlement: { _tag: "ExpectedFailure" as const },
          observation: bounded("websearch is not configured"),
          resultRef: null,
        };
      }
      let rawArgs: unknown;
      try {
        rawArgs = JSON.parse(intent.argumentsJson);
      } catch {
        return {
          settlement: { _tag: "ExpectedFailure" as const },
          observation: bounded("invalid websearch arguments JSON"),
          resultRef: null,
        };
      }
      if (
        typeof rawArgs !== "object" ||
        rawArgs === null ||
        Array.isArray(rawArgs)
      ) {
        return {
          settlement: { _tag: "ExpectedFailure" as const },
          observation: bounded("invalid websearch query"),
          resultRef: null,
        };
      }
      const args = rawArgs as {
        query?: unknown;
        maxResults?: unknown;
      };
      const maxResults = args.maxResults === undefined ? 5 : args.maxResults;
      if (
        typeof args.query !== "string" ||
        args.query.trim().length === 0 ||
        args.query.length > 500 ||
        typeof maxResults !== "number" ||
        !Number.isSafeInteger(maxResults) ||
        maxResults < 1 ||
        maxResults > 10
      ) {
        return {
          settlement: { _tag: "ExpectedFailure" as const },
          observation: bounded("invalid websearch query"),
          resultRef: null,
        };
      }
      const query = args.query;
      const response = yield* Effect.match(
        webSearch.search({
          query,
          maxResults,
          signal: new AbortController().signal,
        }),
        {
          onFailure: (error) => ({
            settlement: { _tag: "ExpectedFailure" as const },
            observation: bounded(`websearch failed: ${error._tag}`),
            resultRef: null,
          }),
          onSuccess: (value) => {
            const countTruncated = value.results.length > maxResults;
            const boundedResults = value.results.slice(0, maxResults);
            const sourceUrls = boundedResults.map((result) => result.url);
            const fullRawText = JSON.stringify({
              providerKind: value.providerKind,
              querySummary: query.slice(0, 200),
              sourceUrls,
              results: boundedResults,
              untrustedExternalContent: true,
              provenance: "ExternalUntrustedWebContent",
              truncated: countTruncated,
            });
            return {
              settlement: { _tag: "Success" as const },
              observation: boundedJsonObservation(
                (budget) => {
                  const perResultBudget =
                    boundedResults.length > 0
                      ? Math.floor(budget / boundedResults.length)
                      : budget;
                  let snippetTruncated = false;
                  const trimmedResults = boundedResults.map((item) => {
                    const snippet = truncateHeadTail(
                      item.snippet,
                      Math.max(
                        0,
                        perResultBudget - item.title.length - item.url.length,
                      ),
                      { headRatio: 0.7 },
                    );
                    if (snippet.truncated) snippetTruncated = true;
                    return {
                      title: item.title,
                      url: item.url,
                      snippet: snippet.text,
                    };
                  });
                  const truncated = countTruncated || snippetTruncated;
                  return {
                    value: {
                      providerKind: value.providerKind,
                      querySummary: query.slice(0, 200),
                      sourceUrls,
                      results: trimmedResults,
                      untrustedExternalContent: true,
                      provenance: "ExternalUntrustedWebContent",
                      truncated,
                    },
                    truncated,
                  };
                },
                { fullRawText },
              ),
              resultRef: null,
            };
          },
        },
      );
      return response;
    }),
};

export { WebSearchPort };
