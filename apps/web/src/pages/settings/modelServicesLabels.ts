import type {
  ModelProtocolFamily,
  ProviderPresetId,
} from "../../api/modelCatalog.js";
import type { MessageKey } from "../../i18n/types.js";

export const protocolLabelKey: Readonly<
  Record<ModelProtocolFamily, MessageKey>
> = {
  "openai-responses": "settings.modelServices.protocols.openaiResponses",
  "anthropic-messages": "settings.modelServices.protocols.anthropicMessages",
  "google-gemini": "settings.modelServices.protocols.googleGemini",
};

export const presetLabelKey: Readonly<Record<ProviderPresetId, MessageKey>> = {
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

export const modelErrorKey: Readonly<Record<string, MessageKey>> = {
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
