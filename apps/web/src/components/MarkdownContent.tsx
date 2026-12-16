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
    <pre className="my-2 overflow-x-auto rounded-md border border-solid border-border bg-surface-subtle p-3 font-mono text-small leading-[1.55] text-foreground [&_code]:border-0 [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-inherit">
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
    <p {...props} className="my-3 leading-[1.75] first:mt-0 last:mb-0">
      {children}
    </p>
  ),
  strong: ({ children, ...props }) => (
    <strong {...props} className="font-semibold text-foreground">
      {children}
    </strong>
  ),
  h1: ({ children, ...props }) => (
    <h1
      {...props}
      className="mt-6 mb-3 border-0 border-b border-solid border-border/70 pb-1.5 font-sans text-prose-h1 font-semibold tracking-[-0.015em] leading-snug text-foreground first:mt-0"
    >
      {children}
    </h1>
  ),
  h2: ({ children, ...props }) => (
    <h2
      {...props}
      className="mt-5 mb-2.5 border-0 border-b border-solid border-border/45 pb-1 font-sans text-prose-h2 font-semibold tracking-[-0.01em] leading-snug text-foreground first:mt-0"
    >
      {children}
    </h2>
  ),
  h3: ({ children, ...props }) => (
    <h3
      {...props}
      className="mt-4 mb-1.5 font-sans text-prose-h3 font-semibold leading-snug text-foreground first:mt-0"
    >
      {children}
    </h3>
  ),
  h4: ({ children, ...props }) => (
    <h4
      {...props}
      className="mt-3.5 mb-1 font-sans text-body font-semibold leading-snug text-foreground first:mt-0"
    >
      {children}
    </h4>
  ),
  h5: ({ children, ...props }) => (
    <h5
      {...props}
      className="mt-3 mb-1 font-sans text-small font-semibold leading-snug text-muted-foreground first:mt-0"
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
      className="my-2.5 list-disc space-y-1.5 pl-5 marker:text-muted-foreground first:mt-0 last:mb-0 [&_ul]:my-1.5 [&_ul]:list-[circle] [&_ul_ul]:list-[square] [&_ol]:my-1.5"
    >
      {children}
    </ul>
  ),
  ol: ({ children, ...props }) => (
    <ol
      {...props}
      className="my-2.5 list-decimal space-y-1.5 pl-5 marker:font-mono marker:text-[0.9em] marker:text-muted-foreground first:mt-0 last:mb-0 [&_ul]:my-1.5 [&_ol]:my-1.5"
    >
      {children}
    </ol>
  ),
  li: ({ children, ...props }) => (
    <li
      {...props}
      className="leading-[1.7] [&>p]:my-1.5 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0"
    >
      {children}
    </li>
  ),
  input: ({ type, className, ...props }) => {
    if (type === "checkbox") {
      return (
        <input
          {...props}
          type="checkbox"
          className={cn("mr-1.5 align-middle accent-primary", className)}
        />
      );
    }
    return <input {...props} type={type} className={className} />;
  },
  blockquote: ({ children, ...props }) => (
    <blockquote
      {...props}
      className="my-3 rounded-r-md border-0 border-l-[3px] border-solid border-primary/50 bg-surface-subtle/55 px-3.5 py-2.5 text-muted-foreground not-italic first:mt-0 last:mb-0"
    >
      {children}
    </blockquote>
  ),
  hr: (props) => (
    <hr
      {...props}
      className="my-5 border-0 border-t border-solid border-border/80"
    />
  ),
  table: ({ children, ...props }) => (
    <div className="arbor-thin-scroll my-3.5 max-w-full overflow-x-auto rounded-lg border border-solid border-border/80 bg-card first:mt-0 last:mb-0">
      <table
        {...props}
        className="w-full border-collapse text-small leading-[1.6]"
      >
        {children}
      </table>
    </div>
  ),
  thead: ({ children, ...props }) => (
    <thead {...props} className="bg-surface-subtle/90">
      {children}
    </thead>
  ),
  tbody: ({ children, ...props }) => (
    <tbody
      {...props}
      className="[&_tr:nth-child(even)]:bg-surface-subtle/35 [&_tr:hover]:bg-accent/20 [&_tr]:transition-colors"
    >
      {children}
    </tbody>
  ),
  th: ({ children, ...props }) => (
    <th
      {...props}
      className="border-0 border-b border-solid border-border/85 px-3.5 py-2 text-left font-semibold whitespace-nowrap text-foreground"
    >
      {children}
    </th>
  ),
  td: ({ children, ...props }) => (
    <td
      {...props}
      className="min-w-[4.5rem] border-0 border-b border-solid border-border/55 px-3.5 py-2.5 align-top text-foreground [&_code]:whitespace-nowrap [tr:last-child_&]:border-b-0"
    >
      {children}
    </td>
  ),
  code: ({ className, children, ...props }) => (
    <code
      {...props}
      className={cn(
        "rounded-xs border border-solid border-border/65 bg-surface-subtle/85 px-1 py-[0.0625rem] font-mono text-[0.86em] text-foreground",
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
      if (language === "html" || language === "svg") {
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
      <pre className="my-2 overflow-x-auto rounded-md border border-solid border-border bg-surface-subtle p-3 font-mono text-small leading-[1.55] text-foreground [&_code]:border-0 [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-inherit">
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
    <div
      className={cn(
        "min-w-0 wrap-break-word text-prose-body leading-[1.75] text-foreground",
        className,
      )}
    >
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
