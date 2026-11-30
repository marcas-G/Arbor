import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useContext, useId, useMemo, useState } from "react";
import {
  fetchHostExternalServices,
  fetchHostModelsConfig,
  fetchHostWebsearchConfig,
  type HostModelDeployment,
  mutateHostModelsConfig,
} from "../../api/hostConfig.js";
import {
  classifyModelQualification,
  inferCompatiblePreset,
  isModelProtocolFamily,
  MODEL_PROTOCOL_FAMILIES,
  type ModelProtocolFamily,
  OPENAI_COMPATIBLE_PRESETS,
  type OpenAICompatiblePresetId,
  PROTOCOL_DEFAULTS,
} from "../../api/modelCatalog.js";
import { Badge } from "../../components/Badge.js";
import { Card } from "../../components/Card.js";
import { Icon } from "../../components/Icon.js";
import { MonoText } from "../../components/MonoText.js";
import { Button } from "../../components/ui/button.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { Input } from "../../components/ui/input.js";
import { Select } from "../../components/ui/select.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { MessageKey } from "../../i18n/types.js";
import { SessionContext } from "../../session/SessionContext.js";
import { OutboundServicesSection } from "./OutboundServicesSection.js";
import styles from "./settings.styles.js";

const protocolLabelKey: Readonly<Record<ModelProtocolFamily, MessageKey>> = {
  "openai-responses": "settings.modelServices.protocols.openaiResponses",
  "openai-compatible": "settings.modelServices.protocols.openaiCompatible",
  "anthropic-messages": "settings.modelServices.protocols.anthropicMessages",
  "google-gemini": "settings.modelServices.protocols.googleGemini",
};

const presetLabelKey: Readonly<Record<OpenAICompatiblePresetId, MessageKey>> = {
  openai: "settings.modelServices.presets.openai",
  deepseek: "settings.modelServices.presets.deepseek",
  qwen: "settings.modelServices.presets.qwen",
  openrouter: "settings.modelServices.presets.openrouter",
  "local-loopback": "settings.modelServices.presets.localLoopback",
  custom: "settings.modelServices.presets.custom",
};

const modelErrorKey: Readonly<Record<string, MessageKey>> = {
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
};

type EditorMode =
  | { readonly kind: "closed" }
  | { readonly kind: "add" }
  | { readonly kind: "edit"; readonly deployment: HostModelDeployment };

export function ModelServicesPanel({
  projectId,
  token,
}: {
  readonly projectId: string;
  readonly token: string | null;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const onUnauthenticated = session?.reportUnauthenticated;
  const formId = useId();

  const requestOptions = useMemo(
    () => ({ token, onUnauthenticated }),
    [token, onUnauthenticated],
  );

  const modelsQuery = useQuery({
    queryKey: ["host-config", "models", token],
    queryFn: ({ signal }) =>
      fetchHostModelsConfig({ ...requestOptions, signal }),
    enabled: token !== null,
    retry: false,
  });

  const websearchQuery = useQuery({
    queryKey: ["host-config", "websearch", token],
    queryFn: ({ signal }) =>
      fetchHostWebsearchConfig({ ...requestOptions, signal }),
    enabled: token !== null,
    retry: false,
  });

  const externalServicesQuery = useQuery({
    queryKey: ["host-config", "external-services", projectId, token],
    queryFn: ({ signal }) =>
      fetchHostExternalServices({ ...requestOptions, signal }),
    enabled: token !== null,
    retry: false,
  });

  const [editor, setEditor] = useState<EditorMode>({ kind: "closed" });
  const [label, setLabel] = useState("");
  const [protocol, setProtocol] =
    useState<ModelProtocolFamily>("openai-responses");
  const [preset, setPreset] = useState<OpenAICompatiblePresetId>("openai");
  const [endpoint, setEndpoint] = useState(
    PROTOCOL_DEFAULTS["openai-responses"].endpoint,
  );
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [setAsDefault, setSetAsDefault] = useState(true);
  const [experimentalConfirmed, setExperimentalConfirmed] = useState(false);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const refreshAll = () => {
    void modelsQuery.refetch();
    void websearchQuery.refetch();
    void externalServicesQuery.refetch();
  };

  const openAddEditor = () => {
    setEditor({ kind: "add" });
    setLabel("");
    setProtocol("openai-responses");
    setPreset("openai");
    setEndpoint(PROTOCOL_DEFAULTS["openai-responses"].endpoint);
    setModel("");
    setApiKey("");
    setSetAsDefault(true);
    setExperimentalConfirmed(false);
    setFormError(null);
  };

  const openEditEditor = (deployment: HostModelDeployment) => {
    setEditor({ kind: "edit", deployment });
    setLabel(deployment.label ?? "");
    setProtocol(deployment.protocol);
    setPreset(inferCompatiblePreset(deployment.endpoint));
    setEndpoint(deployment.endpoint);
    setModel(deployment.model);
    // Security invariant: NEVER populate or echo existing API key into form memory.
    setApiKey("");
    setSetAsDefault(deployment.isDefault);
    setExperimentalConfirmed(deployment.qualification === "Experimental");
    setFormError(null);
  };

  const qualification = classifyModelQualification(protocol, endpoint, model);

  const handleSaveDeployment = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setStatusBanner(null);

    if (qualification === "Experimental" && !experimentalConfirmed) {
      setFormError(
        t("settings.modelServices.qualification.experimentalAckRequired"),
      );
      return;
    }
    if (editor.kind === "add" && apiKey.trim() === "") {
      setFormError(t("shell.modelSetup.errors.invalidInput"));
      return;
    }

    setBusyAction("upsert");
    try {
      const outcome = await mutateHostModelsConfig(
        {
          action: "upsert",
          ...(editor.kind === "edit"
            ? { deploymentId: editor.deployment.deploymentId }
            : {}),
          ...(label.trim() !== "" ? { label: label.trim() } : {}),
          protocol,
          endpoint: endpoint.trim(),
          model: model.trim(),
          ...(apiKey.trim() !== "" ? { apiKey: apiKey.trim() } : {}),
          setAsDefault,
          ...(qualification === "Experimental"
            ? { experimentalConfirmed: true }
            : {}),
        },
        requestOptions,
      );
      if (!outcome.ok) {
        const mapped = modelErrorKey[outcome.code];
        setFormError(
          mapped !== undefined
            ? t(mapped)
            : t("settings.modelServices.panel.saveErrorFallback"),
        );
        return;
      }
      setApiKey("");
      setEditor({ kind: "closed" });
      setStatusBanner(t("settings.modelServices.panel.hotSwitchedBanner"));
      refreshAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeploymentAction = async (
    action: "set-default" | "delete" | "check",
    deploymentId: string,
  ) => {
    setFormError(null);
    setStatusBanner(null);
    setBusyAction(`${action}:${deploymentId}`);
    try {
      const outcome = await mutateHostModelsConfig(
        { action, deploymentId },
        requestOptions,
      );
      if (!outcome.ok) {
        setFormError(
          action === "check"
            ? t("settings.modelServices.panel.checkFailedBanner")
            : t("settings.modelServices.panel.saveErrorFallback"),
        );
        return;
      }
      if (action === "check") {
        setStatusBanner(t("settings.modelServices.panel.checkSuccessBanner"));
      } else if (action === "delete") {
        setStatusBanner(
          t("settings.modelServices.panel.deploymentRemovedBanner"),
        );
      } else {
        setStatusBanner(t("settings.modelServices.panel.hotSwitchedBanner"));
      }
      refreshAll();
    } finally {
      setBusyAction(null);
    }
  };

  const protocolOptions = MODEL_PROTOCOL_FAMILIES.map((family) => ({
    value: family,
    label: t(protocolLabelKey[family]),
  }));
  const presetOptions = OPENAI_COMPATIBLE_PRESETS.map((item) => ({
    value: item.id,
    label: t(presetLabelKey[item.id]),
  }));

  const modelsData = modelsQuery.data;

  return (
    <section
      className={styles.section}
      aria-label={t("settings.modelServices.panel.ariaLabel")}
    >
      <div>
        <h2 className={styles.sectionTitle}>
          {t("settings.modelServices.panel.title")}
        </h2>
        <p className={styles.note}>{t("settings.modelServices.panel.intro")}</p>
      </div>

      <Card>
        <div className="flex flex-col gap-ui-3">
          {statusBanner !== null ? (
            <div
              role="status"
              className="rounded-sm border border-solid border-primary bg-accent p-ui-3 text-small text-accent-foreground"
            >
              {statusBanner}
            </div>
          ) : null}

          {formError !== null && editor.kind === "closed" ? (
            <div
              role="alert"
              className="rounded-sm border border-solid border-destructive bg-surface-subtle p-ui-3 text-small text-destructive"
            >
              {formError}
            </div>
          ) : null}

          {modelsQuery.isLoading ? (
            <p role="status" className="m-0 text-small text-muted-foreground">
              {t("settings.modelServices.panel.loadingStatus")}
            </p>
          ) : modelsData === undefined || !modelsData.ok ? (
            <div className="flex flex-wrap items-center justify-between gap-ui-2 rounded-sm border border-solid border-border bg-surface-subtle p-ui-3">
              <span className="text-small text-muted-foreground">
                {t("settings.modelServices.panel.unavailableNotice")}
              </span>
              <Button variant="quiet" onClick={refreshAll}>
                <Icon name="refresh" size={14} />
                {t("settings.modelServices.panel.retryLoad")}
              </Button>
            </div>
          ) : modelsData.mode === "legacy-single-model" ? (
            <div className="flex flex-col gap-ui-3">
              <div className="rounded-sm border border-solid border-border bg-surface-subtle p-ui-3 text-small text-muted-foreground">
                {t("settings.modelServices.panel.legacySingleModelBanner")}
              </div>
              {modelsData.configured && modelsData.activeModel !== null ? (
                <div className="flex flex-wrap items-center justify-between gap-ui-2 rounded-sm border border-solid border-border bg-card p-ui-3">
                  <div className="flex flex-wrap items-center gap-ui-2">
                    <Badge tone="leaf">
                      {t("settings.modelServices.panel.activeBadge")}
                    </Badge>
                    <MonoText>{modelsData.activeModel}</MonoText>
                    {modelsData.qualification !== null ? (
                      <Badge
                        tone={
                          modelsData.qualification === "Verified"
                            ? "leaf"
                            : "attention"
                        }
                      >
                        {modelsData.qualification === "Verified"
                          ? t(
                              "settings.modelServices.qualification.verifiedBadge",
                            )
                          : t(
                              "settings.modelServices.qualification.experimentalBadge",
                            )}
                      </Badge>
                    ) : null}
                  </div>
                  <Badge tone="muted">
                    {t("settings.modelServices.panel.keyConfiguredBadge")}
                  </Badge>
                </div>
              ) : (
                <p className="m-0 text-small text-muted-foreground">
                  {t("settings.modelServices.panel.unconfiguredNotice")}
                </p>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-ui-3">
              {modelsData.deployments.length === 0 ? (
                <p className="m-0 text-small text-muted-foreground">
                  {t("settings.modelServices.panel.unconfiguredNotice")}
                </p>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-ui-2 p-0">
                  {modelsData.deployments.map((dep) => {
                    const isChecking =
                      busyAction === `check:${dep.deploymentId}`;
                    return (
                      <li
                        key={dep.deploymentId}
                        className="flex flex-col gap-ui-2 rounded-sm border border-solid border-border bg-surface-subtle p-ui-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-ui-2">
                          <div className="flex flex-wrap items-center gap-ui-2">
                            {dep.label !== null ? (
                              <strong className="font-sans text-small text-foreground">
                                {dep.label}
                              </strong>
                            ) : null}
                            <MonoText>{dep.model}</MonoText>
                            {dep.isDefault ? (
                              <Badge tone="leaf">
                                {t("settings.modelServices.panel.activeBadge")}
                              </Badge>
                            ) : null}
                            <Badge
                              tone={
                                dep.qualification === "Verified"
                                  ? "leaf"
                                  : "attention"
                              }
                            >
                              {dep.qualification === "Verified"
                                ? t(
                                    "settings.modelServices.qualification.verifiedBadge",
                                  )
                                : t(
                                    "settings.modelServices.qualification.experimentalBadge",
                                  )}
                            </Badge>
                            <Badge
                              tone={dep.hasConfiguredKey ? "muted" : "danger"}
                            >
                              {dep.hasConfiguredKey
                                ? t(
                                    "settings.modelServices.panel.keyConfiguredBadge",
                                  )
                                : t(
                                    "settings.modelServices.panel.keyMissingBadge",
                                  )}
                            </Badge>
                            {dep.lastCheckStatus === "ok" ? (
                              <Badge tone="sky">
                                {t("settings.modelServices.panel.checkOkBadge")}
                              </Badge>
                            ) : dep.lastCheckStatus === "failed" ? (
                              <Badge tone="danger">
                                {t(
                                  "settings.modelServices.panel.checkFailedBadge",
                                )}
                              </Badge>
                            ) : null}
                          </div>

                          <div className="flex flex-wrap items-center gap-ui-1">
                            {!dep.isDefault ? (
                              <Button
                                variant="quiet"
                                disabled={busyAction !== null}
                                aria-label={t(
                                  "settings.modelServices.panel.setDefaultButton",
                                )}
                                title={t(
                                  "settings.modelServices.panel.setDefaultButton",
                                )}
                                className="size-8 min-h-8 p-0"
                                onClick={() => {
                                  void handleDeploymentAction(
                                    "set-default",
                                    dep.deploymentId,
                                  );
                                }}
                              >
                                <Icon name="check" size={14} />
                                {t(
                                  "settings.modelServices.panel.setDefaultButton",
                                )}
                              </Button>
                            ) : null}
                            <Button
                              variant="quiet"
                              loading={isChecking}
                              disabled={busyAction !== null && !isChecking}
                              aria-label={t(
                                "settings.modelServices.panel.checkConnectionButton",
                              )}
                              title={t(
                                "settings.modelServices.panel.checkConnectionButton",
                              )}
                              className="size-8 min-h-8 p-0"
                              onClick={() => {
                                void handleDeploymentAction(
                                  "check",
                                  dep.deploymentId,
                                );
                              }}
                            >
                              <Icon name="refresh" size={14} />
                              {t(
                                "settings.modelServices.panel.checkConnectionButton",
                              )}
                            </Button>
                            <Button
                              variant="quiet"
                              disabled={busyAction !== null}
                              aria-label={t(
                                "settings.modelServices.panel.editDeploymentButton",
                              )}
                              title={t(
                                "settings.modelServices.panel.editDeploymentButton",
                              )}
                              className="size-8 min-h-8 p-0"
                              onClick={() => openEditEditor(dep)}
                            >
                              <Icon name="edit" size={14} />
                              {t(
                                "settings.modelServices.panel.editDeploymentButton",
                              )}
                            </Button>
                            {!dep.isDefault ? (
                              <Button
                                variant="danger"
                                disabled={busyAction !== null}
                                aria-label={t(
                                  "settings.modelServices.panel.deleteDeploymentButton",
                                )}
                                title={t(
                                  "settings.modelServices.panel.deleteDeploymentButton",
                                )}
                                className="size-8 min-h-8 p-0"
                                onClick={() => {
                                  void handleDeploymentAction(
                                    "delete",
                                    dep.deploymentId,
                                  );
                                }}
                              >
                                <Icon name="trash" size={14} />
                                {t(
                                  "settings.modelServices.panel.deleteDeploymentButton",
                                )}
                              </Button>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-ui-2 text-caption text-muted-foreground">
                          <span>{t(protocolLabelKey[dep.protocol])}</span>
                          <span>·</span>
                          <MonoText>{dep.endpoint}</MonoText>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {editor.kind === "closed" ? (
                <div>
                  <Button variant="primary" onClick={openAddEditor}>
                    <Icon name="plus" size={14} />
                    {t("settings.modelServices.panel.addDeploymentButton")}
                  </Button>
                </div>
              ) : (
                <form
                  onSubmit={(event) => {
                    void handleSaveDeployment(event);
                  }}
                  className="flex flex-col gap-ui-3 rounded-md border border-solid border-border bg-card p-ui-4"
                >
                  <div className="flex items-center justify-between gap-ui-2">
                    <h3 className="m-0 font-sans text-body font-semibold text-foreground">
                      {editor.kind === "add"
                        ? t("settings.modelServices.panel.formAddTitle")
                        : t("settings.modelServices.panel.formEditTitle")}
                    </h3>
                    <Button
                      variant="quiet"
                      disabled={busyAction === "upsert"}
                      onClick={() => {
                        setEditor({ kind: "closed" });
                        setApiKey("");
                        setFormError(null);
                      }}
                    >
                      <Icon name="close" size={14} />
                      {t("settings.modelServices.panel.cancelEditButton")}
                    </Button>
                  </div>

                  <div className="grid gap-ui-1">
                    <label
                      htmlFor={`${formId}-label`}
                      className="font-sans text-caption font-semibold text-muted-foreground"
                    >
                      {t("settings.modelServices.panel.labelField")}
                    </label>
                    <Input
                      id={`${formId}-label`}
                      value={label}
                      disabled={busyAction === "upsert"}
                      placeholder={t(
                        "settings.modelServices.panel.labelPlaceholder",
                      )}
                      onChange={(event) => setLabel(event.target.value)}
                    />
                  </div>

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
                      disabled={busyAction === "upsert"}
                      onValueChange={(value) => {
                        if (!isModelProtocolFamily(value)) return;
                        setProtocol(value);
                        setEndpoint(PROTOCOL_DEFAULTS[value].endpoint);
                        if (value === "openai-compatible") {
                          setPreset("openai");
                        }
                        setExperimentalConfirmed(false);
                      }}
                    />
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
                        disabled={busyAction === "upsert"}
                        onValueChange={(value) => {
                          const matched = OPENAI_COMPATIBLE_PRESETS.find(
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
                        }}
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
                      required
                      value={endpoint}
                      disabled={busyAction === "upsert"}
                      onChange={(event) => {
                        setEndpoint(event.target.value);
                        setExperimentalConfirmed(false);
                      }}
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
                      required
                      value={model}
                      disabled={busyAction === "upsert"}
                      placeholder={PROTOCOL_DEFAULTS[protocol].placeholderModel}
                      onChange={(event) => {
                        setModel(event.target.value);
                        setExperimentalConfirmed(false);
                        setFormError(null);
                      }}
                    />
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
                        <MonoText>{model.trim()}</MonoText>
                      </div>
                      <p className="m-0 text-caption text-muted-foreground">
                        {qualification === "Verified"
                          ? t(
                              "settings.modelServices.qualification.verifiedDesc",
                            )
                          : t(
                              "settings.modelServices.qualification.experimentalDesc",
                            )}
                      </p>
                      {qualification === "Experimental" ? (
                        <Checkbox
                          checked={experimentalConfirmed}
                          disabled={busyAction === "upsert"}
                          onCheckedChange={(checked) => {
                            setExperimentalConfirmed(checked);
                            if (checked) setFormError(null);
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
                      htmlFor={`${formId}-apikey`}
                      className="font-sans text-caption font-semibold text-muted-foreground"
                    >
                      {editor.kind === "add"
                        ? t("settings.modelServices.panel.apiKeyNewLabel")
                        : t("settings.modelServices.panel.apiKeyRotateLabel")}
                    </label>
                    <Input
                      id={`${formId}-apikey`}
                      type="password"
                      autoComplete="off"
                      required={editor.kind === "add"}
                      value={apiKey}
                      disabled={busyAction === "upsert"}
                      placeholder={
                        editor.kind === "edit"
                          ? t(
                              "settings.modelServices.panel.apiKeyRotatePlaceholder",
                            )
                          : undefined
                      }
                      onChange={(event) => setApiKey(event.target.value)}
                    />
                    <p className="m-0 text-caption text-muted-foreground">
                      {t("settings.modelServices.panel.apiKeyNeverEchoedHint")}
                    </p>
                  </div>

                  <Checkbox
                    checked={setAsDefault}
                    disabled={busyAction === "upsert"}
                    onCheckedChange={setSetAsDefault}
                    label={t(
                      "settings.modelServices.panel.setAsDefaultCheckbox",
                    )}
                  />

                  {formError !== null ? (
                    <div
                      role="alert"
                      className="rounded-sm border border-solid border-destructive bg-surface-subtle p-ui-3 text-small text-destructive"
                    >
                      {formError}
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-ui-2">
                    <Button
                      type="submit"
                      variant="primary"
                      loading={busyAction === "upsert"}
                    >
                      <Icon name="check" size={14} />
                      {t("settings.modelServices.panel.saveAndHotSwitchButton")}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      </Card>

      <OutboundServicesSection
        models={modelsData}
        websearch={websearchQuery.data}
        externalServices={externalServicesQuery.data}
        requestOptions={requestOptions}
        onMutated={refreshAll}
      />
    </section>
  );
}
