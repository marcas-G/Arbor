import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";

/**
 * CommandReceiptView TerminalRejected: inline command-panel error. The form
 * stays editable and resubmittable under a new commandId (`03` §5).
 */
export function CommandInlineError({
  rejection,
}: {
  readonly rejection: string;
}) {
  const { t } = useI18n();
  const title =
    rejection === "RevisionConflict"
      ? t("problems.inlineError.revisionConflict")
      : rejection === "AuthorityDenied"
        ? t("problems.inlineError.authorityDenied")
        : t("problems.inlineError.actionNotCompleted");
  return (
    <div
      className={cn(
        "arbor-inline-error",
        "flex flex-col gap-ui-1 p-[var(--arbor-space-2)_var(--arbor-space-3)] border border-solid border-destructive rounded-sm text-destructive text-small",
      )}
      role="alert"
    >
      <h2 className={cn("arbor-inline-error-title", "m-0 text-body")}>
        {title}
      </h2>
      <p>{t("problems.inlineError.guidance")}</p>
      <details>
        <summary>{t("problems.detailsSummary")}</summary>
        <span className={cn("arbor-mono", "font-mono text-small")}>
          {rejection}
        </span>
      </details>
    </div>
  );
}
