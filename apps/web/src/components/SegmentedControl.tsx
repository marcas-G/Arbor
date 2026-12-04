import { type KeyboardEvent, type ReactNode, useRef } from "react";
import { cn } from "../lib/utils.js";

export interface SegmentedOption<T extends string> {
  readonly value: T;
  readonly label: ReactNode;
  readonly icon?: ReactNode | undefined;
  readonly badge?: ReactNode | undefined;
  readonly disabled?: boolean | undefined;
  readonly title?: string | undefined;
}

export function SegmentedControl<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  size = "md",
  className,
}: {
  readonly ariaLabel: string;
  readonly value: T;
  readonly options: ReadonlyArray<SegmentedOption<T>>;
  readonly onChange: (next: T) => void;
  readonly size?: "sm" | "md" | undefined;
  readonly className?: string | undefined;
}) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ): void => {
    const enabledIndices = options
      .map((opt, index) => (opt.disabled === true ? -1 : index))
      .filter((index) => index >= 0);
    if (enabledIndices.length === 0) return;

    const pos = enabledIndices.indexOf(currentIndex);
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      nextIndex = enabledIndices[(pos + 1) % enabledIndices.length];
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      nextIndex =
        enabledIndices[
          (pos - 1 + enabledIndices.length) % enabledIndices.length
        ];
    } else if (event.key === "Home") {
      event.preventDefault();
      nextIndex = enabledIndices[0];
    } else if (event.key === "End") {
      event.preventDefault();
      nextIndex = enabledIndices[enabledIndices.length - 1];
    }

    if (nextIndex !== undefined) {
      const nextOption = options[nextIndex];
      if (nextOption !== undefined) {
        buttonRefs.current[nextIndex]?.focus();
        onChange(nextOption.value);
      }
    }
  };

  return (
    <fieldset
      aria-label={ariaLabel}
      className={cn(
        "arbor-segmented m-0 inline-flex items-center gap-0.5 rounded-md border border-solid border-border/55 bg-surface-subtle/80 p-0.5",
        className,
      )}
    >
      {options.map((option, index) => {
        const active = option.value === value;
        const disabled = option.disabled === true;
        return (
          <button
            key={option.value}
            ref={(node) => {
              buttonRefs.current[index] = node;
            }}
            type="button"
            aria-pressed={active}
            aria-disabled={disabled || undefined}
            disabled={disabled}
            title={option.title}
            onClick={() => {
              if (!disabled && option.value !== value) {
                onChange(option.value);
              }
            }}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cn(
              "arbor-ui-ease inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[calc(var(--arbor-radius-small)-1px)] border-0 font-sans text-caption whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-40",
              size === "sm" ? "min-h-6 px-2.5 py-0.5" : "min-h-7 px-3 py-1",
              active
                ? "bg-popover font-medium text-foreground shadow-card"
                : "bg-transparent font-normal text-muted-foreground hover:text-foreground",
            )}
          >
            {option.icon !== undefined ? (
              <span className="inline-flex shrink-0 items-center">
                {option.icon}
              </span>
            ) : null}
            <span>{option.label}</span>
            {option.badge !== undefined ? option.badge : null}
          </button>
        );
      })}
    </fieldset>
  );
}
