import type { ReactNode } from "react";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";

export function GateShell({
  children,
  maxWidthClass = "max-w-[30rem]",
}: {
  readonly children: ReactNode;
  readonly maxWidthClass?: string | undefined;
}) {
  const { t } = useI18n();
  return (
    <main className="grid min-h-dvh w-full place-items-center bg-background px-ui-4 py-ui-6 text-foreground">
      <div className={cn("flex w-full flex-col gap-ui-3", maxWidthClass)}>
        <div className="flex items-center gap-ui-2 border-b border-solid border-border/65 pb-ui-3">
          <span className="inline-flex size-[22px] shrink-0 items-center justify-center rounded-sm border border-solid border-primary/20 bg-accent text-accent-foreground">
            <Icon name="leaf" size={13} />
          </span>
          <strong className="font-sans text-body font-semibold tracking-tight text-foreground">
            Arbor
          </strong>
          <span className="sr-only">{t("shell.brand.tagline")}</span>
        </div>
        {children}
      </div>
    </main>
  );
}
