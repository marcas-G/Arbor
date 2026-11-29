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
    <main className="grid min-h-dvh w-full place-items-center bg-background px-6 py-12 text-foreground">
      <div className={cn("flex w-full flex-col gap-ui-4", maxWidthClass)}>
        <div className="flex items-center gap-ui-2.5">
          <span className="grid size-10 shrink-0 place-items-center rounded-md border border-solid border-primary/20 bg-accent text-primary">
            <Icon name="leaf" size={20} />
          </span>
          <div className="min-w-0">
            <strong className="block font-sans text-body font-bold tracking-tight text-foreground">
              Arbor
            </strong>
            <span className="block text-caption text-muted-foreground">
              {t("shell.brand.tagline")}
            </span>
          </div>
        </div>
        {children}
      </div>
    </main>
  );
}
