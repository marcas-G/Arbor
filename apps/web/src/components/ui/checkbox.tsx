import { type ComponentProps, type ReactNode, useId } from "react";
import { cn } from "../../lib/utils.js";

export interface CheckboxProps
  extends Omit<ComponentProps<"input">, "type" | "onChange"> {
  readonly label: ReactNode;
  readonly description?: ReactNode | undefined;
  readonly onCheckedChange: (checked: boolean) => void;
}

/** Accessible >= 24x24px hit-area checkbox primitive (WCAG 2.5.8 AA). */
export function Checkbox({
  label,
  description,
  checked = false,
  disabled = false,
  className,
  id,
  onCheckedChange,
  ...props
}: CheckboxProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  return (
    <label
      htmlFor={inputId}
      className={cn(
        "inline-flex min-h-6 min-w-6 cursor-pointer items-start gap-ui-2 py-1 text-small text-foreground select-none has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50",
        className,
      )}
    >
      <span className="grid min-h-6 min-w-6 shrink-0 place-items-center">
        <input
          id={inputId}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => {
            onCheckedChange(event.target.checked);
          }}
          className="h-5 w-5 cursor-pointer rounded-sm border border-solid border-input accent-[var(--arbor-leaf)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed"
          {...props}
        />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5 pt-0.5">
        <span className="font-sans text-small text-foreground">{label}</span>
        {description === undefined ? null : (
          <span className="font-sans text-caption text-muted-foreground">
            {description}
          </span>
        )}
      </span>
    </label>
  );
}
