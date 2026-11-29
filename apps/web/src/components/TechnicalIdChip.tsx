import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";
import { MonoText } from "./MonoText.js";

export interface TechnicalDetailItem {
  readonly label: string;
  readonly value: string | number;
}

function abbreviateId(id: string): string {
  if (id.length <= 14) {
    return id;
  }
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

export function TechnicalIdChip({
  id,
  label,
  details,
  compact = true,
  className,
}: {
  readonly id: string;
  readonly label?: string | undefined;
  readonly details?: ReadonlyArray<TechnicalDetailItem> | undefined;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const { t } = useI18n();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    },
    [],
  );

  const displayId = compact ? abbreviateId(id) : id;
  const hasDetails =
    (details !== undefined && details.length > 0) ||
    (compact && id.length > 14);

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(id);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    timerRef.current = setTimeout(() => {
      setCopyState("idle");
    }, 2000);
  };

  const copyAriaLabel =
    label !== undefined ? `${t("views.copyId")} (${label})` : t("views.copyId");

  return (
    <span
      className={cn("inline-flex flex-wrap items-center gap-1.5", className)}
    >
      <span className="inline-flex items-center gap-1 rounded-sm border border-solid border-border bg-surface-subtle px-2 py-0.5 text-caption text-muted-foreground">
        {label !== undefined ? (
          <span className="font-sans text-caption text-muted-foreground">
            {label}
          </span>
        ) : null}
        <code className="font-mono text-caption text-foreground" title={id}>
          {displayId}
        </code>
        <Button
          type="button"
          variant="quiet"
          aria-label={copyAriaLabel}
          className="min-h-6 min-w-6 h-6 px-1 py-0 text-caption"
          onClick={() => {
            void handleCopy();
          }}
        >
          <Icon name={copyState === "copied" ? "check" : "copy"} size={13} />
        </Button>
      </span>
      <span className="sr-only" aria-live="polite">
        {copyState === "copied"
          ? t("views.copiedId")
          : copyState === "failed"
            ? t("views.copyIdFailed")
            : ""}
      </span>
      {hasDetails ? (
        <details className="text-caption text-muted-foreground [&_summary]:min-h-6 [&_summary]:cursor-pointer [&_summary]:py-0.5">
          <summary>{t("views.technicalDetails")}</summary>
          <dl className="mt-1 mb-0 grid gap-1 rounded-sm border border-dashed border-border bg-background p-2">
            <div className="flex flex-wrap gap-2">
              <dt className="text-muted-foreground">
                {label ?? t("views.technicalId.workspace")}
              </dt>
              <dd className="m-0">
                <MonoText>{id}</MonoText>
              </dd>
            </div>
            {details?.map((item) => (
              <div className="flex flex-wrap gap-2" key={item.label}>
                <dt className="text-muted-foreground">{item.label}</dt>
                <dd className="m-0">
                  <MonoText>{String(item.value)}</MonoText>
                </dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
    </span>
  );
}
