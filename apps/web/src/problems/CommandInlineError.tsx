import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";

/**
 * CommandReceiptView TerminalRejected: inline command-panel error. The form
 * stays editable and resubmittable under a new commandId (`03` §5).
 */
export function CommandInlineError({
  rejection,
  rejectionReason,
}: {
  readonly rejection: string;
  readonly rejectionReason?: string | null | undefined;
}) {
  const { t } = useI18n();
  const title =
    rejection === "RevisionConflict"
      ? t("problems.inlineError.revisionConflict")
      : rejection === "AuthorityDenied"
        ? t("problems.inlineError.authorityDenied")
        : t("problems.inlineError.actionNotCompleted");
  const trimmedReason = rejectionReason?.trim() ?? "";
  const hasReason = trimmedReason.length > 0;
  const hasDiagnosticDetail =
    hasReason ||
    (rejection.trim().length > 0 &&
      rejection !== "RevisionConflict" &&
      rejection !== "AuthorityDenied");
  return (
    <div
      className={cn(
        "arbor-inline-error",
        "flex flex-col gap-1 rounded-md border border-solid border-destructive/40 bg-destructive/5 px-3 py-2 text-small text-foreground",
      )}
      role="alert"
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h2
          className={cn(
            "arbor-inline-error-title",
            "m-0 text-small font-semibold text-destructive",
          )}
        >
          {title}
        </h2>
        <p className="m-0 text-caption text-muted-foreground">
          {t("problems.inlineError.guidance")}
        </p>
      </div>
      {hasReason ? (
        <p className="m-0 text-caption text-foreground">{trimmedReason}</p>
      ) : null}
      {hasDiagnosticDetail ? (
        <details className="text-caption text-muted-foreground">
          <summary className="cursor-pointer select-none hover:text-foreground">
            {t("problems.detailsSummary")}
          </summary>
          <span
            className={cn(
              "arbor-mono",
              "mt-1 block rounded bg-surface-subtle px-2 py-1 font-mono text-caption text-foreground",
            )}
          >
            {hasReason ? `${rejection}: ${trimmedReason}` : rejection}
          </span>
        </details>
      ) : null}
    </div>
  );
}
