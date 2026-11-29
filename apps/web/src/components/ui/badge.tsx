import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.js";
import type { Tone } from "../../tokens.js";

const badgeVariants = cva(
  "arbor-badge inline-flex items-center px-1.5 py-0.5 border border-solid rounded-sm font-sans text-caption font-medium leading-[1.35] whitespace-nowrap tabular-nums",
  {
    variants: {
      tone: {
        leaf: "arbor-badge-leaf text-accent-foreground border-[color-mix(in_srgb,_var(--arbor-leaf)_32%,_transparent)] bg-accent",
        attention:
          "arbor-badge-attention text-attention border-[color-mix(in_srgb,_var(--arbor-attention)_32%,_transparent)] bg-[color-mix(in_srgb,_var(--arbor-attention)_10%,_transparent)]",
        danger:
          "arbor-badge-danger text-destructive border-[color-mix(in_srgb,_var(--arbor-danger-ink)_32%,_transparent)] bg-[color-mix(in_srgb,_var(--arbor-danger-ink)_9%,_transparent)]",
        muted: "arbor-badge-muted text-subtle border-border bg-surface-subtle",
        branch:
          "arbor-badge-branch text-branch border-[color-mix(in_srgb,_var(--arbor-branch)_35%,_transparent)] bg-surface-subtle",
        sky: "arbor-badge-sky text-sky border-[color-mix(in_srgb,_var(--arbor-sky)_35%,_transparent)] bg-surface-subtle",
      },
    },
    defaultVariants: { tone: "muted" },
  },
);

export function Badge({
  className,
  tone = "muted",
  ...props
}: ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { readonly tone?: Tone }) {
  const resolvedTone = tone ?? "muted";
  return (
    <span
      data-slot="badge"
      data-tone={resolvedTone}
      className={cn(badgeVariants({ tone: resolvedTone }), className)}
      {...props}
    />
  );
}
