import type { ReactNode } from "react";
import { cn } from "../lib/utils.js";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";

/** Structured action (W-01 formal API): renders as a quiet Button. */
export type EmptyAction = {
  readonly label: string;
  readonly onClick: () => void;
};

function isEmptyAction(value: ReactNode | EmptyAction): value is EmptyAction {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as { readonly $$typeof?: unknown } & EmptyAction;
  if (typeof candidate.$$typeof === "symbol") {
    return false;
  }
  return (
    typeof candidate.label === "string" &&
    typeof candidate.onClick === "function"
  );
}

/** W-01 formal Empty: quiet empty-state block. `action` accepts the
 * structured `{label, onClick}` form (rendered as a Button) or a plain
 * ReactNode (legacy ProblemCard usage). */
export function Empty({
  children,
  action,
  variant = "quiet",
  className,
}: {
  readonly children: ReactNode;
  readonly action?: ReactNode | EmptyAction | undefined;
  readonly variant?: "quiet" | "panel" | "loading" | undefined;
  readonly className?: string | undefined;
}) {
  const loading = variant === "loading";
  const panel = variant === "panel" || loading;
  return (
    <div
      className={cn(
        "arbor-empty flex flex-col gap-ui-2 rounded-sm bg-transparent px-ui-3 py-ui-3",
        panel
          ? loading
            ? "min-h-[14rem] items-center justify-center px-6 py-8 text-center"
            : "min-h-[14rem] items-center justify-center border border-dashed border-border bg-surface-subtle/35 px-6 py-8 text-center"
          : "items-start",
        className,
      )}
      role={action === undefined ? "status" : undefined}
      aria-live={action === undefined ? "polite" : undefined}
    >
      <span
        className={cn(
          "flex items-start gap-ui-2",
          panel && "flex-col items-center gap-3",
        )}
      >
        <span
          className={cn(
            "mt-0.5 grid size-5 shrink-0 place-items-center rounded-sm bg-surface-subtle text-branch",
            panel && "mt-0 size-10 rounded-md border border-border bg-card",
          )}
          aria-hidden="true"
        >
          <Icon
            name={loading ? "refresh" : "leaf"}
            size={panel ? 18 : 13}
            className={loading ? "motion-safe:animate-spin" : undefined}
          />
        </span>
        <span
          className={cn(
            "arbor-empty-text text-subtle text-small not-italic",
            panel && "max-w-[32rem] text-body leading-relaxed",
          )}
        >
          {children}
        </span>
      </span>
      {action === undefined ? null : (
        <div
          className={cn(
            "arbor-empty-action flex justify-start",
            panel && "justify-center",
          )}
        >
          {isEmptyAction(action) ? (
            <Button variant="quiet" onClick={action.onClick}>
              {action.label}
            </Button>
          ) : (
            action
          )}
        </div>
      )}
    </div>
  );
}
