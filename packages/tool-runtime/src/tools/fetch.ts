import { Effect } from "effect";
import { boundedJsonObservation, truncateHeadTail } from "../runtime/errors.js";
import { bounded, type ToolExecutor } from "../runtime.js";
import { downloadPublicHttp, type NetworkDownload } from "./network-safety.js";

const htmlEntities = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
} as const;

const stripCommentsAndBlockedTags = (value: string): string => {
  let current = value;
  let previous: string;
  do {
    previous = current;
    current = current
      .replace(/<!--[\s\S]*?-->/gu, " ")
      .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/giu, " ");
  } while (current !== previous);
  return current;
};

const stripHtml = (value: string): string =>
  stripCommentsAndBlockedTags(value)
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(
      /<\/(?:p|div|li|tr|h[1-6]|pre|blockquote|section|article)>/giu,
      "\n",
    )
    .replace(/<(?:pre|li)\b[^>]*>/giu, "\n")
    .replace(/<[^>]+>/gu, " ")
    .replace(
      /&(nbsp|amp|lt|gt|quot);/giu,
      (_, entity: string) =>
        htmlEntities[entity.toLowerCase() as keyof typeof htmlEntities] ??
        `&${entity};`,
    )
    .replace(/[ \t\r\f\v]+/gu, " ")
    .replace(/\n[ ]+/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

const decodeEntities = (value: string): string =>
  value.replace(/&(nbsp|amp|lt|gt|quot|#39);/giu, (_, entity: string) =>
    entity === "#39"
      ? "'"
      : (htmlEntities[entity.toLowerCase() as keyof typeof htmlEntities] ??
        `&${entity};`),
  );

const stripTagsInline = (value: string): string =>
  decodeEntities(value.replace(/<[^>]+>/gu, " "))
    .replace(/[ \t\r\f\v]+/gu, " ")
    .trim();

const htmlToMarkdown = (value: string): string =>
  decodeEntities(
    stripCommentsAndBlockedTags(value)
      .replace(
        /<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/giu,
        (_, code: string) => `\n\n\`\`\`\n${stripTagsInline(code)}\n\`\`\`\n\n`,
      )
      .replace(
        /<pre\b[^>]*>([\s\S]*?)<\/pre>/giu,
        (_, code: string) => `\n\n\`\`\`\n${stripTagsInline(code)}\n\`\`\`\n\n`,
      )
      .replace(
        /<code\b[^>]*>([\s\S]*?)<\/code>/giu,
        (_, code: string) => `\`${stripTagsInline(code)}\``,
      )
      .replace(
        /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/giu,
        (_, level: string, body: string) =>
          `\n\n${"#".repeat(Number(level))} ${stripTagsInline(body)}\n\n`,
      )
      .replace(
        /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu,
        (_, href: string, text: string) =>
          `[${stripTagsInline(text) || href}](${href})`,
      )
      .replace(
        /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/giu,
        (_, body: string) => `\n> ${stripTagsInline(body)}\n`,
      )
      .replace(
        /<li\b[^>]*>([\s\S]*?)<\/li>/giu,
        (_, body: string) => `\n- ${stripTagsInline(body)}`,
      )
      .replace(/<br\s*\/?>/giu, "\n")
      .replace(/<\/(?:p|div|section|article|tr)>/giu, "\n")
      .replace(/<[^>]+>/gu, " "),
  )
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n[ \t]+/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

const stripUrlFragment = (rawUrl: string): string => {
  const hashIndex = rawUrl.indexOf("#");
  return hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
};

const decodeText = (bytes: Uint8Array): string =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

export interface FetchExecutorDependencies {
  readonly download?: (input: {
    readonly url: string;
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
    readonly authorizeTarget?: (target: {
      readonly url: URL;
      readonly signal: AbortSignal;
    }) => Promise<
      | { readonly allowed: true }
      | { readonly allowed: false; readonly reason: string }
    >;
  }) => Promise<NetworkDownload>;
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
}

export const makeFetchExecutor = (
  dependencies: FetchExecutorDependencies = {},
): ToolExecutor => ({
  name: "fetch",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, context }) =>
    Effect.promise(async () => {
      try {
        const args = JSON.parse(intent.argumentsJson) as {
          url: string;
          format?: "text" | "markdown" | "raw";
          maxChars?: number;
          timeoutMs?: number;
        };
        const maxChars = Math.min(args.maxChars ?? 20_000, 100_000);
        if (!Number.isSafeInteger(maxChars) || maxChars < 1)
          throw new Error("invalid fetch character limit");
        const authorizeDomain = dependencies.authorizeDomain;
        const authorizeTarget =
          authorizeDomain === undefined
            ? undefined
            : (target: { readonly url: URL; readonly signal: AbortSignal }) =>
                authorizeDomain({
                  projectId: String(context.projectId),
                  workspaceId: String(context.workspaceId),
                  executionId: String(context.executionId),
                  url: target.url,
                  signal: target.signal,
                });
        const downloadInput = {
          url: stripUrlFragment(args.url),
          maxBytes: 2 * 1024 * 1024,
          ...(args.timeoutMs === undefined
            ? {}
            : { timeoutMs: args.timeoutMs }),
          ...(authorizeTarget === undefined ? {} : { authorizeTarget }),
        };
        const downloaded = await (
          dependencies.download ??
          ((input) =>
            downloadPublicHttp(
              input,
              input.authorizeTarget === undefined
                ? {}
                : { authorizeTarget: input.authorizeTarget },
            ))
        )(downloadInput);
        const raw = decodeText(downloaded.bytes);
        const content =
          args.format === "raw" || !downloaded.contentType.includes("html")
            ? raw
            : args.format === "markdown"
              ? htmlToMarkdown(raw)
              : stripHtml(raw);
        const sliced = content.slice(0, maxChars);
        const slicedTruncated = content.length > maxChars;
        const fullRawText = JSON.stringify({
          url: downloaded.finalUrl,
          content: sliced,
          contentType: downloaded.contentType,
          untrustedExternalContent: true,
          provenance: "ExternalUntrustedWebContent",
          truncated: slicedTruncated,
        });
        return {
          settlement: { _tag: "Success" as const },
          observation: boundedJsonObservation(
            (budget) => {
              const boundedContent = truncateHeadTail(sliced, budget, {
                headRatio: 0.5,
              });
              const truncated = slicedTruncated || boundedContent.truncated;
              return {
                value: {
                  url: downloaded.finalUrl,
                  content: boundedContent.text,
                  contentType: downloaded.contentType,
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
      } catch (error) {
        return {
          settlement: { _tag: "ExpectedFailure" as const },
          observation: bounded(
            `fetch failed: ${error instanceof Error ? error.message : "request error"}`,
          ),
          resultRef: null,
        };
      }
    }),
});

export const fetchExecutor = makeFetchExecutor();
