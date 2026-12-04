import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { useFreshness } from "../providers/AppProviders.js";

export function DisconnectedBanner() {
  const { t } = useI18n();
  const { disconnected, reconnecting, reconnect } = useFreshness();

  if (!disconnected) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center justify-between gap-ui-3 border-b border-solid border-[color-mix(in_srgb,_var(--arbor-attention)_34%,_transparent)] bg-[color-mix(in_srgb,_var(--arbor-attention)_9%,_var(--arbor-surface))] px-ui-4 py-1.5 text-foreground max-[63.99rem]:px-ui-3"
    >
      <div className="flex min-w-0 items-center gap-ui-2">
        <span className="flex-none text-attention">
          <Icon name="attention" size={16} />
        </span>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-ui-2 gap-y-0.5">
          <strong className="text-small font-semibold text-attention">
            {t("shell.disconnectedBanner.title")}
          </strong>
          <span className="text-small text-muted-foreground">
            {t("shell.disconnectedBanner.hint")}
          </span>
        </div>
      </div>
      <Button
        type="button"
        variant="quiet"
        className="min-h-7 h-7 px-2.5 text-caption"
        loading={reconnecting}
        disabled={reconnecting}
        onClick={reconnect}
      >
        {reconnecting
          ? t("shell.disconnectedBanner.reconnecting")
          : t("shell.disconnectedBanner.reconnect")}
      </Button>
    </div>
  );
}
