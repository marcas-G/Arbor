import { type FormEvent, useEffect, useId, useState } from "react";
import type {
  HostConfigRequestOptions,
  HostExternalServicesSnapshot,
  HostModelsSnapshot,
  HostWebsearchSnapshot,
  WebsearchProviderId,
} from "../../api/hostConfig.js";
import { mutateHostWebsearchConfig } from "../../api/hostConfig.js";
import { Badge } from "../../components/Badge.js";
import { Icon } from "../../components/Icon.js";
import { MonoText } from "../../components/MonoText.js";
import { Button } from "../../components/ui/button.js";
import { Input } from "../../components/ui/input.js";
import { Select } from "../../components/ui/select.js";
import { useI18n } from "../../i18n/I18nProvider.js";

const WEBSEARCH_DEFAULT_TARGETS: Readonly<Record<WebsearchProviderId, string>> =
  {
    tavily: "https://api.tavily.com",
    brave: "https://api.search.brave.com",
    custom: "",
  };

const isValidHttpsEndpoint = (raw: string): boolean => {
  try {
    const parsed = new URL(raw.trim());
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
};

export function OutboundServicesSection({
  models,
  websearch,
  externalServices,
  requestOptions,
  onMutated,
}: {
  readonly models: HostModelsSnapshot | undefined;
  readonly websearch: HostWebsearchSnapshot | undefined;
  readonly externalServices: HostExternalServicesSnapshot | undefined;
  readonly requestOptions: HostConfigRequestOptions;
  readonly onMutated: () => void;
}) {
  const { locale, t } = useI18n();
  const formId = useId();
  const [editing, setEditing] = useState(false);
  const [provider, setProvider] = useState<WebsearchProviderId>("tavily");
  const [customEndpoint, setCustomEndpoint] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (websearch?.ok === true && websearch.provider !== null) {
      setProvider(websearch.provider);
      if (websearch.provider === "custom" && websearch.endpoint !== null) {
        setCustomEndpoint(websearch.endpoint);
      }
    }
  }, [websearch]);

  const handleSaveWebsearch = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setBanner(null);

    if (provider === "custom" && !isValidHttpsEndpoint(customEndpoint)) {
      setError(t("settings.modelServices.websearch.customEndpointError"));
      return;
    }
    if (apiKey.trim() === "") {
      setError(t("settings.modelServices.websearch.apiKeyRequiredError"));
      return;
    }

    setBusy(true);
    try {
      const outcome = await mutateHostWebsearchConfig(
        {
          action: "save",
          provider,
          ...(provider === "custom" ? { endpoint: customEndpoint.trim() } : {}),
          apiKey: apiKey.trim(),
        },
        requestOptions,
      );
      if (!outcome.ok) {
        setError(t("settings.modelServices.websearch.errorFallback"));
        return;
      }
      setApiKey("");
      setEditing(false);
      setBanner(t("settings.modelServices.websearch.savedBanner"));
      onMutated();
    } finally {
      setBusy(false);
    }
  };

  const handleClearWebsearch = async () => {
    setError(null);
    setBanner(null);
    setBusy(true);
    try {
      const outcome = await mutateHostWebsearchConfig(
        { action: "clear" },
        requestOptions,
      );
      if (!outcome.ok) {
        setError(t("settings.modelServices.websearch.errorFallback"));
        return;
      }
      setApiKey("");
      setBanner(t("settings.modelServices.websearch.clearedBanner"));
      onMutated();
    } finally {
      setBusy(false);
    }
  };

  const activeModelTarget =
    models?.ok === true
      ? models.mode === "multi-model"
        ? (models.deployments.find((item) => item.isDefault)?.endpoint ??
          models.deployments[0]?.endpoint ??
          null)
        : models.configured
          ? (models.endpoint ?? models.activeModel)
          : null
      : null;

  const websearchConfigured =
    websearch?.ok === true && websearch.configured === true;
  const websearchTarget =
    websearchConfigured && websearch.provider !== null
      ? websearch.provider === "custom"
        ? (websearch.endpoint ?? "https://...")
        : WEBSEARCH_DEFAULT_TARGETS[websearch.provider]
      : null;

  const gitDomains = externalServices?.gitHttpsDomains ?? [];

  const providerOptions = [
    {
      value: "tavily",
      label: t("settings.modelServices.websearch.providerTavily"),
    },
    {
      value: "brave",
      label: t("settings.modelServices.websearch.providerBrave"),
    },
    {
      value: "custom",
      label: t("settings.modelServices.websearch.providerCustom"),
    },
  ];

  const websearchUnsupported = websearch?.ok === true && !websearch.supported;
  const activeProviderLabel =
    websearch?.ok === true && websearch.provider !== null
      ? (providerOptions.find((item) => item.value === websearch.provider)
          ?.label ?? websearch.provider)
      : null;

  return (
    <div className="flex flex-col gap-ui-3">
      <div className="rounded-lg border border-solid border-border/65 bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-sans text-small font-medium text-foreground">
              {t("settings.modelServices.websearch.cardTitle")}
            </span>
            <span className="text-caption text-muted-foreground">
              {websearchUnsupported
                ? t("settings.modelServices.websearch.legacyHostNotice")
                : websearchConfigured
                  ? `${t("settings.modelServices.outbound.statusEnabled")}${activeProviderLabel !== null ? ` · ${activeProviderLabel}` : ""}`
                  : t("settings.modelServices.websearch.fetchOnlyNotice")}
            </span>
          </div>

          {!websearchUnsupported && !editing ? (
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                variant="quiet"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setBanner(null);
                  setEditing(true);
                }}
              >
                {websearchConfigured
                  ? locale === "en"
                    ? "Edit"
                    : "修改"
                  : locale === "en"
                    ? "Configure"
                    : "配置"}
              </Button>
              {websearchConfigured ? (
                <Button
                  variant="quiet"
                  disabled={busy}
                  onClick={() => {
                    void handleClearWebsearch();
                  }}
                >
                  {t("settings.modelServices.websearch.clearButton")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>

        {banner !== null && !editing ? (
          <div className="border-t border-solid border-border/55 px-4 py-2.5">
            <p role="status" className="m-0 text-small text-accent-foreground">
              {banner}
            </p>
          </div>
        ) : null}

        {!websearchUnsupported && editing ? (
          <form
            onSubmit={(event) => {
              void handleSaveWebsearch(event);
            }}
            className="flex flex-col gap-ui-3 border-t border-solid border-border/55 px-4 py-3.5"
          >
            <div className="grid gap-ui-1">
              <label
                htmlFor={`${formId}-ws-provider`}
                className="font-sans text-caption font-semibold text-muted-foreground"
              >
                {t("settings.modelServices.websearch.providerLabel")}
              </label>
              <Select
                id={`${formId}-ws-provider`}
                value={provider}
                options={providerOptions}
                disabled={busy}
                onValueChange={(value) => {
                  if (
                    value === "tavily" ||
                    value === "brave" ||
                    value === "custom"
                  ) {
                    setProvider(value);
                    setError(null);
                  }
                }}
              />
            </div>

            {provider === "custom" ? (
              <div className="grid gap-ui-1">
                <label
                  htmlFor={`${formId}-ws-endpoint`}
                  className="font-sans text-caption font-semibold text-muted-foreground"
                >
                  {t("settings.modelServices.websearch.customEndpointLabel")}
                </label>
                <Input
                  id={`${formId}-ws-endpoint`}
                  type="url"
                  value={customEndpoint}
                  disabled={busy}
                  placeholder={t(
                    "settings.modelServices.websearch.customEndpointPlaceholder",
                  )}
                  onChange={(event) => {
                    setCustomEndpoint(event.target.value);
                    setError(null);
                  }}
                />
              </div>
            ) : null}

            <div className="grid gap-ui-1">
              <label
                htmlFor={`${formId}-ws-key`}
                className="font-sans text-caption font-semibold text-muted-foreground"
              >
                {t("settings.modelServices.websearch.apiKeyLabel")}
              </label>
              <Input
                id={`${formId}-ws-key`}
                type="password"
                autoComplete="off"
                value={apiKey}
                disabled={busy}
                placeholder={t(
                  "settings.modelServices.websearch.apiKeyRotatePlaceholder",
                )}
                onChange={(event) => {
                  setApiKey(event.target.value);
                  setError(null);
                }}
              />
            </div>

            {error !== null ? (
              <p
                role="alert"
                className="m-0 rounded-sm border border-solid border-destructive bg-surface-subtle p-ui-2 text-small text-destructive"
              >
                {error}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center gap-ui-2">
              <Button type="submit" variant="primary" loading={busy}>
                {t("settings.modelServices.websearch.saveButton")}
              </Button>
              <Button
                variant="quiet"
                disabled={busy}
                onClick={() => {
                  setEditing(false);
                  setApiKey("");
                  setError(null);
                }}
              >
                {t("settings.modelServices.panel.cancelEditButton")}
              </Button>
            </div>
          </form>
        ) : null}
      </div>

      <details className="group rounded-md border border-solid border-border/70 bg-card">
        <summary className="arbor-ui-ease flex cursor-pointer list-none items-center justify-between gap-3 px-ui-4 py-3 font-sans text-small font-semibold text-foreground hover:bg-rail/30 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <span>{t("settings.modelServices.outbound.cardTitle")}</span>
          <span className="inline-flex items-center gap-1.5 text-caption font-normal text-muted-foreground">
            <span>{t("settings.modelServices.outbound.colScope")}</span>
            <Icon
              name="chevron"
              size={12}
              className="shrink-0 text-subtle transition-transform duration-150 ease-out motion-reduce:transition-none group-open:rotate-90"
            />
          </span>
        </summary>
        <div className="flex flex-col gap-ui-3 border-0 border-t border-solid border-border/60 p-ui-4">
          <p className="m-0 text-small text-muted-foreground">
            {t("settings.modelServices.outbound.intro")}
          </p>
          <div className="w-full overflow-x-auto">
            <table className="w-full border-collapse text-left text-small">
              <thead>
                <tr className="border-b border-solid border-border/70 text-caption text-muted-foreground">
                  <th className="whitespace-nowrap py-2 pr-ui-3 font-semibold">
                    {t("settings.modelServices.outbound.colService")}
                  </th>
                  <th className="whitespace-nowrap py-2 pr-ui-3 font-semibold">
                    {t("settings.modelServices.outbound.colTarget")}
                  </th>
                  <th className="whitespace-nowrap py-2 pr-ui-3 font-semibold">
                    {t("settings.modelServices.outbound.colScope")}
                  </th>
                  <th className="whitespace-nowrap py-2 font-semibold">
                    {t("settings.modelServices.outbound.colStatus")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                <tr>
                  <td className="py-2.5 pr-ui-3 font-medium text-foreground">
                    {t("settings.modelServices.outbound.modelServiceName")}
                  </td>
                  <td className="py-2.5 pr-ui-3">
                    {activeModelTarget !== null ? (
                      <MonoText>{activeModelTarget}</MonoText>
                    ) : (
                      <span className="text-muted-foreground">
                        {t("settings.modelServices.panel.unconfiguredNotice")}
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 pr-ui-3 text-muted-foreground">
                    {t("settings.modelServices.outbound.modelScopeDesc")}
                  </td>
                  <td className="py-2.5">
                    <Badge tone={activeModelTarget !== null ? "leaf" : "muted"}>
                      {activeModelTarget !== null
                        ? t("settings.modelServices.outbound.statusEnabled")
                        : t(
                            "settings.modelServices.outbound.statusNotConfigured",
                          )}
                    </Badge>
                  </td>
                </tr>

                <tr>
                  <td className="py-2.5 pr-ui-3 font-medium text-foreground">
                    {t("settings.modelServices.outbound.fetchServiceName")}
                  </td>
                  <td className="py-2.5 pr-ui-3 text-muted-foreground">
                    {t("settings.modelServices.outbound.fetchTargetDesc")}
                  </td>
                  <td className="py-2.5 pr-ui-3 text-muted-foreground">
                    {t("settings.modelServices.outbound.fetchScopeDesc")}
                  </td>
                  <td className="py-2.5">
                    <Badge tone="sky">
                      {t("settings.modelServices.outbound.statusReadOnly")}
                    </Badge>
                  </td>
                </tr>

                <tr>
                  <td className="py-2.5 pr-ui-3 font-medium text-foreground">
                    {t("settings.modelServices.outbound.websearchServiceName")}
                  </td>
                  <td className="py-2.5 pr-ui-3">
                    {websearchTarget !== null ? (
                      <MonoText>{websearchTarget}</MonoText>
                    ) : (
                      <span className="text-muted-foreground">
                        {t(
                          "settings.modelServices.outbound.websearchDisabledTarget",
                        )}
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 pr-ui-3 text-muted-foreground">
                    {t("settings.modelServices.outbound.websearchScopeDesc")}
                  </td>
                  <td className="py-2.5">
                    <Badge tone={websearchConfigured ? "leaf" : "muted"}>
                      {websearchConfigured
                        ? t("settings.modelServices.outbound.statusEnabled")
                        : t(
                            "settings.modelServices.outbound.statusNotConfigured",
                          )}
                    </Badge>
                  </td>
                </tr>

                {gitDomains.length > 0 ? (
                  <tr>
                    <td className="py-2.5 pr-ui-3 font-medium text-foreground">
                      {t("settings.modelServices.outbound.gitHttpsServiceName")}
                    </td>
                    <td className="py-2.5 pr-ui-3">
                      <div className="flex flex-wrap gap-ui-1">
                        {gitDomains.map((domain) => (
                          <MonoText key={domain}>{domain}</MonoText>
                        ))}
                      </div>
                    </td>
                    <td className="py-2.5 pr-ui-3 text-muted-foreground">
                      {t("settings.modelServices.outbound.gitHttpsScopeDesc")}
                    </td>
                    <td className="py-2.5">
                      <Badge tone="leaf">
                        {t("settings.modelServices.outbound.statusEnabled")}
                      </Badge>
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </div>
  );
}
