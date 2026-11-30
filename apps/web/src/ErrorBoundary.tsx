/**
 * Top-level render-crash boundary: an unexpected client error degrades to an
 * explicit error card instead of a blank page (presentation-only; the server
 * remains the sole authority — the boundary never recovers business state,
 * it only offers a full reload).
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "./components/Button.js";
import { Card } from "./components/Card.js";
import { Icon } from "./components/Icon.js";
import { MonoText } from "./components/MonoText.js";
import { useI18n } from "./i18n/I18nProvider.js";
import { cn } from "./lib/utils.js";

function ErrorFallback({ message }: { readonly message: string }) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "arbor-error-boundary",
        "min-h-screen bg-background p-ui-4 grid place-items-center",
      )}
    >
      <div className="w-full max-w-[32rem]">
        <Card title={t("shell.errorBoundary.title")}>
          <div className="flex flex-col items-start gap-ui-3">
            <p className="m-0 text-body text-foreground">
              {t("shell.errorBoundary.description")}
            </p>
            <details className="w-full">
              <summary className="min-h-6 cursor-pointer py-1 text-small text-muted-foreground">
                {t("shell.errorBoundary.details")}
              </summary>
              <p className="m-0 pt-ui-1">
                <MonoText>{message}</MonoText>
              </p>
            </details>
            <Button
              variant="primary"
              onClick={() => {
                location.reload();
              }}
            >
              <Icon name="refresh" size={15} />
              {t("shell.errorBoundary.reload")}
            </Button>
          </div>
        </Card>
      </div>
    </div>
  );
}

export class ErrorBoundary extends Component<
  { readonly children: ReactNode },
  { readonly message: string | null }
> {
  override state: { readonly message: string | null } = { message: null };

  static getDerivedStateFromError(error: unknown): {
    readonly message: string;
  } {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("arbor render error", error, info.componentStack);
  }

  override render(): ReactNode {
    if (this.state.message !== null) {
      return <ErrorFallback message={this.state.message} />;
    }
    return this.props.children;
  }
}
