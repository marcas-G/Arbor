import { type ComponentProps, useRef } from "react";
import { cn } from "../../lib/utils.js";
import { Icon } from "../Icon.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu.js";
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

/**
 * Accessible Radix DropdownMenu-backed select primitive aligned with Arbor
 * surface tokens (dark/light parity, keyboard navigation, >= 24px target).
 * Keeps an sr-only native <select> bridge so <label htmlFor> and form/test
 * selectors remain seamlessly bound.
 */
export function Select({
  options,
  value,
  onValueChange,
  className,
  disabled,
  id,
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalid,
  "aria-describedby": ariaDescribedBy,
  ...props
}: SelectProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selectedOption =
    options.find((option) => option.value === value) ?? options[0];

  return (
    <div className="relative min-w-0 w-full">
      <select
        id={id}
        data-slot="select"
        tabIndex={-1}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid}
        aria-describedby={ariaDescribedBy}
        onFocus={() => {
          triggerRef.current?.focus();
        }}
        onChange={(event) => {
          onValueChange(event.target.value);
        }}
        className="sr-only pointer-events-none"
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

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            data-slot="select-trigger"
            disabled={disabled}
            aria-label={ariaLabel ?? selectedOption?.label}
            aria-invalid={ariaInvalid}
            aria-describedby={ariaDescribedBy}
            className={cn(
              inputClassName,
              "flex cursor-pointer items-center justify-between gap-2 text-left",
              className,
            )}
          >
            <span className="min-w-0 flex-1 truncate">
              {selectedOption?.label ?? ""}
            </span>
            <Icon
              name="chevron-down"
              size={14}
              className={cn(
                "shrink-0 text-muted-foreground",
                disabled ? "opacity-50" : undefined,
              )}
            />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={4}
          className="arbor-thin-scroll max-h-64 min-w-[var(--radix-dropdown-menu-trigger-width)] overflow-y-auto"
        >
          {options.map((option) => {
            const isSelected = option.value === value;
            return (
              <DropdownMenuItem
                key={option.value}
                disabled={option.disabled}
                onSelect={() => {
                  if (!option.disabled && option.value !== value) {
                    onValueChange(option.value);
                  }
                }}
                className={cn(
                  "justify-between gap-2",
                  isSelected ? "font-medium text-foreground" : undefined,
                )}
              >
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {isSelected ? (
                  <Icon
                    name="check"
                    size={13}
                    className="shrink-0 text-primary"
                  />
                ) : null}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
