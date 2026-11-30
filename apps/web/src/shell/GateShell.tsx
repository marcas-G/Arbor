import type { ReactNode } from "react";
import { ArborMark, GrowthPrint } from "../components/ArborMark.js";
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
    <main className="grid min-h-dvh grid-rows-[auto_1fr] md:grid-rows-1 bg-background text-foreground md:grid-cols-[minmax(16rem,0.68fr)_minmax(0,1.32fr)]">
      <div className="relative isolate flex min-w-0 flex-col justify-between overflow-hidden bg-rail p-ui-5 text-rail-ink md:p-ui-6">
        <div className="flex items-center gap-3 font-sans text-display font-semibold leading-none tracking-[-0.07em]">
          <ArborMark className="size-9 text-growth" />
          Arbor
        </div>
        <GrowthPrint className="pointer-events-none absolute -right-12 top-[-4rem] -z-10 w-44 text-growth opacity-60 md:top-1/2 md:right-[-32%] md:w-[132%] md:-translate-y-1/2" />
        <p className="hidden border-t border-solid border-rail-line pt-ui-3 text-small text-rail-muted md:block">
          {t("shell.brand.tagline")}
        </p>
      </div>
      <div className="flex items-center justify-center px-ui-4 py-ui-5 md:p-ui-6">
        <div
          className={cn("flex min-w-0 w-full flex-col gap-ui-3", maxWidthClass)}
        >
          {children}
        </div>
      </div>
    </main>
  );
}
