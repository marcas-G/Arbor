import type { ReactNode } from "react";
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
}: {
  readonly children: ReactNode;
  readonly action?: ReactNode | EmptyAction | undefined;
}) {
  return (
    <div
      className="arbor-empty flex flex-col items-start gap-ui-2 rounded-sm bg-transparent px-ui-3 py-ui-3"
      role={action === undefined ? "status" : undefined}
      aria-live={action === undefined ? "polite" : undefined}
    >
      <span className="flex items-start gap-ui-2">
        <span
          className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-sm bg-surface-subtle text-branch"
          aria-hidden="true"
        >
          <Icon name="leaf" size={13} />
        </span>
        <span className="arbor-empty-text text-subtle text-small not-italic">
          {children}
        </span>
      </span>
      {action === undefined ? null : (
        <div className="arbor-empty-action flex justify-start">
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
