import { type ReactNode, useRef } from "react";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { Icon } from "./Icon.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "./ui/dialog.js";

/** Controlled side/bottom panel for local product UI context. */
export function Sheet({
  open,
  title,
  onClose,
  mobileFullscreen = false,
  flushBody = false,
  inspectorSheet = false,
  children,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly onClose: () => void;
  readonly mobileFullscreen?: boolean | undefined;
  readonly flushBody?: boolean | undefined;
  readonly inspectorSheet?: boolean | undefined;
  readonly children: ReactNode;
}) {
  const { t } = useI18n();
  const openerRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogPortal>
        <DialogOverlay className="arbor-scrim fixed inset-0 z-[1000] backdrop-blur-[3px]" />
        <DialogContent
          aria-label={title}
          aria-describedby={undefined}
          className={cn(
            "fixed inset-y-0 right-0 z-[1001] h-full w-[min(32rem,100%)] border-0 border-l border-solid border-border/70 bg-popover text-popover-foreground shadow-float max-[48rem]:top-auto max-[48rem]:h-auto max-[48rem]:max-h-[75dvh] max-[48rem]:w-full max-[48rem]:rounded-t-lg max-[48rem]:border-l-0 max-[48rem]:border-t max-[48rem]:data-[mobile-fullscreen=true]:top-0 max-[48rem]:data-[mobile-fullscreen=true]:h-full max-[48rem]:data-[mobile-fullscreen=true]:max-h-none max-[48rem]:data-[mobile-fullscreen=true]:rounded-none max-[48rem]:data-[mobile-fullscreen=true]:border-t-0",
            flushBody
              ? "flex flex-col overflow-hidden"
              : "arbor-thin-scroll overflow-y-auto",
          )}
          onOpenAutoFocus={(event) => {
            const active = document.activeElement;
            openerRef.current = active instanceof HTMLElement ? active : null;
            event.preventDefault();
            closeRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            openerRef.current?.focus();
          }}
          data-mobile-fullscreen={mobileFullscreen ? "true" : undefined}
          data-inspector-sheet={inspectorSheet ? "true" : undefined}
        >
          <header className="sticky top-0 z-10 flex items-center justify-between gap-3 border-0 border-b border-solid border-border/65 bg-card/95 px-ui-5 py-3 backdrop-blur-sm">
            <DialogTitle className="m-0 text-title font-semibold tracking-[-0.01em] text-foreground">
              {title}
            </DialogTitle>
            <DialogClose asChild>
              <button
                ref={closeRef}
                type="button"
                className="arbor-ui-ease grid h-8 w-8 cursor-pointer place-items-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                aria-label={t("shell.sheet.close")}
              >
                <Icon name="close" size={16} />
              </button>
            </DialogClose>
          </header>
          <div
            className={
              flushBody
                ? "flex min-h-0 flex-1 flex-col overflow-hidden"
                : "p-ui-5"
            }
          >
            {children}
          </div>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
