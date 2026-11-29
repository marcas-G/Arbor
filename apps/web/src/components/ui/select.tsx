import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.js";
import { inputClassName } from "./input.js";

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}

export interface SelectProps
  extends Omit<ComponentProps<"select">, "onChange" | "children"> {
  readonly options: ReadonlyArray<SelectOption>;
  readonly onValueChange: (value: string) => void;
}

/** Accessible >= 42px row-height select primitive aligned with Arbor tokens. */
export function Select({
  options,
  value,
  onValueChange,
  className,
  ...props
}: SelectProps) {
  return (
    <select
      data-slot="select"
      value={value}
      onChange={(event) => {
        onValueChange(event.target.value);
      }}
      className={cn(inputClassName, "cursor-pointer", className)}
      {...props}
    >
      {options.map((option) => (
        <option
          key={option.value}
          value={option.value}
          disabled={option.disabled}
        >
          {option.label}
        </option>
      ))}
    </select>
  );
}
