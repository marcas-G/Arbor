import type { HostModelsSnapshot } from "../../api/hostConfig.js";
import { isStandardOpenAiOrAnthropicModelName } from "../../api/modelCatalog.js";
import { requestModelSetupDialog } from "../../api/modelConfigurationEvents.js";
import { Badge } from "../../components/Badge.js";
import { MonoText } from "../../components/MonoText.js";
import { Button } from "../../components/ui/button.js";
import { useI18n } from "../../i18n/I18nProvider.js";

export function LegacySingleModelSection({
  modelsData,
}: {
  readonly modelsData: Extract<
    HostModelsSnapshot,
    { readonly ok: true; readonly mode: "legacy-single-model" }
  >;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-ui-3">
      {modelsData.configured && modelsData.activeModel !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-ui-3">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-ui-2">
              <MonoText>{modelsData.activeModel}</MonoText>
              <Badge tone="leaf">
                {t("settings.modelServices.panel.activeBadge")}
              </Badge>
              {modelsData.qualification === "Experimental" &&
              !isStandardOpenAiOrAnthropicModelName(
                modelsData.activeModel,
                modelsData.endpoint,
              ) ? (
                <Badge tone="attention">
                  {t("settings.modelServices.qualification.experimentalBadge")}
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-caption text-muted-foreground">
              {modelsData.qualification === "Verified" ? (
                <>
                  <span>
                    {t("settings.modelServices.qualification.verifiedBadge")}
                  </span>
                  <span aria-hidden="true">·</span>
                </>
              ) : null}
              <span>
                {t("settings.modelServices.panel.keyConfiguredBadge")}
              </span>
            </div>
          </div>
          <Button
            type="button"
            variant="quiet"
            onClick={() => requestModelSetupDialog("manual")}
          >
            {t("settings.modelServices.panel.editDeploymentButton")}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-ui-2">
          <p className="m-0 text-small text-muted-foreground">
            {t("settings.modelServices.panel.unconfiguredNotice")}
          </p>
          <Button
            type="button"
            variant="primary"
            onClick={() => requestModelSetupDialog("manual")}
          >
            {t("settings.modelServices.gate.openModelSetupAction")}
          </Button>
        </div>
      )}
    </div>
  );
}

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
          <p className="m-0 mt-1 font-mono break-all">
            {t("problems.codePrefix", { code })}
          </p>
        </details>
      ) : null}
    </div>
  );
}
