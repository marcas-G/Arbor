import { type ReactNode, useRef } from "react";
import { useI18n } from "../i18n/I18nProvider.js";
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
  placement = "side",
  mobileFullscreen = false,
  children,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly onClose: () => void;
  readonly mobileFullscreen?: boolean | undefined;
  readonly placement?: "side" | "palette" | undefined;
  readonly children: ReactNode;
}) {
  const { t } = useI18n();
  const openerRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogPortal>
        <DialogOverlay className="fixed inset-0 z-[1000] bg-foreground/25" />
        <DialogContent
          aria-label={title}
          aria-describedby={undefined}
          className={
            placement === "palette"
              ? "fixed top-[min(15dvh,6rem)] left-1/2 z-[1001] max-h-[80dvh] w-[min(32rem,calc(100%-1rem))] -translate-x-1/2 overflow-auto rounded-lg border border-border bg-popover text-popover-foreground shadow-float max-sm:top-2 max-sm:max-h-[calc(100dvh-1rem)]"
              : "fixed inset-y-0 right-0 z-[1001] h-full w-[min(28rem,100%)] overflow-y-auto border-0 border-l border-solid border-border bg-popover text-popover-foreground shadow-float max-[48rem]:top-auto max-[48rem]:h-auto max-[48rem]:max-h-[75dvh] max-[48rem]:w-full max-[48rem]:rounded-t-md max-[48rem]:border-l-0 max-[48rem]:border-t max-[48rem]:data-[mobile-fullscreen=true]:top-0 max-[48rem]:data-[mobile-fullscreen=true]:h-full max-[48rem]:data-[mobile-fullscreen=true]:max-h-none max-[48rem]:data-[mobile-fullscreen=true]:rounded-none max-[48rem]:data-[mobile-fullscreen=true]:border-t-0"
          }
          data-mobile-fullscreen={mobileFullscreen ? "true" : undefined}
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
        >
          <header className="flex items-center justify-between gap-3 border-0 border-b border-solid border-border bg-card px-ui-4 py-2">
            <DialogTitle className="m-0 text-title font-semibold text-foreground">
              {title}
            </DialogTitle>
            <DialogClose asChild>
              <button
                ref={closeRef}
                type="button"
                className="grid h-8 w-8 cursor-pointer place-items-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                aria-label={t("shell.sheet.close")}
              >
                <Icon name="close" size={16} />
              </button>
            </DialogClose>
          </header>
          <div className={placement === "palette" ? "p-2" : "p-ui-4"}>
            {children}
          </div>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
