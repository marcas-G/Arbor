import {
  type WebSearchError,
  WebSearchPort,
  type WebSearchPortService,
  type WebSearchProviderKind,
} from "@arbor/ports";
import { Effect } from "effect";
import { bounded, type ToolExecutor } from "../runtime.js";
import {
  downloadPublicHttp,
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

const parseResponse = async (
  response: NetworkRequestResponse,
): Promise<ReadonlyArray<{ title: string; url: string; snippet: string }>> => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.body) chunks.push(chunk);
  const body = new TextDecoder("utf-8", { fatal: true }).decode(
    Uint8Array.from(chunks.flatMap((chunk) => [...chunk])),
  );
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
        const headers = {
          Accept: "application/json",
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        };
        const method = config.providerKind === "brave" ? "GET" : "POST";
        const url = new URL(endpoint.href);
        if (config.providerKind === "brave") {
          url.pathname = "/res/v1/web/search";
          url.searchParams.set("q", input.query);
          url.searchParams.set("count", String(input.maxResults));
        }
        const response = config.request
          ? await config.request({
              url,
              method,
              headers,
              ...(method === "POST"
                ? {
                    body: JSON.stringify({
                      query: input.query,
                      max_results: input.maxResults,
                    }),
                  }
                : {}),
            })
          : await downloadPublicHttp({
              url: url.href,
              maxBytes: 512 * 1024,
              timeoutMs: 30_000,
            }).then((downloaded) => ({
              status: 200,
              headers: { "content-type": downloaded.contentType },
              body: (async function* () {
                yield downloaded.bytes;
              })(),
              close: () => undefined,
            }));
        if (response.status < 200 || response.status >= 300)
          throw {
            _tag: "WebSearchRequestFailed",
            reason: "provider rejected request",
          };
        try {
          return {
            providerKind: config.providerKind,
            results: (await parseResponse(response)).slice(0, input.maxResults),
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
      const args = JSON.parse(intent.argumentsJson) as {
        query: string;
        maxResults?: number;
      };
      const maxResults = args.maxResults ?? 5;
      if (
        typeof args.query !== "string" ||
        args.query.trim().length === 0 ||
        args.query.length > 500 ||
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
      const response = yield* Effect.match(
        webSearch.search({
          query: args.query,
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
            const sourceUrls = value.results.map((result) => result.url);
            return {
              settlement: { _tag: "Success" as const },
              observation: bounded(
                JSON.stringify({
                  providerKind: value.providerKind,
                  querySummary: args.query.slice(0, 200),
                  sourceUrls,
                  results: value.results,
                  untrustedExternalContent: true,
                  provenance: "ExternalUntrustedWebContent",
                  truncated: value.results.length > maxResults,
                }),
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
