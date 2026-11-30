import { Context, type Effect } from "effect";

export type WebSearchProviderKind = "tavily" | "brave" | "custom-json";

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface WebSearchResponse {
  readonly providerKind: WebSearchProviderKind;
  readonly results: ReadonlyArray<WebSearchResultItem>;
}

export type WebSearchError =
  | { readonly _tag: "WebSearchNotConfigured" }
  | { readonly _tag: "WebSearchRequestFailed"; readonly reason: string }
  | { readonly _tag: "WebSearchResponseInvalid"; readonly reason: string };

export interface WebSearchPortService {
  readonly search: (input: {
    readonly query: string;
    readonly maxResults: number;
    readonly signal?: AbortSignal;
  }) => Effect.Effect<WebSearchResponse, WebSearchError>;
}

export class WebSearchPort extends Context.Service<
  WebSearchPort,
  WebSearchPortService
>()("arbor/WebSearchPort") {}
