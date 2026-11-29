import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useState,
} from "react";
import {
  classifyModelQualification,
  inferCompatiblePreset,
  isModelProtocolFamily,
  MODEL_PROTOCOL_FAMILIES,
  type ModelProtocolFamily,
  OPENAI_COMPATIBLE_PRESETS,
  type OpenAICompatiblePresetId,
  PROTOCOL_DEFAULTS,
  suggestedVerifiedModels,
} from "../api/modelCatalog.js";
import {
  detectConfigurationRequiredReason,
  subscribeConfigurationRequired,
} from "../api/modelConfigurationEvents.js";
import { Badge } from "../components/Badge.js";
import { Card } from "../components/Card.js";
import { Icon } from "../components/Icon.js";
import { Button } from "../components/ui/button.js";
import { Checkbox } from "../components/ui/checkbox.js";
import { Input } from "../components/ui/input.js";
import { Select } from "../components/ui/select.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { MessageKey } from "../i18n/types.js";

const messageKeys: Readonly<Record<string, MessageKey>> = {
  "model-setup/authentication-failed":
    "shell.modelSetup.errors.authenticationFailed",
  "model-setup/provider-rejected": "shell.modelSetup.errors.providerRejected",
  "model-setup/connection-failed": "shell.modelSetup.errors.connectionFailed",
  "model-setup/invalid-endpoint": "shell.modelSetup.errors.invalidEndpoint",
  "model-setup/invalid-input": "shell.modelSetup.errors.invalidInput",
  "model-setup/local-configuration-required":
    "settings.modelServices.gate.localConfigurationRequired",
  "local-configuration-required":
    "settings.modelServices.gate.localConfigurationRequired",
  "model/configuration-required":
    "settings.modelServices.gate.configurationRequiredBanner",
};

const protocolLabelKey: Readonly<Record<ModelProtocolFamily, MessageKey>> = {
  "openai-responses": "settings.modelServices.protocols.openaiResponses",
  "openai-compatible": "settings.modelServices.protocols.openaiCompatible",
  "anthropic-messages": "settings.modelServices.protocols.anthropicMessages",
  "google-gemini": "settings.modelServices.protocols.googleGemini",
};

const protocolHintKey: Readonly<Record<ModelProtocolFamily, MessageKey>> = {
  "openai-responses": "settings.modelServices.protocols.openaiResponsesHint",
  "openai-compatible": "settings.modelServices.protocols.openaiCompatibleHint",
  "anthropic-messages":
    "settings.modelServices.protocols.anthropicMessagesHint",
  "google-gemini": "settings.modelServices.protocols.googleGeminiHint",
};

const presetLabelKey: Readonly<Record<OpenAICompatiblePresetId, MessageKey>> = {
  openai: "settings.modelServices.presets.openai",
  deepseek: "settings.modelServices.presets.deepseek",
  qwen: "settings.modelServices.presets.qwen",
  openrouter: "settings.modelServices.presets.openrouter",
  "local-loopback": "settings.modelServices.presets.localLoopback",
  custom: "settings.modelServices.presets.custom",
};

/** Host-owned fail-closed first-run model configuration gate (TR-WPU-V1). */
export function ModelSetupGate({ children }: { readonly children: ReactNode }) {
  const { locale, setLocale, t } = useI18n();
  const [state, setState] = useState<
    "loading" | "setup" | "ready" | "unavailable"
  >("loading");
  const [protocol, setProtocol] =
    useState<ModelProtocolFamily>("openai-responses");
  const [preset, setPreset] = useState<OpenAICompatiblePresetId>("openai");
  const [endpoint, setEndpoint] = useState(
    PROTOCOL_DEFAULTS["openai-responses"].endpoint,
  );
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [experimentalConfirmed, setExperimentalConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [unavailableDetail, setUnavailableDetail] = useState<MessageKey | null>(
    null,
  );
  const formId = useId();

  useEffect(() => {
    return subscribeConfigurationRequired((reason) => {
      if (reason === "local-configuration-required") {
        setProblem(t("settings.modelServices.gate.localConfigurationRequired"));
        setState("setup");
        return;
      }
      setProblem(t("settings.modelServices.gate.configurationRequiredBanner"));
      setState("setup");
    });
  }, [t]);

  useEffect(() => {
    if (state !== "loading") return;
    const controller = new AbortController();
    void fetch("/model-setup", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (response.status === 404) {
          return {
            next: "unavailable" as const,
            detail: "settings.modelServices.gate.failClosed404" as const,
          };
        }
        const parsed: unknown = await response.json().catch(() => null);
        const configReason = detectConfigurationRequiredReason(
          response.status,
          parsed,
        );
        if (configReason === "local-configuration-required") {
          return {
            next: "unavailable" as const,
            detail:
              "settings.modelServices.gate.localConfigurationRequired" as const,
          };
        }
        if (configReason === "model/configuration-required") {
          return {
            next: "setup" as const,
            banner:
              "settings.modelServices.gate.configurationRequiredBanner" as const,
          };
        }
        if (
          !response.ok ||
          typeof parsed !== "object" ||
          parsed === null ||
          !("configured" in parsed) ||
          typeof (parsed as Record<string, unknown>).configured !== "boolean"
        ) {
          return { next: "unavailable" as const, detail: null };
        }
        const record = parsed as Record<string, unknown>;
        return {
          next: record.configured ? ("ready" as const) : ("setup" as const),
          detail: null,
        };
      })
      .then((outcome) => {
        if (controller.signal.aborted) return;
        if ("banner" in outcome && outcome.banner !== undefined) {
          setProblem(t(outcome.banner));
        }
        setUnavailableDetail(outcome.detail ?? null);
        setState(outcome.next);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setUnavailableDetail(null);
          setState("unavailable");
        }
      });
    return () => controller.abort();
  }, [state, t]);

  useEffect(() => {
    if (!restarting) return;
    const controller = new AbortController();
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - startedAt > 45000) {
        clearInterval(timer);
        setProblem(t("shell.modelSetup.restartTimeout"));
        setRestarting(false);
        return;
      }
      void fetch("/model-setup", {
        signal: controller.signal,
        cache: "no-store",
      })
        .then(async (response) => {
          if (!response.ok) return;
          const body = (await response.json()) as { configured?: boolean };
          if (!controller.signal.aborted && body.configured === true) {
            window.location.reload();
          }
        })
        .catch(() => {});
    }, 1000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [restarting, t]);

  const qualification = classifyModelQualification(protocol, endpoint, model);
  const suggestedModels = suggestedVerifiedModels(protocol, endpoint);

  const handleProtocolChange = (value: string): void => {
    if (!isModelProtocolFamily(value)) return;
    setProtocol(value);
    setEndpoint(PROTOCOL_DEFAULTS[value].endpoint);
    if (value === "openai-compatible") {
      setPreset("openai");
    }
    setExperimentalConfirmed(false);
    setProblem(null);
  };

  const handlePresetChange = (value: string): void => {
    const matched = OPENAI_COMPATIBLE_PRESETS.find((item) => item.id === value);
    if (matched === undefined) return;
    setPreset(matched.id);
    if (matched.endpoint !== "") {
      setEndpoint(matched.endpoint);
    }
    if (matched.defaultModel !== "") {
      setModel(matched.defaultModel);
    }
    setExperimentalConfirmed(false);
    setProblem(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (qualification === "Experimental" && !experimentalConfirmed) {
      setProblem(
        t("settings.modelServices.qualification.experimentalAckRequired"),
      );
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const response = await fetch("/model-setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocol,
          endpoint: endpoint.trim(),
          model: model.trim(),
          apiKey,
        }),
        signal: AbortSignal.timeout(65000),
      });
      const body = (await response.json()) as {
        ok?: boolean;
        code?: string;
        restarting?: boolean;
      };
      if (!response.ok || body.ok !== true) {
        if (body.code === "model-setup/invalid-provider-response") {
          setProblem(
            protocol === "openai-compatible"
              ? t("shell.modelSetup.errors.invalidProviderResponse")
              : t("settings.modelServices.gate.invalidProtocolResponse"),
          );
          return;
        }
        const key = messageKeys[body.code ?? ""];
        setProblem(
          key !== undefined ? t(key) : t("shell.modelSetup.saveFailed"),
        );
        return;
      }
      setApiKey("");
      if (body.restarting === false) {
        setState("ready");
      } else {
        setRestarting(true);
      }
    } catch {
      setProblem(t("shell.modelSetup.saveUnconfirmed"));
    } finally {
      setBusy(false);
    }
  };

  if (state === "ready") return children;

  const protocolOptions = MODEL_PROTOCOL_FAMILIES.map((family) => ({
    value: family,
    label: t(protocolLabelKey[family]),
  }));
  const presetOptions = OPENAI_COMPATIBLE_PRESETS.map((item) => ({
    value: item.id,
    label: t(presetLabelKey[item.id]),
  }));

  return (
    <main className="grid min-h-screen w-full place-items-center bg-background px-ui-4 py-ui-6">
      <div className="flex w-full max-w-xl flex-col gap-ui-4">
        <header className="flex items-center justify-between gap-ui-3">
          <div className="flex items-center gap-ui-2">
            <span className="grid h-9 w-9 place-items-center rounded-md border border-solid border-border bg-accent text-accent-foreground">
              <Icon name="leaf" size={18} />
            </span>
            <div>
              <p className="m-0 font-sans text-caption font-semibold text-primary">
                {t("settings.modelServices.gate.brandEyebrow")}
              </p>
              <span className="font-sans text-title font-bold text-foreground">
                Arbor
              </span>
            </div>
          </div>
          <Button
            variant="quiet"
            aria-label={t("shell.topbar.switchLocale")}
            onClick={() => setLocale(locale === "zh-CN" ? "en" : "zh-CN")}
          >
            {t("shell.topbar.localeButtonLabel")}
          </Button>
        </header>

        <Card>
          <div className="flex flex-col gap-ui-4">
            <div>
              <h1 className="m-0 font-sans text-title font-semibold text-foreground">
                {t("shell.modelSetup.title")}
              </h1>
              {state === "setup" ? (
                <p className="m-[var(--arbor-space-1)_0_0] text-small text-muted-foreground">
                  {t("shell.modelSetup.intro")}
                </p>
              ) : null}
            </div>

            {state === "loading" ? (
              <p role="status" className="m-0 text-small text-muted-foreground">
                {t("shell.modelSetup.loading")}
              </p>
            ) : state === "unavailable" ? (
              <div className="flex flex-col items-start gap-ui-3">
                <div
                  role="alert"
                  className="w-full rounded-sm border border-solid border-destructive bg-surface-subtle p-ui-3 text-small text-destructive"
                >
                  {unavailableDetail !== null
                    ? t(unavailableDetail)
                    : t("shell.modelSetup.unavailable")}
                </div>
                <Button
                  variant="primary"
                  onClick={() => {
                    setProblem(null);
                    setUnavailableDetail(null);
                    setState("loading");
                  }}
                >
                  {t("shell.modelSetup.reconnect")}
                </Button>
              </div>
            ) : (
              <form
                onSubmit={(event) => {
                  void submit(event);
                }}
                className="flex flex-col gap-ui-3"
              >
                <div className="grid gap-ui-1">
                  <label
                    htmlFor={`${formId}-protocol`}
                    className="font-sans text-caption font-semibold text-muted-foreground"
                  >
                    {t("settings.modelServices.protocols.label")}
                  </label>
                  <Select
                    id={`${formId}-protocol`}
                    value={protocol}
                    options={protocolOptions}
                    onValueChange={handleProtocolChange}
                    disabled={busy || restarting}
                  />
                  <p className="m-0 text-caption text-muted-foreground">
                    {t(protocolHintKey[protocol])}
                  </p>
                </div>

                {protocol === "openai-compatible" ? (
                  <div className="grid gap-ui-1">
                    <label
                      htmlFor={`${formId}-preset`}
                      className="font-sans text-caption font-semibold text-muted-foreground"
                    >
                      {t("settings.modelServices.presets.label")}
                    </label>
                    <Select
                      id={`${formId}-preset`}
                      value={preset}
                      options={presetOptions}
                      onValueChange={handlePresetChange}
                      disabled={busy || restarting}
                    />
                  </div>
                ) : null}

                <div className="grid gap-ui-1">
                  <label
                    htmlFor={`${formId}-endpoint`}
                    className="font-sans text-caption font-semibold text-muted-foreground"
                  >
                    {t("shell.modelSetup.endpointLabel")}
                  </label>
                  <Input
                    id={`${formId}-endpoint`}
                    type="url"
                    value={endpoint}
                    onChange={(event) => {
                      const nextEndpoint = event.target.value;
                      setEndpoint(nextEndpoint);
                      if (protocol === "openai-compatible") {
                        setPreset(inferCompatiblePreset(nextEndpoint));
                      }
                      setExperimentalConfirmed(false);
                    }}
                    placeholder={t("shell.modelSetup.endpointPlaceholder")}
                    required
                    disabled={busy || restarting}
                  />
                </div>

                <div className="grid gap-ui-1">
                  <label
                    htmlFor={`${formId}-model`}
                    className="font-sans text-caption font-semibold text-muted-foreground"
                  >
                    {t("shell.modelSetup.modelLabel")}
                  </label>
                  <Input
                    id={`${formId}-model`}
                    value={model}
                    onChange={(event) => {
                      setModel(event.target.value);
                      setExperimentalConfirmed(false);
                    }}
                    placeholder={PROTOCOL_DEFAULTS[protocol].placeholderModel}
                    required
                    disabled={busy || restarting}
                  />
                  {suggestedModels.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-ui-1 pt-1">
                      <span className="text-caption text-muted-foreground">
                        {t(
                          "settings.modelServices.qualification.suggestedModelsLabel",
                        )}
                      </span>
                      {suggestedModels.slice(0, 4).map((candidate) => (
                        <button
                          key={candidate}
                          type="button"
                          disabled={busy || restarting}
                          onClick={() => {
                            setModel(candidate);
                            setExperimentalConfirmed(false);
                            setProblem(null);
                          }}
                          className="min-h-6 cursor-pointer rounded-sm border border-solid border-border bg-surface-subtle px-2 py-0.5 font-mono text-caption text-foreground hover:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:opacity-50"
                        >
                          {candidate}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                {qualification !== null ? (
                  <div className="flex flex-col gap-ui-2 rounded-sm border border-solid border-border bg-surface-subtle p-ui-3">
                    <div className="flex items-center gap-ui-2">
                      <Badge
                        tone={
                          qualification === "Verified" ? "leaf" : "attention"
                        }
                      >
                        {qualification === "Verified"
                          ? t(
                              "settings.modelServices.qualification.verifiedBadge",
                            )
                          : t(
                              "settings.modelServices.qualification.experimentalBadge",
                            )}
                      </Badge>
                      <span className="font-mono text-caption text-foreground">
                        {model.trim()}
                      </span>
                    </div>
                    <p className="m-0 text-caption text-muted-foreground">
                      {qualification === "Verified"
                        ? t("settings.modelServices.qualification.verifiedDesc")
                        : t(
                            "settings.modelServices.qualification.experimentalDesc",
                          )}
                    </p>
                    {qualification === "Experimental" ? (
                      <Checkbox
                        checked={experimentalConfirmed}
                        disabled={busy || restarting}
                        onCheckedChange={(checked) => {
                          setExperimentalConfirmed(checked);
                          if (checked) setProblem(null);
                        }}
                        label={t(
                          "settings.modelServices.qualification.experimentalAckLabel",
                        )}
                      />
                    ) : null}
                  </div>
                ) : null}

                <div className="grid gap-ui-1">
                  <label
                    htmlFor={`${formId}-key`}
                    className="font-sans text-caption font-semibold text-muted-foreground"
                  >
                    {t("shell.modelSetup.apiKeyLabel")}
                  </label>
                  <Input
                    id={`${formId}-key`}
                    type="password"
                    autoComplete="off"
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    required
                    disabled={busy || restarting}
                  />
                </div>

                <p className="m-0 text-caption text-muted-foreground">
                  {t("shell.modelSetup.hint")}
                </p>

                {busy ? (
                  <p
                    role="status"
                    className="m-0 text-small text-muted-foreground"
                  >
                    {t("settings.modelServices.gate.checkingConnection")}
                  </p>
                ) : null}

                {problem !== null ? (
                  <div
                    role="alert"
                    className="rounded-sm border border-solid border-destructive bg-surface-subtle p-ui-3 text-small text-destructive"
                  >
                    {problem}
                  </div>
                ) : null}

                {restarting ? (
                  <p
                    role="status"
                    className="m-0 text-small text-muted-foreground"
                  >
                    {t("shell.modelSetup.restarting")}
                  </p>
                ) : (
                  <Button type="submit" variant="primary" loading={busy}>
                    {t("shell.modelSetup.submit")}
                  </Button>
                )}
              </form>
            )}
          </div>
        </Card>
      </div>
    </main>
  );
}
