import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.js";

export function Card({ className, ...props }: ComponentProps<"section">) {
  return (
    <section
      data-slot="card"
      className={cn(
        "arbor-card overflow-hidden rounded-md border border-solid border-border bg-card text-card-foreground [&_section[data-slot='card']]:bg-surface-subtle",
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: ComponentProps<"header">) {
  return (
    <header
      data-slot="card-header"
      className={cn(
        "arbor-card-header flex items-center justify-between gap-3 border-0 border-b border-solid border-border bg-transparent px-ui-4 pt-ui-4 pb-ui-3 max-sm:px-ui-3",
        className,
      )}
      {...props}
    />
  );
}

export function CardTitle({ className, ...props }: ComponentProps<"h2">) {
  return (
    <h2
      data-slot="card-title"
      className={cn(
        "arbor-card-title m-0 text-title font-semibold tracking-tight text-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function CardContent({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card-content"
      className={cn("arbor-card-body p-ui-4 max-sm:p-ui-3", className)}
      {...props}
    />
  );
}
