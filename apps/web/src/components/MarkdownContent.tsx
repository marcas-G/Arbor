import { lazy, Suspense } from "react";
import { cn } from "../lib/utils.js";

const LazyMarkdownRenderer = lazy(() => import("./MarkdownRenderer.js"));

export function MarkdownContent({
  content,
  className,
}: {
  readonly content: string;
  readonly className?: string | undefined;
}) {
  return (
    <div className={cn("min-w-0 wrap-anywhere", className)}>
      <Suspense
        fallback={
          <p className="m-0 whitespace-pre-wrap break-words text-foreground">
            {content}
          </p>
        }
      >
        <LazyMarkdownRenderer content={content} />
      </Suspense>
    </div>
  );
}
