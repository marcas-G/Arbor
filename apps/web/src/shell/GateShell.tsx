import type { ReactNode } from "react";
import { ArborMark } from "../components/ArborMark.js";
import { cn } from "../lib/utils.js";

export function GateShell({
  children,
  maxWidthClass = "max-w-[30rem]",
}: {
  readonly children: ReactNode;
  readonly maxWidthClass?: string | undefined;
}) {
  return (
    <main className="grid min-h-dvh place-items-center bg-rail p-2 text-foreground sm:p-6">
      <div
        className={cn(
          "my-4 grid w-full min-w-0 gap-5 rounded-lg border border-border bg-card p-4 [&_.arbor-card]:border-0 [&_.arbor-card-body]:p-0 shadow-card sm:p-7",
          maxWidthClass,
        )}
      >
        <div className="flex items-center gap-2 text-small font-semibold tracking-tight">
          <ArborMark className="size-5" />
          Arbor
        </div>
        {children}
      </div>
    </main>
  );
}
