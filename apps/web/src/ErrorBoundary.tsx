/**
 * Top-level render-crash boundary: an unexpected client error degrades to an
 * explicit error card instead of a blank page (presentation-only; the server
 * remains the sole authority — the boundary never recovers business state,
 * it only offers a full reload).
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "./components/Button.js";
import { Card } from "./components/Card.js";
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
              {t("shell.errorBoundary.reload")}
            </Button>
          </div>
        </Card>
      </div>
    </div>
  );
}

function InlineErrorFallback({
  message,
  onRetry,
}: {
  readonly message: string;
  readonly onRetry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      role="alert"
      className="arbor-error-boundary my-2 rounded-lg border border-solid border-destructive/40 bg-card p-3 text-small text-foreground shadow-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="font-sans text-small font-semibold text-foreground">
          {t("shell.errorBoundary.title")}
        </strong>
        <Button variant="quiet" onClick={onRetry}>
          {t("problems.unavailable.retry")}
        </Button>
      </div>
      <details className="mt-1.5 w-full">
        <summary className="min-h-6 cursor-pointer py-1 text-caption text-muted-foreground">
          {t("shell.errorBoundary.details")}
        </summary>
        <p className="m-0 pt-ui-1">
          <MonoText>{message}</MonoText>
        </p>
      </details>
    </div>
  );
}

export interface ErrorBoundaryProps {
  readonly children: ReactNode;
  readonly variant?: "page" | "inline" | undefined;
  readonly resetKey?: unknown;
  readonly onReset?: (() => void) | undefined;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  { readonly message: string | null }
> {
  override state: { readonly message: string | null } = { message: null };

  static getDerivedStateFromError(error: unknown): {
    readonly message: string;
  } {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (
      this.state.message !== null &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.setState({ message: null });
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("arbor render error", error, info.componentStack);
  }

  override render(): ReactNode {
    if (this.state.message !== null) {
      if (this.props.variant === "inline") {
        return (
          <InlineErrorFallback
            message={this.state.message}
            onRetry={() => {
              this.setState({ message: null });
              this.props.onReset?.();
            }}
          />
        );
      }
      return <ErrorFallback message={this.state.message} />;
    }
    return this.props.children;
  }
}
