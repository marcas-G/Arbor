import {
  type FormEvent,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useState,
} from "react";
import {
  classifyModelQualification,
  defaultPresetForProtocol,
  inferProtocolPreset,
  isModelProtocolFamily,
  MODEL_PROTOCOL_FAMILIES,
  type ModelProtocolFamily,
  PROTOCOL_DEFAULTS,
  PROTOCOL_PRESETS,
  type ProviderPresetId,
  suggestedVerifiedModels,
} from "../api/modelCatalog.js";
import {
  detectConfigurationRequiredReason,
  notifyModelConfigured,
  recordBootModelName,
  recordModelConfigStatus,
  subscribeConfigurationRequired,
} from "../api/modelConfigurationEvents.js";
import { Badge } from "../components/Badge.js";
import { Icon } from "../components/Icon.js";
import { Button } from "../components/ui/button.js";
import { Checkbox } from "../components/ui/checkbox.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "../components/ui/dialog.js";
import { Input } from "../components/ui/input.js";
import { Select } from "../components/ui/select.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { MessageKey } from "../i18n/types.js";
import { SessionContext } from "../session/SessionContext.js";

export const MODEL_ONBOARDING_STORAGE_KEY = "arbor.model-onboarding.v1";

const hasSeenModelOnboarding = (): boolean => {
  try {
    return (
      typeof window !== "undefined" &&
      window.localStorage?.getItem(MODEL_ONBOARDING_STORAGE_KEY) === "1"
    );
  } catch {
    return false;
  }
};

const markModelOnboardingSeen = (): void => {
  try {
    if (typeof window !== "undefined") {
      window.localStorage?.setItem(MODEL_ONBOARDING_STORAGE_KEY, "1");
    }
  } catch {
    // Ignore restricted storage environments.
  }
};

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
  "anthropic-messages": "settings.modelServices.protocols.anthropicMessages",
  "google-gemini": "settings.modelServices.protocols.googleGemini",
};

const protocolHintKey: Readonly<Record<ModelProtocolFamily, MessageKey>> = {
  "openai-responses": "settings.modelServices.protocols.openaiResponsesHint",
  "anthropic-messages":
    "settings.modelServices.protocols.anthropicMessagesHint",
  "google-gemini": "settings.modelServices.protocols.googleGeminiHint",
};

const presetLabelKey: Readonly<Record<ProviderPresetId, MessageKey>> = {
  openai: "settings.modelServices.presets.openai",
  xai: "settings.modelServices.presets.xai",
  volcengine: "settings.modelServices.presets.volcengine",
  "azure-foundry": "settings.modelServices.presets.azureFoundry",
  vllm: "settings.modelServices.presets.vllm",
  anthropic: "settings.modelServices.presets.anthropic",
  deepseek: "settings.modelServices.presets.deepseek",
  qwen: "settings.modelServices.presets.qwen",
  zhipu: "settings.modelServices.presets.zhipu",
  kimi: "settings.modelServices.presets.kimi",
  minimax: "settings.modelServices.presets.minimax",
  openrouter: "settings.modelServices.presets.openrouter",
  custom: "settings.modelServices.presets.custom",
};

/**
 * Non-blocking host model configuration controller:
 * - Always renders `children` immediately so users enter the Studio page even
 *   when no model is configured or the Arbor daemon is offline.
 * - Shows a one-time dismissible onboarding card ONLY on first install
 *   (`configured === false` with no prior `arbor.model-onboarding.v1` record).
 * - Opens an in-page closable 4-protocol setup dialog on explicit user demand
 *   (e.g., from the inline composer prompt after sending a message).
 */
export function ModelSetupGate({ children }: { readonly children: ReactNode }) {
  const { locale, setLocale, t } = useI18n();
  const [probeState, setProbeState] = useState<
    "loading" | "setup" | "ready" | "unavailable"
  >("loading");
  const [probeGeneration, setProbeGeneration] = useState(0);
  const [showFirstInstallGuide, setShowFirstInstallGuide] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [protocol, setProtocol] =
    useState<ModelProtocolFamily>("openai-responses");
  const [preset, setPreset] = useState<ProviderPresetId>("openai");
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
  const session = useContext(SessionContext);
  const formId = useId();

  useEffect(() => {
    return subscribeConfigurationRequired((reason) => {
      markModelOnboardingSeen();
      setShowFirstInstallGuide(false);
      if (reason === "local-configuration-required") {
        setProblem(t("settings.modelServices.gate.localConfigurationRequired"));
      } else if (reason === "model/configuration-required") {
        setProblem(
          t("settings.modelServices.gate.configurationRequiredBanner"),
        );
      } else {
        setProblem(null);
      }
      setDialogOpen(true);
      setProbeState((current) => {
        if (current === "unavailable") {
          setUnavailableDetail(null);
          setProbeGeneration((gen) => gen + 1);
          return "loading";
        }
        return current;
      });
    });
  }, [t]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: probeGeneration triggers explicit reconnect probes
  useEffect(() => {
    const controller = new AbortController();
    setProbeState("loading");
    const fetchStatus = async (): Promise<Response> => {
      try {
        return await fetch("/model-setup", {
          signal: controller.signal,
          cache: "no-store",
        });
      } catch (error) {
        if (controller.signal.aborted) throw error;
        await new Promise((resolve) => setTimeout(resolve, 150));
        return fetch("/model-setup", {
          signal: controller.signal,
          cache: "no-store",
        });
      }
    };
    void fetchStatus()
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
            detail: null,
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
        if (typeof record.model === "string" && record.model.trim() !== "") {
          recordBootModelName(record.model);
        }
        return {
          next: record.configured ? ("ready" as const) : ("setup" as const),
          detail: null,
        };
      })
      .then((outcome) => {
        if (controller.signal.aborted) return;
        setUnavailableDetail(outcome.detail ?? null);
        setProbeState(outcome.next);
        if (outcome.next === "ready") {
          markModelOnboardingSeen();
          setShowFirstInstallGuide(false);
          recordModelConfigStatus("ready");
        } else if (outcome.next === "setup") {
          recordModelConfigStatus("unconfigured");
          if (!hasSeenModelOnboarding()) {
            setShowFirstInstallGuide(true);
          }
        } else {
          recordModelConfigStatus("unavailable");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setUnavailableDetail(null);
          setProbeState("unavailable");
          recordModelConfigStatus("unavailable");
        }
      });
    return () => controller.abort();
  }, [probeGeneration]);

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
          const body = (await response.json()) as {
            configured?: boolean;
            model?: string | null;
          };
          if (!controller.signal.aborted && body.configured === true) {
            clearInterval(timer);
            if (typeof body.model === "string" && body.model.trim() !== "") {
              recordBootModelName(body.model);
            }
            setRestarting(false);
            setProbeState("ready");
            setDialogOpen(false);
            notifyModelConfigured();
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

  const handleProtocolChange = (value: string): void => {
    if (!isModelProtocolFamily(value)) return;
    setProtocol(value);
    setEndpoint(PROTOCOL_DEFAULTS[value].endpoint);
    setPreset(defaultPresetForProtocol(value));
    setExperimentalConfirmed(false);
    setProblem(null);
  };

  const handlePresetChange = (value: string): void => {
    const matched = PROTOCOL_PRESETS[protocol].find(
      (item) => item.id === value,
    );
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
        headers: {
          "content-type": "application/json",
          ...(session?.token
            ? { Authorization: `Bearer ${session.token}` }
            : {}),
        },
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
          setProblem(t("settings.modelServices.gate.invalidProtocolResponse"));
          return;
        }
        const key = messageKeys[body.code ?? ""];
        setProblem(
          key !== undefined ? t(key) : t("shell.modelSetup.saveFailed"),
        );
        return;
      }
      const savedModel = model.trim();
      setApiKey("");
      markModelOnboardingSeen();
      setShowFirstInstallGuide(false);
      if (savedModel !== "") {
        recordBootModelName(savedModel);
      }
      if (body.restarting === false) {
        setProbeState("ready");
        setDialogOpen(false);
        notifyModelConfigured();
      } else {
        setRestarting(true);
      }
    } catch {
      setProblem(t("shell.modelSetup.saveUnconfirmed"));
    } finally {
      setBusy(false);
    }
  };

  const dismissFirstInstallGuide = (): void => {
    markModelOnboardingSeen();
    setShowFirstInstallGuide(false);
  };

  const openSetupFromFirstInstallGuide = (): void => {
    markModelOnboardingSeen();
    setShowFirstInstallGuide(false);
    setProblem(null);
    setDialogOpen(true);
  };

  const protocolOptions = MODEL_PROTOCOL_FAMILIES.map((family) => ({
    value: family,
    label: t(protocolLabelKey[family]),
  }));
  const activePresets = PROTOCOL_PRESETS[protocol];
  const presetOptions = activePresets.map((item) => ({
    value: item.id,
    label: t(presetLabelKey[item.id]),
  }));
  const suggestedModels = suggestedVerifiedModels(protocol, endpoint);

  return (
    <>
      {children}

      {showFirstInstallGuide && !dialogOpen ? (
        <section
          aria-label={t("settings.modelServices.gate.firstInstallGuideTitle")}
          data-testid="first-install-model-guide"
          className="fixed right-4 bottom-4 z-[1040] flex w-[min(24rem,calc(100%-2rem))] flex-col gap-3 rounded-lg border border-solid border-border/75 bg-card p-4 text-foreground shadow-float max-[48rem]:bottom-16"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-flex size-5 shrink-0 items-center justify-center rounded-xs border border-solid border-primary/25 bg-accent text-accent-foreground"
              >
                <Icon name="spark" size={11} />
              </span>
              <strong className="font-sans text-small font-semibold text-foreground">
                {t("settings.modelServices.gate.firstInstallGuideTitle")}
              </strong>
            </div>
            <button
              type="button"
              aria-label={t("shell.sheet.close")}
              onClick={dismissFirstInstallGuide}
              className="arbor-ui-ease grid size-6 shrink-0 cursor-pointer place-items-center rounded-sm border-0 bg-transparent text-subtle hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
            >
              <Icon name="close" size={12} />
            </button>
          </div>
          <p className="m-0 text-caption leading-relaxed text-muted-foreground">
            {t("settings.modelServices.gate.firstInstallGuideDesc")}
          </p>
          <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
            <Button
              type="button"
              variant="quiet"
              onClick={dismissFirstInstallGuide}
            >
              {t("settings.modelServices.gate.setupLaterAction")}
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={openSetupFromFirstInstallGuide}
            >
              {t("settings.modelServices.gate.openModelSetupAction")}
            </Button>
          </div>
        </section>
      ) : null}

      <Dialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (!next && (busy || restarting)) {
            return;
          }
          if (!next) {
            markModelOnboardingSeen();
            setShowFirstInstallGuide(false);
            setApiKey("");
            setProblem(null);
          }
          setDialogOpen(next);
        }}
      >
        <DialogPortal>
          <DialogOverlay className="arbor-scrim fixed inset-0 z-[1100] backdrop-blur-[3px]" />
          <DialogContent
            aria-describedby={undefined}
            className="arbor-thin-scroll fixed top-1/2 left-1/2 z-[1101] flex max-h-[88vh] w-[min(35rem,calc(100%-2rem))] -translate-1/2 flex-col gap-ui-4 overflow-y-auto rounded-lg border border-solid border-border/75 bg-card p-6 text-foreground shadow-float focus:outline-none"
          >
            <div className="flex items-start justify-between gap-ui-3">
              <div className="min-w-0">
                <DialogTitle className="m-0 font-sans text-title font-semibold tracking-[-0.01em] text-foreground">
                  {t("shell.modelSetup.title")}
                </DialogTitle>
                {probeState !== "unavailable" ? (
                  <p className="m-[var(--arbor-space-1)_0_0] text-small text-muted-foreground">
                    {t("shell.modelSetup.intro")}
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  variant="quiet"
                  className="min-h-7 h-7 px-2 py-0 text-caption"
                  aria-label={t("shell.topbar.switchLocale")}
                  onClick={() => setLocale(locale === "zh-CN" ? "en" : "zh-CN")}
                >
                  {t("shell.topbar.localeButtonLabel")}
                </Button>
                <DialogClose asChild>
                  <button
                    type="button"
                    disabled={busy || restarting}
                    aria-label={t("shell.sheet.close")}
                    className="arbor-ui-ease grid size-7 cursor-pointer place-items-center rounded-sm border-0 bg-transparent text-subtle hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </DialogClose>
              </div>
            </div>

            {probeState === "loading" ? (
              <p role="status" className="m-0 text-small text-muted-foreground">
                {t("shell.modelSetup.loading")}
              </p>
            ) : probeState === "unavailable" ? (
              <div className="flex flex-col items-start gap-ui-3">
                <div
                  role="alert"
                  className="w-full rounded-sm border border-solid border-destructive bg-surface-subtle p-ui-3 text-small text-destructive"
                >
                  {unavailableDetail !== null
                    ? t(unavailableDetail)
                    : t("shell.modelSetup.unavailable")}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="primary"
                    onClick={() => {
                      setProblem(null);
                      setUnavailableDetail(null);
                      setProbeGeneration((gen) => gen + 1);
                    }}
                  >
                    {t("shell.modelSetup.reconnect")}
                  </Button>
                  <DialogClose asChild>
                    <Button type="button" variant="quiet">
                      {t("settings.modelServices.gate.setupLaterAction")}
                    </Button>
                  </DialogClose>
                </div>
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

                {activePresets.length > 0 ? (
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
                      if (activePresets.length > 0) {
                        setPreset(inferProtocolPreset(protocol, nextEndpoint));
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
                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    <DialogClose asChild>
                      <Button type="button" variant="quiet" disabled={busy}>
                        {t("settings.modelServices.gate.setupLaterAction")}
                      </Button>
                    </DialogClose>
                    <Button type="submit" variant="primary" loading={busy}>
                      {t("shell.modelSetup.submit")}
                    </Button>
                  </div>
                )}
              </form>
            )}
          </DialogContent>
        </DialogPortal>
      </Dialog>
    </>
  );
}
