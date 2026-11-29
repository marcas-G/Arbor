import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.js";
import type { Tone } from "../../tokens.js";

const badgeVariants = cva(
  "arbor-badge inline-flex items-center p-[0_var(--arbor-space-2)] border border-solid border-transparent rounded-full font-sans text-caption font-semibold leading-[1.7] whitespace-nowrap tracking-[0.01em]",
  {
    variants: {
      tone: {
        leaf: "arbor-badge-leaf text-accent-foreground border-primary bg-accent",
        attention:
          "arbor-badge-attention text-attention border-[color-mix(in_srgb,_var(--arbor-attention)_34%,_transparent)] bg-[color-mix(in_srgb,_var(--arbor-attention)_11%,_transparent)]",
        danger:
          "arbor-badge-danger text-destructive border-[color-mix(in_srgb,_var(--arbor-danger-ink)_34%,_transparent)] bg-[color-mix(in_srgb,_var(--arbor-danger-ink)_10%,_transparent)]",
        muted: "arbor-badge-muted text-subtle border-border bg-surface-subtle",
        branch: "arbor-badge-branch text-branch border-branch",
        sky: "arbor-badge-sky text-sky border-sky",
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
