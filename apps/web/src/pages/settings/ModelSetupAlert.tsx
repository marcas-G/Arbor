import { useI18n } from "../../i18n/I18nProvider.js";

export function ModelSetupAlert({
  message,
  code,
  fullWidth = false,
}: {
  readonly message: string;
  readonly code: string | null;
  readonly fullWidth?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div
      role="alert"
      className={`${fullWidth ? "w-full " : ""}rounded-sm border border-solid border-destructive bg-surface-subtle p-ui-3 text-small text-destructive`}
    >
      <div>{message}</div>
      {code !== null ? (
        <details className="mt-2 border-0 border-t border-solid border-destructive/25 pt-1.5 text-caption text-muted-foreground">
          <summary className="cursor-pointer select-none font-sans">
            {t("problems.detailsSummary")}
          </summary>
          <p className="m-0 mt-1 font-mono">
            {t("problems.codePrefix", { code })}
          </p>
        </details>
      ) : null}
    </div>
  );
}
