import type { Problem } from "@arbor/api-contracts";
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
  "settings/api-key-required-on-endpoint-change":
    "shell.modelSetup.errors.authenticationFailed",
  "model-setup/invalid-provider-response":
    "settings.modelServices.gate.invalidProtocolResponse",
  "model-setup/local-configuration-required":
    "settings.modelServices.gate.localConfigurationRequired",
  "local-configuration-required":
    "settings.modelServices.gate.localConfigurationRequired",
};

export interface HostModelFormFailure {
  readonly message: string;
  readonly code: string | null;
}

export const resolveHostModelActionFailure = (
  code: string,
  fallbackKey: MessageKey,
  t: (key: MessageKey) => string,
): HostModelFormFailure => {
  const mapped = modelErrorKey[code];
  return {
    message: t(mapped ?? fallbackKey),
    code: code || null,
  };
};

export interface ModelSetupSubmitPayload {
  readonly ok?: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly restarting?: boolean;
  readonly problem?: Partial<Problem>;
}

export const resolveModelSetupFailure = (input: {
  readonly status: number;
  readonly body: ModelSetupSubmitPayload | null;
  readonly extraMessageKeys: Readonly<Record<string, MessageKey>>;
  readonly t: (key: MessageKey) => string;
}): {
  readonly unauthenticatedProblem?: Problem;
  readonly message: string;
  readonly code?: string;
} => {
  const body = input.body ?? {};
  const problem = body.problem;
  if (input.status === 401 || problem?.category === "unauthenticated") {
    const authMessage =
      typeof problem?.message === "string" && problem.message.trim().length > 0
        ? problem.message
        : typeof body.message === "string" && body.message.trim().length > 0
          ? body.message
          : input.t("shell.modelSetup.errors.authenticationFailed");
    return {
      ...(problem?.code
        ? {
            unauthenticatedProblem: {
              code: problem.code,
              category: "unauthenticated",
              message: authMessage,
              correlationId: problem.correlationId ?? null,
              retryDisposition: problem.retryDisposition ?? "non-retryable",
              safeDetails: problem.safeDetails ?? {},
            },
            code: problem.code,
          }
        : {}),
      message: authMessage,
    };
  }
  const errorCode = body.code ?? problem?.code ?? "";
  const codeField = errorCode.length > 0 ? { code: errorCode } : {};
  if (errorCode === "model-setup/invalid-provider-response") {
    return {
      ...codeField,
      message: input.t("settings.modelServices.gate.invalidProtocolResponse"),
    };
  }
  const key = input.extraMessageKeys[errorCode];
  if (key !== undefined) {
    return { ...codeField, message: input.t(key) };
  }
  if (typeof body.message === "string" && body.message.trim().length > 0) {
    return { ...codeField, message: body.message };
  }
  if (
    typeof problem?.message === "string" &&
    problem.message.trim().length > 0
  ) {
    return { ...codeField, message: problem.message };
  }
  return { ...codeField, message: input.t("shell.modelSetup.saveFailed") };
};
