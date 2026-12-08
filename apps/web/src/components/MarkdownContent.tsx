import {
  Children,
  isValidElement,
  lazy,
  type ReactNode,
  Suspense,
} from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "../lib/utils.js";
import { RichArtifactPreview } from "./RichArtifactPreview.js";

const LazyMarkdownCodeBlock = lazy(() => import("./MarkdownCodeBlock.js"));

const REMARK_PLUGINS = [remarkGfm];

function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("#")) return true;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

function isExternalWebHref(href: string): boolean {
  const trimmed = href.trim();
  return /^https?:/i.test(trimmed);
}

function transformMarkdownUrl(url: string): string {
  return isSafeHref(url) ? url : "";
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractText).join("");
  }
  if (isValidElement<{ readonly children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
}

function CodeBlockFallback({ code }: { readonly code: string }) {
  return (
    <pre className="my-2 overflow-x-auto rounded-md border border-solid border-border bg-surface-subtle p-3 font-mono text-small leading-[1.55] text-foreground">
      <code>{code}</code>
    </pre>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  a: ({ href, children, ...props }) => {
    if (typeof href !== "string" || !isSafeHref(href)) {
      return (
        <span className="text-muted-foreground underline decoration-dotted">
          {children}
        </span>
      );
    }
    const external = isExternalWebHref(href);
    return (
      <a
        {...props}
        href={href}
        target={external ? "_blank" : undefined}
        rel={external ? "noopener noreferrer" : undefined}
        className="font-medium text-primary underline underline-offset-2 hover:text-primary-hover"
      >
        {children}
      </a>
    );
  },
  p: ({ children, ...props }) => (
    <p {...props} className="my-2 leading-[1.65] first:mt-0 last:mb-0">
      {children}
    </p>
  ),
  h1: ({ children, ...props }) => (
    <h1
      {...props}
      className="mt-4 mb-2 font-sans text-title font-semibold leading-snug text-foreground first:mt-0"
    >
      {children}
    </h1>
  ),
  h2: ({ children, ...props }) => (
    <h2
      {...props}
      className="mt-3.5 mb-1.5 font-sans text-body font-semibold leading-snug text-foreground first:mt-0"
    >
      {children}
    </h2>
  ),
  h3: ({ children, ...props }) => (
    <h3
      {...props}
      className="mt-3 mb-1 font-sans text-small font-semibold leading-snug text-foreground first:mt-0"
    >
      {children}
    </h3>
  ),
  h4: ({ children, ...props }) => (
    <h4
      {...props}
      className="mt-3 mb-1 font-sans text-small font-semibold leading-snug text-foreground first:mt-0"
    >
      {children}
    </h4>
  ),
  h5: ({ children, ...props }) => (
    <h5
      {...props}
      className="mt-2.5 mb-1 font-sans text-small font-semibold leading-snug text-foreground first:mt-0"
    >
      {children}
    </h5>
  ),
  h6: ({ children, ...props }) => (
    <h6
      {...props}
      className="mt-2.5 mb-1 font-sans text-caption font-semibold leading-snug text-muted-foreground first:mt-0"
    >
      {children}
    </h6>
  ),
  ul: ({ children, ...props }) => (
    <ul
      {...props}
      className="my-2 list-disc space-y-1 pl-5 first:mt-0 last:mb-0"
    >
      {children}
    </ul>
  ),
  ol: ({ children, ...props }) => (
    <ol
      {...props}
      className="my-2 list-decimal space-y-1 pl-5 first:mt-0 last:mb-0"
    >
      {children}
    </ol>
  ),
  li: ({ children, ...props }) => (
    <li {...props} className="leading-[1.6]">
      {children}
    </li>
  ),
  blockquote: ({ children, ...props }) => (
    <blockquote
      {...props}
      className="my-2 border-0 border-l-[3px] border-solid border-border-strong pl-3 text-muted-foreground italic first:mt-0 last:mb-0"
    >
      {children}
    </blockquote>
  ),
  hr: (props) => (
    <hr
      {...props}
      className="my-3 border-0 border-t border-solid border-border"
    />
  ),
  table: ({ children, ...props }) => (
    <div className="my-2 max-w-full overflow-x-auto first:mt-0 last:mb-0">
      <table {...props} className="w-full border-collapse text-small">
        {children}
      </table>
    </div>
  ),
  thead: ({ children, ...props }) => (
    <thead {...props} className="bg-surface-subtle/60">
      {children}
    </thead>
  ),
  th: ({ children, ...props }) => (
    <th
      {...props}
      className="border-0 border-b border-solid border-border/70 px-2.5 py-1.5 text-left font-semibold text-foreground"
    >
      {children}
    </th>
  ),
  td: ({ children, ...props }) => (
    <td
      {...props}
      className="border-0 border-b border-solid border-border/70 px-2.5 py-1.5 align-top"
    >
      {children}
    </td>
  ),
  code: ({ className, children, ...props }) => (
    <code
      {...props}
      className={cn(
        "rounded-sm bg-surface-subtle px-1.5 py-0.5 font-mono text-[0.9em] text-foreground",
        className,
      )}
    >
      {children}
    </code>
  ),
  pre: ({ children }) => {
    const childArray = Children.toArray(children);
    const firstChild = childArray[0];
    if (
      childArray.length === 1 &&
      isValidElement<{
        readonly className?: string;
        readonly children?: ReactNode;
      }>(firstChild)
    ) {
      const rawCode = extractText(firstChild.props.children).replace(
        /\r?\n$/,
        "",
      );
      const langMatch = /language-([^\s]+)/.exec(
        firstChild.props.className ?? "",
      );
      const language = (langMatch?.[1] ?? "").toLowerCase();
      if (
        language === "mermaid" ||
        language === "html" ||
        language === "svg" ||
        language === "math"
      ) {
        return (
          <RichArtifactPreview
            key={`${language}:${rawCode}`}
            language={language}
            code={rawCode}
          />
        );
      }
      return (
        <Suspense fallback={<CodeBlockFallback code={rawCode} />}>
          <LazyMarkdownCodeBlock code={rawCode} language={language} />
        </Suspense>
      );
    }
    return (
      <pre className="my-2 overflow-x-auto rounded-md border border-solid border-border bg-surface-subtle p-3 font-mono text-small leading-[1.55] text-foreground">
        {children}
      </pre>
    );
  },
};

export function MarkdownContent({
  content,
  className,
}: {
  readonly content: string;
  readonly className?: string | undefined;
}) {
  return (
    <div className={cn("min-w-0 wrap-anywhere", className)}>
      <Markdown
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={transformMarkdownUrl}
        components={MARKDOWN_COMPONENTS}
      >
        {content}
      </Markdown>
    </div>
  );
}
