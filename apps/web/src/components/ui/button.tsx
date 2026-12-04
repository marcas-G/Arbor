import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "../../lib/utils.js";

export type ButtonVariant = "primary" | "secondary" | "quiet" | "danger";

const buttonVariants = cva(
  "arbor-button arbor-ui-ease inline-flex min-h-[var(--arbor-row-height)] cursor-pointer items-center justify-center gap-2 rounded-sm border border-solid px-3 py-1 font-sans text-small font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        primary:
          "arbor-button-primary border-primary bg-primary text-primary-foreground hover:border-primary-hover hover:bg-primary-hover",
        secondary:
          "arbor-button-secondary border-border/80 bg-card text-foreground hover:border-border-strong/75 hover:bg-surface-subtle",
        quiet:
          "arbor-button-quiet border-transparent bg-transparent text-muted-foreground hover:border-border/80 hover:bg-surface-subtle hover:text-foreground",
        danger:
          "arbor-button-danger border-destructive-fill bg-destructive-fill text-primary-foreground hover:border-destructive-hover hover:bg-destructive-hover",
      },
    },
    defaultVariants: { variant: "quiet" },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  readonly loading?: boolean | undefined;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant = "quiet",
      type = "button",
      loading = false,
      disabled = false,
      onClick,
      children,
      ...props
    },
    ref,
  ) => {
    const resolvedVariant = variant ?? "quiet";
    const inert = Boolean(disabled) || Boolean(loading);
    return (
      <button
        ref={ref}
        type={type}
        data-slot="button"
        data-variant={resolvedVariant}
        disabled={inert}
        aria-busy={loading}
        onClick={inert ? undefined : onClick}
        className={cn(
          buttonVariants({ variant: resolvedVariant }),
          className,
          loading && "after:ml-1 after:content-['…']",
        )}
        {...props}
      >
        {children}
      </button>
    );
  },
);
Button.displayName = "Button";

export { buttonVariants };
