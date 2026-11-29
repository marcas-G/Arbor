import { type ComponentProps, type ReactNode, useId } from "react";
import { cn } from "../../lib/utils.js";

export interface RadioOptionProps<Value extends string = string>
  extends Omit<
    ComponentProps<"input">,
    "type" | "value" | "onChange" | "onSelect"
  > {
  readonly name: string;
  readonly value: Value;
  readonly label: ReactNode;
  readonly description?: ReactNode | undefined;
  readonly onSelect: (value: Value) => void;
}

/** Accessible >= 24x24px hit-area radio option primitive (WCAG 2.5.8 AA). */
export function RadioOption<Value extends string = string>({
  name,
  value,
  label,
  description,
  checked = false,
  disabled = false,
  className,
  id,
  onSelect,
  ...props
}: RadioOptionProps<Value>) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  return (
    <label
      htmlFor={inputId}
      className={cn(
        "inline-flex min-h-6 min-w-6 cursor-pointer items-start gap-ui-2 rounded-sm border border-solid border-border bg-card px-3 py-2 text-small text-foreground transition-colors select-none hover:border-primary has-[:checked]:border-primary has-[:checked]:bg-accent has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50",
        className,
      )}
    >
      <span className="grid min-h-6 min-w-6 shrink-0 place-items-center">
        <input
          id={inputId}
          type="radio"
          name={name}
          value={value}
          checked={checked}
          disabled={disabled}
          onChange={() => {
            onSelect(value);
          }}
          className="h-5 w-5 cursor-pointer accent-[var(--arbor-leaf)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed"
          {...props}
        />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5 pt-0.5">
        <span className="font-sans text-small font-semibold text-foreground">
          {label}
        </span>
        {description === undefined ? null : (
          <span className="font-sans text-caption text-muted-foreground">
            {description}
          </span>
        )}
      </span>
    </label>
  );
}
